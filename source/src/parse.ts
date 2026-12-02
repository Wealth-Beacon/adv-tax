import { createHash } from "node:crypto";
import { IrisError, SignedOut, tagged, type Iris } from "./iris.ts";

export const PARSE_PATH = "/desktop/parse/v1";
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Problem types whose detail comes from the parser and tells the user what to do. */
const PARSER_MESSAGES = new Set(["wrong-report", "format-changed", "not-a-statement"]);
const ACCEPT_SCHEMA = "parsed-statement; v=1";

export const CONTENT_TYPES: Record<string, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  pdf: "application/pdf",
  csv: "text/csv",
};

export interface ParseEnvelope {
  schema_version: string;
  parser_id: string;
  parser_version: string;
  method: string;
  input_sha256: string;
  statement: Record<string, unknown>;
}

// iris problem "type" -> what the user is told.
const PROBLEMS: Record<string, string> = {
  "client-blocked": "This version of the extension is too old for cloud parsing. Update it.",
  "schema-unsupported": "Cloud parsing doesn't support this version yet.",
  "too-large": "The file is larger than 20 MB, which is more than any statement should be.",
  "wrong-report": "This isn't the report Advance tax needs.",
  "format-changed": "The statement's layout has changed.",
  "not-a-statement": "This file doesn't look like a broker statement.",
  "unsupported-layout": "This statement's layout is not one the deterministic eCAS reader supports.",
  "password-required": "This PDF is password protected. Ask the user for its password.",
  "wrong-password": "That password doesn't open the PDF.",
  "rate-limited": "Too many files sent to Wealth Beacon this hour. Try again later.",
  unavailable: "Wealth Beacon cloud parsing is unavailable right now. Try again later.",
};

/** Sends one file to iris for deterministic parsing. The body is the raw file and nothing else: no name, no PAN. */
export async function parseStatement(
  iris: Iris,
  jwt: string,
  data: Uint8Array,
  fileType: string,
  opts: { password?: string; hint?: string } = {},
): Promise<ParseEnvelope> {
  const contentType = CONTENT_TYPES[fileType];
  if (!contentType) throw new IrisError("unsupported-type", `A .${fileType} file can't be parsed. Use xlsx, xls, csv or pdf.`);
  if (data.length > MAX_UPLOAD_BYTES) throw new IrisError("too-large", PROBLEMS["too-large"] as string, false, 413);
  const headers: Record<string, string> = { "Content-Type": contentType, "WB-Accept-Schema": ACCEPT_SCHEMA };
  if (opts.hint) headers["WB-Parser-Hint"] = opts.hint;
  if (opts.password) headers["WB-Document-Password"] = opts.password;
  const res = await iris.authed(PARSE_PATH, jwt, { body: data as BodyInit, headers, timeoutMs: 60_000 });
  try {
    return await readEnvelope(res, data);
  } catch (e) {
    throw tagged(iris, res, e);
  }
}

async function readEnvelope(res: Response, data: Uint8Array): Promise<ParseEnvelope> {
  if (res.status !== 200) {
    const body: unknown = await res.json().catch(() => null);
    const code = (body as { type?: unknown } | null)?.type;
    const known = typeof code === "string" ? PROBLEMS[code] : undefined;
    // The parser's own message names sheets and rows only, never cell contents, so it is safe to relay.
    const detail = (body as { detail?: unknown } | null)?.detail;
    const message = typeof detail === "string" && detail.length > 0 && detail.length < 600 && PARSER_MESSAGES.has(code as string) ? detail : known;
    if (known) {
      const err = new IrisError(code as string, message as string, code === "rate-limited" || code === "unavailable", res.status);
      err.modelRead = code === "wrong-report" && (body as { model_read?: unknown } | null)?.model_read === true;
      throw err;
    }
    if (res.status === 413) throw new IrisError("too-large", PROBLEMS["too-large"] as string, false, 413);
    if (res.status === 429) throw new IrisError("rate-limited", PROBLEMS["rate-limited"] as string, true, 429);
    throw new IrisError("unavailable", PROBLEMS["unavailable"] as string, true, res.status);
  }
  const env = (await res.json().catch(() => null)) as Partial<ParseEnvelope> | null;
  if (!env || typeof env.input_sha256 !== "string" || typeof env.statement !== "object" || env.statement === null) {
    throw new IrisError("bad-response", "Wealth Beacon sent an unexpected answer.");
  }
  if (env.input_sha256.toLowerCase() !== createHash("sha256").update(data).digest("hex")) {
    throw new IrisError("bad-response", "Wealth Beacon's answer was for a different file.");
  }
  return env as ParseEnvelope;
}

export { SignedOut };
