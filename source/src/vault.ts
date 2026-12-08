import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

/** This vault belongs to a different Wealth Beacon account than the one now signed in. */
/** `""` is the whole vault; any other prefix matches a file or folder of that exact name, so `recipes` is not `recipes-extra`. */
function underPrefix(path: string, prefix: string): boolean {
  if (prefix === "") return true;
  const dir = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return path === prefix || path.startsWith(dir);
}

/**
 * Areas of the vault that never leave this Mac. otto/ holds the user's Otto data (accounts, manual assets, profile)
 * that development tools read locally. The remote path (readRemoteFiles, applyRemoteChanges) can neither send
 * these files to the server nor accept a write or delete of them from a reply, whatever a tool's `needs` says.
 */
let tmpCounter = 0;

/** The file that names the renames and deletes of a change that has been decided but may not be finished. */
const JOURNAL = "journal.json";
interface Journal {
  renames: { tmp: string; file: string }[];
  deletes: string[];
}

export const LOCAL_ONLY_PREFIXES = ["otto/"];

/**
 * The Mac's default filesystem (APFS) ignores case and Unicode normalisation in names, so `Otto/x` and `OTTO/x` are
 * the same file as `otto/x`. Compare folded forms, or a reply could write through to otto/ under another spelling.
 */
function fold(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** `path` is inside a local-only area. */
function isLocalOnly(path: string): boolean {
  return LOCAL_ONLY_PREFIXES.some((p) => underPrefix(fold(path), fold(p)));
}

/** `path` is inside a local-only area, or is a folder that holds one (`otto` itself): a reply may not write either. */
function touchesLocalOnly(path: string): boolean {
  return isLocalOnly(path) || LOCAL_ONLY_PREFIXES.some((p) => underPrefix(fold(p), fold(path)));
}

export class VaultBelongsToOther extends Error {
  constructor() {
    super(
      "The saved tax data on this Mac belongs to a different Wealth Beacon account. " +
        "Sign in with that account, or ask the user whether to wipe it (wipe_vault with confirm=true).",
    );
  }
}

/** The local size limit matches the server's limit for vault snapshots. */
export const MAX_FILES_BYTES = 12 * 1024 * 1024;

export class VaultTooLarge extends Error {
  constructor() {
    super("The saved data is too large to send. Nothing was changed.");
  }
}

export class BadVaultPath extends Error {
  constructor() {
    super("The server named a file outside the saved data. Nothing was changed.");
  }
}

/** A plain relative posix path: no leading slash, no empty, '.' or '..' parts, no backslash or NUL. */
export function cleanPath(path: string): string {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) throw new BadVaultPath();
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) throw new BadVaultPath();
  return path;
}

/**
 * The vault lives on this Mac and holds the user's tax state. It is tied to the Wealth Beacon account that created
 * it, and it does not depend on the sign-in token, so it survives a re-login. Raw statements are never kept, and
 * the full PAN is never written: each person file holds only the masked PAN and a SHA-256 of the PAN. The server keeps
 * nothing from the vault; it works on the copy sent with each call and returns the changes for this Mac to save.
 *
 *   <dir>/vault.json   { version, customerId, createdAt }
 *   <dir>/files/...    the tool-managed files, at the paths the server uses (people, years, ledgers, inputs, reports)
 */
export class Vault {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "vault");
  }

  /**
   * Ties the vault to this customer. Throws if it belongs to someone else. With `create` false it only checks, so a
   * token that Iris has not accepted yet cannot claim a vault that has no owner.
   */
  async bind(customerId: string, create = true): Promise<void> {
    await this.settled();
    const meta = await this.readJson<{ customerId?: string }>(join(this.dir, "vault.json"));
    if (meta) {
      if (meta.customerId !== customerId) throw new VaultBelongsToOther();
      return;
    }
    if (!create) return;
    await this.writeJson(join(this.dir, "vault.json"), { version: 1, customerId, createdAt: new Date().toISOString() });
  }

  /**
   * The files the remote tools read and write are stored under <vault>/files using the server's relative paths.
   * Only files under the requested prefixes are returned.
   */
  async readFiles(prefixes: string[], maxBytes = MAX_FILES_BYTES): Promise<Record<string, string>> {
    await this.settled();
    const root = join(this.dir, "files");
    const out: Record<string, string> = {};
    let total = 0;
    const walk = async (rel: string): Promise<void> => {
      for (const name of await readdir(join(root, rel)).catch(() => [] as string[])) {
        const path = rel ? `${rel}/${name}` : name;
        const info = await stat(join(root, path)).catch(() => null);
        if (!info) continue;
        if (info.isDirectory()) {
          await walk(path);
        } else if (info.isFile() && (prefixes.some((p) => underPrefix(path, p)))) {
          total += info.size;
          if (total > maxBytes) throw new VaultTooLarge();
          out[path] = await readFile(join(root, path), "utf8");
        }
      }
    };
    await walk("");
    return out;
  }

  /**
   * What a remote tool call may send: the files under the asked-for prefixes, never anything local-only. A need of
   * "" (the whole vault) therefore stops short of otto/, and a need that names otto/ is dropped.
   */
  async readRemoteFiles(prefixes: string[], maxBytes = MAX_FILES_BYTES): Promise<Record<string, string>> {
    const files = await this.readFiles(prefixes.filter((p) => !isLocalOnly(p)), maxBytes);
    return Object.fromEntries(Object.entries(files).filter(([path]) => !isLocalOnly(path)));
  }

  /** Fail closed if the vault has no unambiguous taxpayer. Read only person metadata. */
  async soleTaxpayerHash(): Promise<string | null> {
    const root = join(this.dir, "files");
    const dirs = await readdir(root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const people = dirs.filter((d) => d.isDirectory() && /^[A-Z]{5}xxxx[A-Z]$/.test(d.name));
    if (people.length !== 1) return null;
    const person = await this.readJson<{ panSha256?: string }>(join(root, people[0]!.name, "person.json"));
    const hash = person?.panSha256;
    return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash) ? hash : null;
  }

  /** Applies the changes in a server reply. A path under a local-only prefix refuses the whole reply, like a path outside the vault. */
  async applyRemoteChanges(changes: Record<string, string | null>): Promise<void> {
    if (Object.keys(changes).some(touchesLocalOnly)) throw new BadVaultPath();
    await this.applyChanges(changes);
  }

  /** Test hook: runs after each rename of a multi-file change, so a test can simulate a crash part-way. */
  afterRename?: (index: number) => void | Promise<void>;

  private writeChain: Promise<unknown> = Promise.resolve();

  /**
   * Applies a tool's changes: text writes the file, null deletes it. A path that leaves the vault is refused. The set
   * of files is applied as a unit: every new file is written beside its target and flushed, then a journal naming all
   * the renames and deletes is saved (atomically), and only then are they done. If the process dies or a rename fails
   * half-way, the journal is still there and the next vault read or write finishes the whole set (`recover`), so a new
   * balance is never saved without its change-log entry.
   */
  applyChanges(changes: Record<string, string | null>): Promise<void> {
    const next = this.writeChain.then(() => this.applyNow(changes));
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async applyNow(changes: Record<string, string | null>): Promise<void> {
    const root = join(this.dir, "files");
    for (const path of Object.keys(changes)) cleanPath(path);
    await this.recover();
    const staged: { file: string; tmp: string }[] = [];
    try {
      for (const [path, text] of Object.entries(changes)) {
        if (text !== null) staged.push(await this.stageText(join(root, path), text));
      }
    } catch (e) {
      await Promise.all(staged.map((s) => rm(s.tmp, { force: true })));
      throw e;
    }
    const journal: Journal = {
      renames: staged.map((s) => ({ tmp: relative(this.dir, s.tmp), file: relative(this.dir, s.file) })),
      deletes: Object.entries(changes)
        .filter(([, text]) => text === null)
        .map(([path]) => `files/${path}`),
    };
    if (journal.renames.length + journal.deletes.length < 2) {
      // One file is already atomic: no journal needed.
      for (const r of journal.renames) await rename(join(this.dir, r.tmp), join(this.dir, r.file));
      for (const d of journal.deletes) await rm(join(this.dir, d), { force: true });
      return;
    }
    try {
      await this.writeText(join(this.dir, JOURNAL), JSON.stringify(journal));
    } catch (e) {
      await Promise.all(staged.map((s) => rm(s.tmp, { force: true })));
      throw e;
    }
    await this.complete(journal);
  }

  /** Finishes a change that was interrupted after its journal was saved. Nothing to do when there is no journal. */
  private async recover(): Promise<void> {
    const text = await readFile(join(this.dir, JOURNAL), "utf8").catch(() => null);
    if (text === null) return;
    let journal: Journal;
    try {
      journal = JSON.parse(text) as Journal;
      for (const p of [...journal.deletes, ...journal.renames.flatMap((r) => [r.tmp, r.file])]) cleanPath(p);
    } catch {
      // The journal is written by an atomic rename, so an unreadable one was not written by this code. Drop it:
      // nothing of its change was applied that the files do not already show.
      await rm(join(this.dir, JOURNAL), { force: true });
      return;
    }
    await this.complete(journal);
  }

  private async complete(journal: Journal): Promise<void> {
    let i = 0;
    for (const r of journal.renames) {
      // A missing temporary file means this rename was already done before the interruption.
      if (await stat(join(this.dir, r.tmp)).then(() => true, () => false)) await rename(join(this.dir, r.tmp), join(this.dir, r.file));
      await this.afterRename?.(i++);
    }
    for (const d of journal.deletes) await rm(join(this.dir, d), { force: true });
    await rm(join(this.dir, JOURNAL), { force: true });
  }

  async wipe(): Promise<void> {
    await this.exclusive(() => rm(this.dir, { recursive: true, force: true }));
  }

  private lockChain: Promise<unknown> = Promise.resolve();

  /**
   * The one process-wide write lock of this vault. Anything that reads vault files, computes, and writes them back
   * (a manual write, the cash flow, an eCAS commit) runs the whole span inside `exclusive`, so no other such span can
   * read the same files in between and then overwrite this one's result. Do not call `exclusive` from inside `fn`.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lockChain.then(fn, fn);
    this.lockChain = next.catch(() => undefined);
    return next;
  }

  /** Waits for a write in progress, then finishes any interrupted one: a read never sees half a change. */
  private async settled(): Promise<void> {
    await this.writeChain;
    await this.recover();
  }

  private async readJson<T = unknown>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch {
      return null;
    }
  }

  private async writeJson(path: string, data: unknown): Promise<void> {
    await this.writeText(path, JSON.stringify(data, null, 2) + "\n");
  }

  private async writeText(path: string, text: string): Promise<void> {
    const { file, tmp } = await this.stageText(path, text);
    await rename(tmp, file);
  }

  /** Writes the text to a private temporary file beside `path`; the caller renames it into place. */
  private async stageText(path: string, text: string): Promise<{ file: string; tmp: string }> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // pid plus a per-process counter: two writes of the same file in this process never share a temporary file.
    const tmp = `${path}.${process.pid}.${++tmpCounter}.tmp`;
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, 0o600);
    return { file: path, tmp };
  }
}
