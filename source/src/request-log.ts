import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";

/** One request to iris. Never the body, query string or headers: only what support needs to find it in the logs. */
export interface RequestRecord {
  at: string;
  method: string;
  /** The route, without its query string (`/desktop/advance-tax/v1/tools/get_status`). */
  path: string;
  requestId: string;
  /** The HTTP status, or 0 when iris could not be reached. */
  status: number;
  ms: number;
  /** Set on a second record for the same request when the tool answered with an error or an `ok: false` refusal (HTTP
   * 200 hides it): a plain code, the names of bad arguments, or a fixed sentence from explore_check or
   * save_learned_recipe. Never a value the user typed. */
  toolError?: string;
}

const RECENT = 20;
const MAX_FILE_BYTES = 1_000_000;

/** A short random id per request, sent as WB-Request-Id. The server logs it, so a user can quote it to support. */
export function newRequestId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Appends JSON lines to a file (mode 0600, folder 0700). The file holds one generation of history: past `maxBytes` it
 * moves to `<file>.1`, replacing the one before. Writing is best effort; a failure never reaches the caller.
 */
export class JsonLinesFile<T> {
  private readonly file: string | undefined;
  private readonly maxBytes: number;
  private writing: Promise<void> = Promise.resolve();
  /** The log folder has been made by this process; cleared after a failed write, so a deleted folder is made again. */
  private dirMade = false;

  constructor(file?: string, maxBytes = MAX_FILE_BYTES) {
    this.file = file;
    this.maxBytes = maxBytes;
  }

  write(r: T): void {
    const file = this.file;
    if (!file) return;
    this.writing = this.writing
      .then(() => this.append(file, r))
      .catch(() => {
        this.dirMade = false;
      });
  }

  /** Resolves when every record so far has been written (tests). */
  flushed(): Promise<void> {
    return this.writing;
  }

  private async append(file: string, r: T): Promise<void> {
    if (!this.dirMade) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      this.dirMade = true;
    }
    const size = await stat(file).then((s) => s.size).catch(() => 0);
    if (size > this.maxBytes) await rename(file, `${file}.1`);
    await appendFile(file, JSON.stringify(r) + "\n", { mode: 0o600 });
  }
}

/** The WealthBeacon requests made while one tool call runs (see tool-log.ts); RequestLog adds each request's id. */
export const callRequests = new AsyncLocalStorage<Set<string>>();

/** Keeps the last requests in memory (for the diagnostics tool) and, when given a file, appends each as a JSON line. */
export class RequestLog {
  private readonly out: JsonLinesFile<RequestRecord>;
  private readonly recent: RequestRecord[] = [];

  constructor(file?: string, maxBytes = MAX_FILE_BYTES) {
    this.out = new JsonLinesFile(file, maxBytes);
  }

  record(r: RequestRecord): void {
    this.recent.push(r);
    if (this.recent.length > RECENT) this.recent.shift();
    if (r.requestId) callRequests.getStore()?.add(r.requestId);
    this.out.write(r);
  }

  /** The most recent requests, newest last. */
  last(): RequestRecord[] {
    return [...this.recent];
  }

  flushed(): Promise<void> {
    return this.out.flushed();
  }
}
