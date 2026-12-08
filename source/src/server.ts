import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Agent } from "./agent.ts";
import { BOOTSTRAP } from "./bootstrap.ts";
import { CLIENT_VERSION } from "./config.ts";
import { devServer, devTools } from "./dev-tools.ts";
import type { Clock } from "./files.ts";
import { taxProfileTool } from "./tax-profile.ts";
import { fundLotsTool } from "./fund-lots.ts";
import { IrisError, irisErrorText } from "./iris.ts";
import { LOCAL_FILE_TOOL_NAMES, localFileTools } from "./local-tools.ts";
import { ToolLog, outputErrorCode } from "./tool-log.ts";
import { own } from "./own.ts";
import { INTERNAL_TOOLS, manifestNames, TOOL_NEEDS, toolMeta } from "./remote-tools.ts";
import { jsonOutput, type Output, type ToolDef } from "./tool-types.ts";
import { BadVaultPath, VaultBelongsToOther, VaultTooLarge } from "./vault.ts";

export function buildTools(agent: Agent, clock?: Clock): ToolDef[] {
  const tools: ToolDef[] = [
    own(
      "sign_in",
      "Sign in to Wealth Beacon with the phone OTP. Opens a page on this Mac; tell the user to finish there, then call get_status.",
      {},
      () => agent.signIn(),
    ),
    own("whoami", "Whether the user is signed in, and how many minutes the sign-in has left.", {}, () => agent.whoami()),
    own(
      "sign_out",
      "Sign out this Mac. Revokes the sign-in; the user's saved tax data on this Mac is kept.",
      {},
      () => agent.signOut(),
    ),
    own(
      "diagnostics",
      "Report the extension's version and build, what it runs on (Node path and version, platform), whether it can read " +
        "its folders, and its last requests to Wealth Beacon with their reference ids. When the user reports a problem, " +
        "give them the version and the reference id of the failed request to send to support, and ask them to attach the " +
        "requestLog and toolLog files it names.",
      {},
      () => agent.diagnostics(),
    ),
    own(
      "wipe_vault",
      "Delete everything saved on this Mac. Ask the user first, then pass confirm=true.",
      { confirm: z.boolean() },
      ({ confirm }) => agent.wipeVault(confirm),
    ),
  ];

  // The manifest gives the model each tool's description and schema.
  const listFiles = toolMeta("list_statement_files");
  tools.push({
    ...listFiles,
    run: async (args) =>
      jsonOutput(
        await agent.listStatementFiles({
          ...(typeof args["within_minutes"] === "number" && { withinMinutes: args["within_minutes"] }),
          ...(typeof args["limit"] === "number" && { limit: args["limit"] }),
        }),
      ),
  });
  tools.push({ ...toolMeta("get_status"), run: (args) => agent.getStatus(args, TOOL_NEEDS["get_status"] ?? [""]) });
  tools.push(...localFileTools(agent, clock));
  tools.push(fundLotsTool(agent, clock));
  tools.push(taxProfileTool(agent, clock));

  // Development tools (dev-tools.ts); the release build has none.
  tools.push(...devTools(agent));

  // Everything else the manifest lists runs on the server, with only the vault files it needs.
  const taken = new Set([...tools.map((t) => t.name), ...LOCAL_FILE_TOOL_NAMES, ...INTERNAL_TOOLS]);
  for (const name of manifestNames()) {
    const needs = TOOL_NEEDS[name];
    if (taken.has(name) || needs === undefined) continue;
    tools.push({ ...toolMeta(name), run: (args) => agent.runRemote(name, args, needs) });
  }
  return tools;
}

/** Turns an expected failure into a readable tool error instead of a protocol error. */
function failureText(e: unknown): string {
  if (e instanceof IrisError) return irisErrorText(e);
  if (e instanceof VaultBelongsToOther || e instanceof VaultTooLarge || e instanceof BadVaultPath) {
    return e.message;
  }
  return "Something went wrong. Try again.";
}

export function buildServer(agent: Agent, toolLog: ToolLog = new ToolLog(), extraTools: ToolDef[] = []): Server {
  // A development build may serve its own tool set instead (dev-tools.ts); a release never does.
  const dev = devServer(agent);
  const tools = [...(dev?.tools ?? buildTools(agent)), ...extraTools];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const server = new Server(
    { name: dev?.name ?? "wb-advance-tax", version: CLIENT_VERSION },
    { capabilities: { tools: {} }, instructions: dev?.instructions ?? BOOTSTRAP },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      ...(t.title && { title: t.title }),
      description: t.description,
      inputSchema: t.inputSchema as { type: "object" },
      ...(t.annotations && Object.keys(t.annotations).length > 0 && { annotations: t.annotations }),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = byName.get(request.params.name);
    if (!tool) return { isError: true, content: [{ type: "text" as const, text: "There is no such tool." }] };
    try {
      // The one place every tool call passes through: each is logged to logs/tools.log (names, timings, codes only).
      const out: Output = await toolLog.run(
        tool.name,
        () => tool.run((request.params.arguments ?? {}) as Record<string, unknown>),
        (o) => (o.isError ? outputErrorCode(o.text) : undefined),
      );
      return { isError: out.isError, content: [{ type: "text" as const, text: out.text }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text" as const, text: failureText(e) }] };
    }
  });

  return server;
}
