import { join } from "node:path";
import { IrisError } from "./iris.ts";
import { callRequests, JsonLinesFile } from "./request-log.ts";
import { VaultBelongsToOther, VaultTooLarge, BadVaultPath } from "./vault.ts";

/** One tool call. Never arguments, results, paths or error text: a name, timings, a plain code and request ids. */
export interface ToolRecord {
  at: string;
  tool: string;
  ms: number;
  ok: boolean;
  /** A short fixed code (see `errorCode`), present only when `ok` is false. */
  error?: string;
  /** The WB-Request-Id of each request to Wealth Beacon this call made (find them in requests.log or the server logs). */
  requestIds: string[];
}

/** Maps a failure to a fixed code. Messages can hold what the user typed, so only the code is ever logged. */
export function errorCode(e: unknown): string {
  if (e instanceof IrisError) {
    switch (e.code) {
      case "signed-out": return "not_signed_in";
      case "bad-request": case "unsupported-type": case "too-large": case "not-confirmed": case "wrong-report": return "invalid_input";
      case "rate-limited": return "rate_limited";
      case "unavailable": case "unreachable": case "client-outdated": case "client-blocked": return "unavailable";
      case "unknown-tool": return "not_found";
      case "bad-response": return "internal";
      default: return "error";
    }
  }
  if (e instanceof VaultBelongsToOther || e instanceof VaultTooLarge || e instanceof BadVaultPath) return "invalid_input";
  return "internal";
}

/** The code for a tool that answered with an error result instead of throwing. Its text is never kept. */
export function outputErrorCode(text: string): string {
  return /^Invalid arguments/.test(text) ? "invalid_input" : "error";
}

/** `logs/tools.log` next to requests.log, with the same mode and rotation. */
export class ToolLog {
  private readonly out: JsonLinesFile<ToolRecord>;

  constructor(dataDir?: string, maxBytes?: number) {
    this.out = new JsonLinesFile(dataDir ? join(dataDir, "logs", "tools.log") : undefined, maxBytes);
  }

  /**
   * Runs one tool call and logs it. Requests made inside `fn` are attributed to this call (AsyncLocalStorage follows
   * the call's own async chain, so concurrent calls do not mix). `fn` returns its outcome: ok, or an error code.
   * Whatever `fn` throws is rethrown after logging; a logging failure never changes the outcome.
   */
  async run<T>(tool: string, fn: () => Promise<T>, outcome: (r: T) => string | undefined): Promise<T> {
    const ids = new Set<string>();
    const started = Date.now();
    const at = new Date(started).toISOString();
    const log = (error: string | undefined) => {
      try {
        this.out.write({ at, tool, ms: Date.now() - started, ok: error === undefined, ...(error !== undefined && { error }), requestIds: [...ids] });
      } catch {}
    };
    let r: T;
    try {
      r = await callRequests.run(ids, fn);
    } catch (e) {
      let code = "internal";
      try { code = errorCode(e); } catch {}
      log(code);
      throw e;
    }
    // Logging-only work: a throwing `outcome` (or a null result) must never change the tool's result.
    let code: string | undefined;
    try { code = outcome(r); } catch { code = "internal"; }
    log(code);
    return r;
  }

  flushed(): Promise<void> {
    return this.out.flushed();
  }
}
