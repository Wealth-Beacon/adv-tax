import { execFile } from "node:child_process";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { BUILD_COMMIT, CLIENT_ID, CLIENT_VERSION, type Config } from "./config.ts";
import { IrisError, SignedOut, type Iris } from "./iris.ts";
import { customerIdOf } from "./jwt.ts";
import { Policy, type PolicyBundle } from "./policy.ts";
import { callRemote, TOOL_PATH, type RemoteResult } from "./remote.ts";
import { startSignIn, type SignInSession } from "./signin-server.ts";
import { TokenStore } from "./token-store.ts";
import { Vault, VaultBelongsToOther, cleanPath } from "./vault.ts";

const STATEMENT_EXT = new Set([".xlsx", ".xls", ".csv", ".pdf", ".zip"]);
const PARTIAL_EXT = new Set([".crdownload", ".download", ".part", ".tmp"]);
const MAX_SESSIONS = 5;
/** Tools whose exploration state the extension holds: the model only ever sees the exploration id. */
const SESSION_TOOLS = new Set(["explore_check", "save_learned_recipe"]);
export const NO_EXPLORATION = "No such exploration session. Call explore_start first.";

export type Opener = (url: string) => void;

export function defaultOpener(url: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  execFile(cmd as string, args as string[], () => {});
}

export interface DownloadInfo {
  name: string;
  path: string;
  source: "inbox" | "downloads";
  bytes: number;
  modified: string;
}

export interface FoundFiles {
  files: DownloadInfo[];
  inboxDir: string;
  downloads: "included" | "off" | "unreadable";
  inboxUnreadable?: boolean;
}

/** The state behind the tools. The MCP wiring in server.ts and the tools in local-tools.ts are thin layers over it. */
/** Shorter than the 24-hour sign-in, so a refresh always happens while the token is still good. */
const POLICY_TTL_MS = 30 * 60 * 1000;

/** The click policy could not be loaded or read, so no browser action can be approved. */
export class PolicyUnavailable extends Error {
  constructor() {
    super("The browser safety check could not be loaded, so nothing can be approved. Stop and ask the user to do this step by hand.");
  }
}

/**
 * Tools whose answer is kept for a while. get_guide and get_portal_recipe are the same for every user until the next
 * server deploy. get_recipe also lists the signed-in user's own learned recipes, so the cache is cleared when one is
 * saved, and on sign-in, sign-out and wipe, so one account's answers never reach another.
 */
const STATIC_TOOLS = new Set(["get_guide", "get_portal_recipe", "get_recipe"]);
/** Saving one of these changes what a cached answer would say, so the cache is emptied after it succeeds. */
const CACHE_CLEARING_TOOLS = new Set(["save_learned_recipe"]);

export class Agent {
  readonly config: Config;
  readonly iris: Iris;
  readonly tokens: TokenStore;
  readonly vault: Vault;
  /** Real paths of files the parsers declined. Only these may be read by the model (the fallback). */
  readonly declined = new Map<string, { sha256: string; source: "statement" | "official" }>();
  /** Explore sessions' state, held here so the server stays stateless. */
  readonly sessions = new Map<string, Record<string, unknown>>();
  private readonly open: Opener;
  private readonly now: () => Date;
  private readonly staticCache = new Map<string, { result: RemoteResult; at: number }>();
  private policyCache: { policy: Policy; at: number } | null = null;
  private signInSession: SignInSession | null = null;
  /** Called when the sign-in ends here or the saved data is wiped, so state held in memory for the user can be dropped. */
  readonly onSessionEnd = new Set<() => void>();

  constructor(config: Config, iris: Iris, open: Opener = defaultOpener, now: () => Date = () => new Date()) {
    this.config = config;
    this.iris = iris;
    this.open = open;
    this.now = now;
    this.tokens = new TokenStore(config.dataDir, now);
    this.vault = new Vault(config.dataDir);
  }

  // --- sign-in ----------------------------------------------------------------------------------------------------

  async signIn(): Promise<{ status: "already-signed-in" | "waiting"; url?: string; expiresAt?: string }> {
    const existing = await this.tokens.load();
    if (existing) return { status: "already-signed-in", expiresAt: existing.expiresAt };
    if (!this.signInSession) {
      const session = await startSignIn({
        iris: this.iris,
        deviceName: this.config.deviceName,
        idleMs: this.config.signInIdleMs,
        onSignedIn: async (t) => {
          await this.tokens.save(t);
          this.staticCache.clear();
        },
      });
      this.signInSession = session;
      void session.done.then(() => {
        if (this.signInSession === session) this.signInSession = null;
      });
    }
    this.open(this.signInSession.url);
    return { status: "waiting", url: this.signInSession.url };
  }

  async whoami(): Promise<{ signedIn: boolean; expiresAt?: string; minutesLeft?: number }> {
    const t = await this.tokens.load();
    if (!t) return { signedIn: false };
    return { signedIn: true, expiresAt: t.expiresAt, minutesLeft: Math.max(0, Math.round((Date.parse(t.expiresAt) - Date.now()) / 60000)) };
  }

  /** Revokes this Mac's token on iris and deletes it here. The saved data is left alone. */
  async signOut(): Promise<{ signedOut: boolean; revokedOnServer: boolean }> {
    const t = await this.tokens.load();
    if (!t) return { signedOut: false, revokedOnServer: false };
    const revoked = await this.iris.signOut(t.jwt);
    await this.tokens.clear();
    this.staticCache.clear();
    for (const f of this.onSessionEnd) f();
    return { signedOut: true, revokedOnServer: revoked };
  }

  /** The live sign-in and the account it belongs to; ties the vault to that account. Throws SignedOut when there is none. */
  async session(): Promise<{ jwt: string; customerId: string }> {
    const t = await this.tokens.load();
    if (!t) throw new SignedOut();
    const customerId = customerIdOf(t.jwt);
    if (!customerId) {
      await this.tokens.clear();
      throw new SignedOut();
    }
    try {
      await this.vault.bind(customerId, false); // only a check: Iris has not accepted this token yet
    } catch (e) {
      if (e instanceof VaultBelongsToOther) await this.tokens.clear(); // this token cannot be used on this Mac
      throw e;
    }
    return { jwt: t.jwt, customerId };
  }

  /** Runs `fn` with the live session. A dead token ends the sign-in here, as everywhere else. */
  async withSession<T>(fn: (s: { jwt: string; customerId: string }) => Promise<T>): Promise<T> {
    const s = await this.session();
    try {
      const result = await fn(s);
      await this.vault.bind(s.customerId); // Iris took the token, so the vault may now be created for this account
      return result;
    } catch (e) {
      if (e instanceof SignedOut) await this.tokens.clear();
      throw e;
    }
  }

  // --- the click policy ---------------------------------------------------------------------------------------------

  /**
   * The browser click policy, from the policy bundle the server serves (every recipe and the policy constants). It is the same for
   * every user, so it is fetched once per half hour and applied here: check_click costs no round trip. `fresh` refetches,
   * for a recipe the cached bundle does not have yet.
   */
  async policy(fresh = false): Promise<Policy> {
    const cached = this.policyCache;
    if (!fresh && cached && this.now().getTime() - cached.at < POLICY_TTL_MS) return cached.policy;
    const reply = await this.runRemote("get_policy_bundle", {}, []);
    if (reply.isError) throw new PolicyUnavailable();
    let policy: Policy;
    try {
      policy = new Policy(JSON.parse(reply.text) as PolicyBundle);
    } catch {
      throw new PolicyUnavailable();
    }
    this.policyCache = { policy, at: this.now().getTime() };
    return policy;
  }

  // --- the server-side tools ---------------------------------------------------------------------------------------

  /**
   * Runs a server-side tool. The server is stateless, so the vault files the tool needs go with the call and what it
   * changed comes back. Files it hands back for the user (reports) are written to the Reports folder, and the paths in
   * the result are replaced by where they were written.
   */
  async runRemote(name: string, args: Record<string, unknown>, needs: string[]): Promise<RemoteResult> {
    const key = STATIC_TOOLS.has(name) ? `${name}:${JSON.stringify(args)}` : null;
    const hit = key ? this.staticCache.get(key) : undefined;
    if (hit && this.now().getTime() - hit.at < POLICY_TTL_MS) return hit.result;
    const result = await this.callRemoteTool(name, args, needs);
    if (key && !result.isError) this.staticCache.set(key, { result, at: this.now().getTime() });
    if (CACHE_CLEARING_TOOLS.has(name) && !result.isError) this.staticCache.clear();
    return result;
  }

  private async callRemoteTool(name: string, args: Record<string, unknown>, needs: string[]): Promise<RemoteResult> {
    return this.withSession(async ({ jwt }) => {
      let sent = args;
      if (SESSION_TOOLS.has(name)) {
        const id = this.resolveExploration(args);
        if (id === null) return { text: JSON.stringify({ ok: false, message: NO_EXPLORATION }, null, 2), isError: true };
        const { session_id: _older, exploration_id: _given, ...rest } = args;
        const state = this.sessions.get(id);
        sent = { ...rest, exploration_id: id, ...(state && { session_state: state }) };
      }
      const reply = await callRemote(this.iris, this.vault, jwt, name, sent, needs);
      if (reply.isError || /"ok"\s*:\s*false/.test(reply.text)) this.noteToolError(name, reply);  // any JSON spacing
      if (reply.session && typeof reply.session["id"] === "string") this.keepSession(reply.session["id"], reply.session);
      let text = reply.text;
      for (const [rel, base64] of Object.entries(reply.outputs)) {
        const file = join(this.config.reportsDir, cleanPath(rel));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, Buffer.from(base64, "base64"), { mode: 0o600 });
        text = text.split(rel).join(file);
      }
      return { text, isError: reply.isError };
    });
  }

  /**
   * The exploration a call is about: the id the model gave (`exploration_id`, or the older `session_id`), else the most
   * recent one this process holds. The Claude app has been seen dropping an argument called `session_id` before it
   * reached the plugin, so the call must not depend on the model passing it. Null when nothing was started.
   */
  resolveExploration(args: Record<string, unknown>): string | null {
    for (const key of ["exploration_id", "session_id"]) {
      const given = args[key];
      if (typeof given === "string" && given !== "") return given;
    }
    return this.latestExploration();
  }

  /** The most recently started or used exploration (a session moves to the end each time it is updated). */
  latestExploration(): string | null {
    let latest: string | null = null;
    for (const id of this.sessions.keys()) latest = id;
    return latest;
  }

  /**
   * A tool that answers HTTP 200 with an error, or with `ok: false` (a refusal such as "no such exploration session"),
   * is invisible in the request log. Record what failed: the names of bad arguments, and for the two tools whose failure
   * texts are fixed sentences (explore_check, save_learned_recipe) that sentence; otherwise only a plain code. Other
   * failure texts can quote what the user typed (explore_start names the site and domain), so they are not kept.
   */
  private noteToolError(name: string, reply: { text: string; requestId?: string }): void {
    const bad = reply.text.match(/^Invalid arguments: [a-z_., ]{1,80}\./)?.[0];
    const message = /^(explore_check|save_learned_recipe)$/.test(name) ? reply.text.match(/"message":\s*"([^"]{1,100})/)?.[1] : undefined;
    this.iris.log.record({
      at: this.now().toISOString(), method: "TOOL", path: `${TOOL_PATH}${name}`, requestId: reply.requestId ?? "", status: 200, ms: 0,
      toolError: bad ?? message ?? "tool-error",
    });
  }

  private keepSession(id: string, state: Record<string, unknown>): void {
    this.sessions.delete(id);
    this.sessions.set(id, state);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
  }

  /**
   * Start here. Signed out, the answer is local: sign in. Otherwise the server works out where the user is, from what
   * is saved on this Mac, and returns the next step with its instructions.
   */
  async getStatus(args: Record<string, unknown>, needs: string[]): Promise<RemoteResult> {
    const signInStep = (reason: string): RemoteResult => ({
      isError: false,
      text: JSON.stringify(
        {
          signedIn: false,
          nextStep: {
            stage: "sign_in",
            reason,
            instructions:
              "Call sign_in, then tell the user a page opened on their Mac where they type the mobile number of their Otto " +
              "account and the SMS code. You never type either. When they say they are done, call get_status again. " +
              "If the page says the number is not an Otto account, tell them to download Otto Money and sign up, then stop.",
          },
        },
        null,
        2,
      ),
    });
    if (!(await this.tokens.load())) return signInStep("The user is not signed in.");
    try {
      return await this.runRemote("get_status", args, needs);
    } catch (e) {
      if (e instanceof SignedOut) return signInStep("The sign-in has ended (it lasts 24 hours).");
      throw e;
    }
  }

  /** Deletes the saved data on this Mac. The sign-in is left alone. */
  async wipeVault(confirm: boolean): Promise<{ wiped: boolean }> {
    if (!confirm) throw new IrisError("not-confirmed", "Nothing was deleted. Ask the user, then call again with confirm=true.");
    await this.vault.wipe();
    this.staticCache.clear();
    this.declined.clear();
    this.sessions.clear();
    for (const f of this.onSessionEnd) f();
    return { wiped: true };
  }

  // --- folders and files ---------------------------------------------------------------------------------------------

  /** The folders the agent may read, in order. The agent folder is always one; Downloads only if the user allows it. */
  roots(): { source: "inbox" | "downloads"; dir: string }[] {
    const roots: { source: "inbox" | "downloads"; dir: string }[] = [{ source: "inbox", dir: this.config.inboxDir }];
    if (this.config.useDownloads) roots.push({ source: "downloads", dir: this.config.downloadsDir });
    return roots;
  }

  async ensureInbox(): Promise<void> {
    await mkdir(this.config.inboxDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Newest statement-like files in the agent folder and, if allowed, Downloads. Names and sizes only; nothing is
   * read. A folder that can't be read (macOS may refuse Downloads) is reported, not fatal.
   */
  async listStatementFiles(opts: { withinMinutes?: number; limit?: number } = {}): Promise<FoundFiles> {
    await this.ensureInbox();
    const cutoff = Date.now() - (opts.withinMinutes ?? 24 * 60) * 60_000;
    const found: DownloadInfo[] = [];
    const unreadable: string[] = [];
    for (const { source, dir } of this.roots()) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        unreadable.push(source);
        continue;
      }
      for (const name of names) {
        const ext = extname(name).toLowerCase();
        if (name.startsWith(".") || PARTIAL_EXT.has(ext) || !STATEMENT_EXT.has(ext)) continue;
        const path = join(dir, name);
        const s = await stat(path).catch(() => null);
        if (!s?.isFile() || s.mtimeMs < cutoff) continue;
        found.push({ name, path, source, bytes: s.size, modified: s.mtime.toISOString() });
      }
    }
    found.sort((x, y) => y.modified.localeCompare(x.modified));
    return {
      files: found.slice(0, opts.limit ?? 5),
      inboxDir: this.config.inboxDir,
      downloads: this.config.useDownloads ? (unreadable.includes("downloads") ? "unreadable" : "included") : "off",
      ...(unreadable.includes("inbox") ? { inboxUnreadable: true } : {}),
    };
  }

  /** What this process runs on and whether it can see the folders: the evidence for the Desktop spike. */
  async diagnostics(): Promise<Record<string, unknown>> {
    const probe = async (dir: string): Promise<Record<string, unknown>> => {
      try {
        return { readable: true, entries: (await readdir(dir)).length };
      } catch (e) {
        return { readable: false, error: (e as NodeJS.ErrnoException).code ?? "unknown" };
      }
    };
    await this.ensureInbox().catch(() => {});
    const downloads = this.config.useDownloads ? await probe(this.config.downloadsDir) : { skipped: "turned off in settings" };
    return {
      version: CLIENT_VERSION,
      build: BUILD_COMMIT,
      client: CLIENT_ID,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      execPath: process.execPath,
      pid: process.pid,
      parentPid: process.ppid,
      baseUrl: this.config.baseUrl,
      downloadsDir: this.config.downloadsDir,
      downloads,
      inboxDir: this.config.inboxDir,
      inbox: await probe(this.config.inboxDir),
      reportsDir: this.config.reportsDir,
      // Ask the user for both files: requests.log (each request to Wealth Beacon) and tools.log (each tool call, with
      // the ids of the requests it made).
      requestLog: join(this.config.dataDir, "logs", "requests.log"),
      toolLog: join(this.config.dataDir, "logs", "tools.log"),
      // The last requests to Wealth Beacon (route, id, status, ms; status 0 = unreachable). Support finds a request
      // in the server logs by its requestId.
      recentRequests: this.iris.log.last(),
    };
  }
}
