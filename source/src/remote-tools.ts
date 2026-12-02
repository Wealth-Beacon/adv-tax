import manifest from "./tool-manifest.json" with { type: "json" };
import needs from "./tool-needs.json" with { type: "json" };

interface ManifestTool {
  name: string;
  title?: string | null;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { read_only_hint?: boolean; open_world_hint?: boolean; destructive_hint?: boolean; idempotent_hint?: boolean } | null;
}

export interface ToolMeta {
  name: string;
  title: string | undefined;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
}

/** What the model sees for a tool: its description and argument schema, from the manifest. */
export function toolMeta(name: string): ToolMeta {
  const t = (manifest.tools as ManifestTool[]).find((x) => x.name === name);
  if (!t || !t.inputSchema) throw new Error(`Tool ${name} is not in the manifest.`);
  const a = t.annotations ?? {};
  return {
    name,
    title: t.title ?? undefined,
    description: t.description,
    inputSchema: t.inputSchema,
    // The manifest keeps the server's snake_case names; MCP wants camelCase.
    annotations: {
      ...(a.read_only_hint !== undefined && { readOnlyHint: a.read_only_hint }),
      ...(a.open_world_hint !== undefined && { openWorldHint: a.open_world_hint }),
      ...(a.destructive_hint !== undefined && { destructiveHint: a.destructive_hint }),
      ...(a.idempotent_hint !== undefined && { idempotentHint: a.idempotent_hint }),
    },
  };
}

/** The vault files each server-side tool reads, from the server's tool registry (so only those files are sent). */
export const TOOL_NEEDS: Record<string, string[]> = Object.fromEntries(
  Object.entries(needs.tools as Record<string, { needs: string[] }>).map(([name, v]) => [name, v.needs]),
);

/** Server tools the model must never call directly: the extension calls them after parsing a file. */
export const INTERNAL_TOOLS = new Set(["ingest_parsed_statement", "ingest_parsed_document", "ingest_fund_lots"]);

export function manifestNames(): string[] {
  return (manifest.tools as ManifestTool[]).map((t) => t.name);
}
