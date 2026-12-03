import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname } from "node:path";
import { NO_EXPLORATION, PolicyUnavailable, type Agent } from "./agent.ts";
import { awaitFile, downloadNameToRegExp, globToRegExp, insideRoots, MAX_FILE_BYTES, newestMatching, passwordNotes, realClock, type Clock, type FoundFile } from "./files.ts";
import { IrisError } from "./iris.ts";
import { parseStatement, type ParseEnvelope } from "./parse.ts";
import { toolMeta } from "./remote-tools.ts";
import { jsonOutput, type Output, type ToolDef } from "./tool-types.ts";

/**
 * The tools that touch files on this Mac. The extension reads the file, has Wealth Beacon parse it, and sends the
 * parsed result to the server tool that applies the import rules. The model never gets a path outside the agent's
 * folders, and the raw file is read for one call and dropped.
 */

type Kind =
  | "invalid"
  | "not_allowed"
  | "wrong_report"
  | "unsupported_report"
  | "format_changed"
  | "model_read_available"
  | "password_needed"
  | "wrong_password";

const failure = (kind: Kind, message: string): Output => jsonOutput({ ok: false, kind, message }, true);
const recipeFailure = (message: string): Output => jsonOutput({ ok: false, message }, true);

const STATEMENT_NOTE = "statements are read only from set folders";
const DOWNLOAD_EXTENSIONS = new Set([".pdf", ".json", ".zip", ".csv", ".xlsx", ".xls"]);
const DOWNLOAD_PATTERNS = ["*.xlsx", "*.xls", "*.csv", "*.pdf"].map(globToRegExp);

function dirs(agent: Agent): string[] {
  return agent.roots().map((r) => r.dir);
}

/** The real path of a file the tools may read: right type, inside an allowed folder, a sensible size. */
export async function resolveAllowed(agent: Agent, path: string, ext: string | readonly string[], what = STATEMENT_NOTE): Promise<string | Output> {
  const exts = typeof ext === "string" ? [ext] : ext;
  if (!exts.some((e) => path.toLowerCase().endsWith(e))) return failure("invalid", `Only ${exts.join(", ")} files are supported here.`);
  await agent.ensureInbox();
  if (!(await realpath(path).catch(() => null))) return failure("invalid", `File not found: ${path}`);
  const real = await insideRoots(path, dirs(agent));
  if (!real) {
    return failure("not_allowed", `For your privacy, ${what}. Put the file in ${dirs(agent).join(" or ")} and try again.`);
  }
  const info = await stat(real);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) return failure("invalid", "That isn't a statement file of a sensible size.");
  return real;
}

export const isOutput = (v: string | Output): v is Output => typeof v !== "string";

/** Broker statements: Indian brokers' workbooks, and foreign brokers' statements (PDF, INDmoney's US order report as a
 * legacy .xls, and Interactive Brokers' Activity Statement as a .csv). */
export const STATEMENT_EXTENSIONS = [".xlsx", ".xls", ".csv", ".pdf"] as const;
type StatementType = "xlsx" | "xls" | "csv" | "pdf";
const OFFICIAL_PARSERS = new Set(["form26as", "ais"]);

function statementType(path: string): StatementType {
  const lower = path.toLowerCase();
  return lower.endsWith(".pdf") ? "pdf" : lower.endsWith(".xls") ? "xls" : lower.endsWith(".csv") ? "csv" : "xlsx";
}

/** What a refusal from the parser means for the user. `declined` is set when no parser accepted the file as a statement. */
function statementRefusal(e: IrisError): { out: Output; declined: boolean } | null {
  switch (e.code) {
    case "password-required":
      return { out: failure("password_needed", "Ask the user for this broker PDF's password, then retry ingest_statement."), declined: false };
    case "wrong-password":
      return { out: failure("wrong_password", "The supplied password did not open the broker PDF."), declined: false };
    case "wrong-report":
      // A known out-of-scope report (such as Groww's mutual fund report) is final: its message says what
      // to download. Only a file no parser recognised (a broker with no parser) may be read by the model.
      return e.modelRead
        ? { out: failure("unsupported_report", `${e.message} No tested parser reads this file: see get_guide topic statements-model-read.`), declined: true }
        : { out: failure("wrong_report", e.message), declined: false };
    case "format-changed":
      return { out: failure("format_changed", `The parser declined this layout: ${e.message} Follow get_guide topic statements-model-read or try the matching Excel export.`), declined: true };
    case "not-a-statement":
      return { out: failure("invalid", "No deterministic parser could read this broker statement. Follow get_guide topic statements-model-read or try the matching Excel export."), declined: true };
    case "too-large":
      return { out: failure("invalid", e.message), declined: false };
    default:
      return null;
  }
}

function documentRefusal(e: IrisError): Output | null {
  switch (e.code) {
    case "password-required":
      return failure(
        "password_needed",
        "This PDF is password protected. For an AIS the password is the PAN in lower case followed by the date of birth as ddmmyyyy. Ask the user to type it, then call this tool again with it.",
      );
    case "wrong-password":
      return failure("wrong_password", "That password doesn't open the PDF. Check the PAN is in lower case and the date is ddmmyyyy.");
    case "wrong-report":
      return failure("wrong_report", e.message);
    case "too-large":
      return failure("invalid", "This document exceeds the parser size limit. Use a smaller export.");
    default:
      return null;
  }
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === "string" ? (args[key] as string) : undefined;
}
function num(args: Record<string, unknown>, key: string, fallback: number): number {
  return typeof args[key] === "number" ? (args[key] as number) : fallback;
}

export function localFileTools(agent: Agent, clock: Clock = realClock): ToolDef[] {
  const def = (name: string, run: ToolDef["run"]): ToolDef => ({ ...toolMeta(name), run });

  /** Parses a file with Wealth Beacon and hands the result to the server tool that imports it. */
  async function parsedImport(
    fileType: StatementType,
    password: string | undefined,
    importTool: "ingest_parsed_statement" | "ingest_parsed_document",
    extra: Record<string, unknown>,
    onRefusal: (e: IrisError, raw: Buffer) => Output | null,
    real: string,
  ): Promise<Output> {
    return agent.withSession(async ({ jwt }) => {
      const raw = await readFile(real);
      const previous = agent.declined.get(real);
      if (importTool === "ingest_parsed_statement" && previous?.source === "official" &&
          previous.sha256 === createHash("sha256").update(raw).digest("hex")) {
        return failure("wrong_report", "This file was declined as an official document. Continue with ingest_tax_document.");
      }
      agent.declined.delete(real);
      let env: ParseEnvelope;
      try {
        env = await parseStatement(agent.iris, jwt, raw, fileType, password === undefined ? {} : { password });
      } catch (e) {
        if (e instanceof IrisError) {
          const refused = onRefusal(e, raw);
          if (refused) return refused;
        }
        throw e;
      }
      if (importTool === "ingest_parsed_statement" && OFFICIAL_PARSERS.has(env.parser_id)) {
        // A Form 26AS or AIS given as a statement: it has its own tool (and may need a password).
        return failure("wrong_report", "This is a Form 26AS or an AIS, not a broker statement. Import it with ingest_tax_document.");
      }
      if (importTool === "ingest_parsed_document" && !OFFICIAL_PARSERS.has(env.parser_id)) {
        // A broker statement (a foreign one now reads as a PDF too) given as a tax document: it has its own tool.
        return failure("wrong_report", "This is a broker statement, not a Form 26AS or an AIS. Import it with ingest_statement.");
      }
      const key = importTool === "ingest_parsed_statement" ? "statement" : "document";
      return agent.runRemote(importTool, { [key]: env.statement, source_sha256: env.input_sha256, ...extra }, [""]);
    });
  }

  const ingestStatement = def("ingest_statement", async (args) => {
    const real = await resolveAllowed(agent, str(args, "path") ?? "", STATEMENT_EXTENSIONS);
    if (isOutput(real)) return real;
    const pan = str(args, "pan");
    const out = await parsedImport(
      statementType(real),
      str(args, "password"),
      "ingest_parsed_statement",
      pan === undefined ? {} : { pan },
      (e, raw) => {
        const refusal = statementRefusal(e);
        if (!refusal) return null;
        if (refusal.declined) {
          const sha256 = createHash("sha256").update(raw).digest("hex");
          const prior = agent.declined.get(real);
          if (prior?.source === "official" && prior.sha256 === sha256) {
            return failure("wrong_report", "Use ingest_tax_document for this official document.");
          }
          agent.declined.set(real, { sha256, source: "statement" });
        }
        return refusal.out;
      },
      real,
    );
    if (!out.isError) {
      // The parser accepted this file: any exploring session that downloaded it has now been validated.
      for (const state of agent.sessions.values()) if (state["downloaded_path"] === real) state["validated"] = true;
    }
    return out;
  });

  const ingestTaxDocument = def("ingest_tax_document", async (args) => {
    const real = await resolveAllowed(agent, str(args, "path") ?? "", [".pdf", ".xls", ".xlsx"], "documents are read only from set folders");
    if (isOutput(real)) return real;
    const password = str(args, "password");
    return parsedImport(statementType(real), password, "ingest_parsed_document", {}, (e, raw) => {
      if (e.code === "format-changed" || e.code === "not-a-statement" || (e.code === "wrong-report" && e.modelRead)) {
        agent.declined.set(real, { sha256: createHash("sha256").update(raw).digest("hex"), source: "official" });
        return failure("model_read_available", "The tax document was not imported. Follow get_guide topic official_records to offer a consent-based Claude read of this file. If the PDF cannot be read, offer the matching XLS or XLSX export.");
      }
      return documentRefusal(e);
    }, real);
  });

  // --- finding what was just downloaded ----------------------------------------------------------------------------------

  const found = (f: FoundFile, notes: [boolean, string | null] = [false, null]) => ({
    found: true,
    path: f.path,
    fileName: f.fileName,
    sizeBytes: f.sizeBytes,
    likelyPasswordProtected: notes[0],
    passwordHint: notes[1],
    unlockConfirmationRequired: notes[0],
  });

  async function waitFor(pattern: string, args: Record<string, unknown>): Promise<FoundFile | null> {
    await agent.ensureInbox();
    const test = downloadNameToRegExp(pattern);
    return awaitFile(
      (notBefore) => newestMatching(dirs(agent), (n) => test.test(n), notBefore),
      { waitSeconds: num(args, "wait_seconds", 30), maxAgeSeconds: num(args, "max_age_seconds", 60) },
      clock,
    );
  }

  const findDownload = def("find_download", async (args) => {
    const broker = str(args, "broker") ?? "";
    const reportId = str(args, "report_id") ?? "";
    const taxYear = str(args, "tax_year") ?? "";
    const recipe = await agent.runRemote("get_recipe", { broker, tax_year: taxYear }, ["recipes/"]);
    if (recipe.isError) return recipe;
    const resolved = (JSON.parse(recipe.text) as { resolved: { reportId: string; filePattern: string }[] }).resolved;
    const report = resolved.find((r) => r.reportId === reportId);
    if (!report) return recipeFailure(`The ${broker} recipe has no report '${reportId}'.`);
    const file = await waitFor(report.filePattern, args);
    return jsonOutput(
      file
        ? found(file)
        : { found: false, message: `No file matching ${report.filePattern} appeared in the allowed folders. Ask the user to download it by hand.` },
    );
  });

  const findPortalDownload = def("find_portal_download", async (args) => {
    const site = str(args, "site") ?? "";
    const document = str(args, "document") ?? "";
    const taxYear = str(args, "tax_year") ?? "";
    const recipe = await agent.runRemote("get_portal_recipe", { site, document, tax_year: taxYear }, []);
    if (recipe.isError) return recipe;
    const resolved = (JSON.parse(recipe.text) as { resolved: { filePattern: string } | null }).resolved;
    if (!resolved) return recipeFailure(`The ${site} recipe has no document '${document}'.`);
    const file = await waitFor(resolved.filePattern, args);
    return jsonOutput(
      file
        ? found(file, passwordNotes(file.path, document))
        : { found: false, message: `No file matching ${resolved.filePattern} appeared in the allowed folders. Ask the user to download it by hand.` },
    );
  });

  const exploreFindDownload = def("explore_find_download", async (args) => {
    const id = agent.resolveExploration(args) ?? "";
    const state = agent.sessions.get(id);
    if (!state) return recipeFailure(NO_EXPLORATION);
    await agent.ensureInbox();
    const file = await awaitFile(
      async (notBefore) => {
        const candidates = await Promise.all(DOWNLOAD_PATTERNS.map((re) => newestMatching(dirs(agent), (n) => re.test(n), notBefore)));
        return candidates.filter((c): c is FoundFile => c !== null).sort((a, b) => b.mtimeMs - a.mtimeMs)[0] ?? null;
      },
      { waitSeconds: num(args, "wait_seconds", 30), maxAgeSeconds: num(args, "max_age_seconds", 60) },
      clock,
    );
    if (!file) return jsonOutput({ found: false, message: "No new document appeared in the allowed folders. Ask the user to download it." });
    state["downloaded_path"] = (await realpath(file.path).catch(() => null)) ?? file.path;
    state["validated"] = false;
    return jsonOutput(found(file, passwordNotes(file.path, typeof state["document"] === "string" ? state["document"] : null)));
  });

  // --- password-protected downloads: a gate before anything is unlocked ------------------------------------------------

  const confirmProtected = def("confirm_protected_document", async (args) => {
    const path = str(args, "path") ?? "";
    await agent.ensureInbox();
    const real = await insideRoots(path, dirs(agent));
    if (!(await realpath(path).catch(() => null))) return failure("invalid", `File not found: ${path}`);
    if (!DOWNLOAD_EXTENSIONS.has(extname(path).toLowerCase())) return failure("invalid", "That is not a supported download type.");
    if (!real) {
      return failure("not_allowed", `For your privacy, documents are read only from set folders. Put the file in ${dirs(agent).join(" or ")} and try again.`);
    }
    if (!(await stat(real)).isFile()) return failure("invalid", "That path is not a file.");
    const [likely, hint] = passwordNotes(real, str(args, "document"));
    if (!likely || hint === null) {
      return jsonOutput({
        ok: true,
        allowed: true,
        path: real,
        message: "This file is not treated as password-protected. You may call ingest_statement or the usual tools.",
      });
    }
    if (args["user_confirmed_unlock"] !== true) {
      return jsonOutput({
        ok: false,
        needsUserConfirmation: true,
        likelyPasswordProtected: true,
        passwordHint: hint,
        message:
          "This download is probably password-protected. Tell the user the hint below, ask whether you may unlock it and process it, and call again with user_confirmed_unlock true only after a clear yes. For AIS or 26AS, use confirm_protected_document first, then ingest_tax_document when they supply the password. Never construct or try passwords without that yes.",
      });
    }
    return jsonOutput({
      ok: true,
      allowed: true,
      path: real,
      message:
        "The user confirmed unlock and processing. Do not repeat their full PAN in chat. They may unlock the file locally and give you the path, or tell you the password only if they accept it appearing in this chat.",
    });
  });

  // --- the fallback: the model reads a document no parser supports ----------------------------------------------------------

  const PARSER_FIRST = "Call ingest_statement on this file first for a broker statement, or ingest_tax_document for an official PDF.";
  /** Only a file a real parser declined may be read by the model, and only as base64 for one call. */
  async function declinedFile(path: string, brokerOnly = false): Promise<Buffer | Output> {
    const real = await resolveAllowed(agent, path, STATEMENT_EXTENSIONS);
    if (isOutput(real)) return real;
    const decline = agent.declined.get(real);
    if (!decline || (brokerOnly && decline.source !== "statement")) return failure("invalid", PARSER_FIRST);
    if ((await stat(real)).size > 9 * 1024 * 1024) return failure("invalid", "That file is too large to read this way.");
    const raw = await readFile(real);
    if (createHash("sha256").update(raw).digest("hex") !== decline.sha256) return failure("invalid", PARSER_FIRST);
    return raw;
  }

  const readUnparsed = def("read_unparsed_document", async (args) => {
    const raw = await declinedFile(str(args, "path") ?? "");
    if (!Buffer.isBuffer(raw)) return raw;
    const { path: _path, ...rest } = args;
    return agent.runRemote("read_unparsed_document", { ...rest, file_base64: raw.toString("base64") }, ["consent.json"]);
  });

  const ingestExtracted = def("ingest_extracted_statement", async (args) => {
    const raw = await declinedFile(str(args, "path") ?? "", true);
    if (!Buffer.isBuffer(raw)) return raw;
    const { path: _path, ...rest } = args;
    return agent.runRemote("ingest_extracted_statement", { ...rest, file_base64: raw.toString("base64") }, [""]);
  });

  // --- the browser click policy: no vault file is read, so there is no reason for a round trip ---------------------

  /** Looks `pick` up in the cached policy bundle; a recipe it lacks may be newer than the cache, so ask once more. */
  async function withPolicy(
    pick: (policy: Awaited<ReturnType<Agent["policy"]>>) => Output | undefined,
    unknown: string,
  ): Promise<Output> {
    try {
      const first = pick(await agent.policy());
      if (first) return first;
      return pick(await agent.policy(true)) ?? jsonOutput({ allowed: false, reason: unknown });
    } catch (e) {
      if (e instanceof PolicyUnavailable) return jsonOutput({ allowed: false, reason: e.message });
      throw e;
    }
  }

  const checkClick = def("check_click", (args) => {
    const broker = str(args, "broker") ?? "";
    return withPolicy((policy) => {
      const recipe = policy.bundle.recipes[broker];
      return recipe && jsonOutput(policy.checkClick(recipe, { action: args["action"] as "open" | "click", url: str(args, "url") ?? "", label: str(args, "label") ?? null, role: str(args, "role") ?? null }));
    }, `No recipe for '${broker}'.`);
  });

  const checkPortalStep = def("check_portal_step", (args) => {
    const site = str(args, "site") ?? "";
    return withPolicy((policy) => {
      const recipe = policy.bundle.portals[site];
      return (
        recipe &&
        jsonOutput(
          policy.checkPortalStep(recipe, str(args, "document") ?? "", {
            action: args["action"] as "open" | "click" | "select" | "consent" | "type",
            url: str(args, "url") ?? "",
            label: str(args, "label") ?? null,
            role: str(args, "role") ?? null,
            value: str(args, "value") ?? null,
          }),
        )
      );
    }, `No portal recipe for '${site}'.`);
  });

  return [checkClick, checkPortalStep, ingestStatement, ingestTaxDocument, findDownload, findPortalDownload, exploreFindDownload, confirmProtected, readUnparsed, ingestExtracted];
}

export const LOCAL_FILE_TOOL_NAMES = new Set([
  "check_click",
  "check_portal_step",
  "ingest_statement",
  "ingest_tax_document",
  "find_download",
  "find_portal_download",
  "explore_find_download",
  "confirm_protected_document",
  "read_unparsed_document",
  "ingest_extracted_statement",
  "get_fund_lots",
]);
