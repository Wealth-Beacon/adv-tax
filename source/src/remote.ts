import { IrisError, tagged, type Iris } from "./iris.ts";
import type { Vault } from "./vault.ts";

export const TOOL_PATH = "/desktop/advance-tax/v1/tools/";
/** The newest tool contract this extension understands. A newer server asks the user to update. */
export const SUPPORTED_CONTRACT = 1;

export interface RemoteResult {
  text: string;
  isError: boolean;
}

/** The full reply: besides the text, an explore session's new state and files for the user's Mac (base64). */
export interface RemoteReply extends RemoteResult {
  session: Record<string, unknown> | null;
  outputs: Record<string, string>;
  /** The WB-Request-Id of the call, for the log. */
  requestId?: string;
}

const UNAVAILABLE = "The advance-tax service is unavailable right now. Try again in a few minutes.";

/**
 * Runs one tool on the server. The server is stateless: it gets the tool's arguments and the part of the vault the
 * tool reads, and returns the result and the files the tool changed. Nothing is kept there. The changes are applied
 * to the vault on this Mac only after the whole reply has checked out.
 */
export async function callRemote(
  iris: Iris,
  vault: Vault,
  jwt: string,
  name: string,
  args: Record<string, unknown>,
  needs: string[],
): Promise<RemoteReply> {
  const files = await vault.readRemoteFiles(needs);
  const res = await iris.authed(TOOL_PATH + name, jwt, {
    body: JSON.stringify({ args, files }),
    headers: { "Content-Type": "application/json" },
    timeoutMs: 60_000,
  });
  try {
    const reply = await readReply(vault, res);
    const requestId = iris.requestId(res);
    return requestId === undefined ? reply : { ...reply, requestId };
  } catch (e) {
    throw tagged(iris, res, e);
  }
}

async function readReply(vault: Vault, res: Response): Promise<RemoteReply> {
  const data: unknown = await res.json().catch(() => null);
  if (res.status !== 200) throw refusal(res.status, data);
  const reply = data as {
    contract?: unknown;
    isError?: unknown;
    result?: unknown;
    changes?: unknown;
    session?: unknown;
    outputs?: unknown;
  } | null;
  if (typeof reply?.contract === "number" && reply.contract > SUPPORTED_CONTRACT) {
    throw new IrisError("client-outdated", "This version of the extension is out of date. Ask the user to update it.");
  }
  const session = reply?.session ?? null;
  if (
    typeof reply?.result !== "string" ||
    typeof reply.isError !== "boolean" ||
    !isChanges(reply.changes) ||
    !isObjectOrNull(session) ||
    !isStrings(reply.outputs ?? {})
  ) {
    throw new IrisError("bad-response", "Wealth Beacon sent an unexpected answer.");
  }
  await vault.applyRemoteChanges(reply.changes);
  return { text: reply.result, isError: reply.isError, session, outputs: (reply.outputs ?? {}) as Record<string, string> };
}

function isChanges(value: unknown): value is Record<string, string | null> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => v === null || typeof v === "string")
  );
}

function isObjectOrNull(value: unknown): value is Record<string, unknown> | null {
  return value === null || (typeof value === "object" && !Array.isArray(value));
}

function isStrings(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");
}

function refusal(status: number, body: unknown): IrisError {
  const type = (body as { type?: unknown } | null)?.type;
  if (type === "unknown-tool") {
    return new IrisError("unknown-tool", "This version of the extension doesn't match the server. Ask the user to update it.", false, status);
  }
  if (type === "client-blocked") {
    return new IrisError("client-blocked", "This version of the extension is no longer supported. Ask the user to update it.", false, status);
  }
  if (type === "too-large") return new IrisError("too-large", "The saved data is too large to send.", false, status);
  if (status === 429) return new IrisError("rate-limited", "Too many requests. Try again in a few minutes.", true, status);
  return new IrisError("unavailable", UNAVAILABLE, true, status);
}
