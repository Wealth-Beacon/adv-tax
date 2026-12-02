import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface StoredToken {
  jwt: string;
  expiresAt: string; // ISO 8601, UTC
  customerStatus: string;
}

/**
 * The desktop token lives 24 hours and can't be refreshed, so it sits in a plain file with mode 0600 in the data
 * directory. It is never logged. An expired token reads as absent and is deleted.
 */
export class TokenStore {
  readonly path: string;
  private readonly now: () => Date;

  constructor(dataDir: string, now: () => Date = () => new Date()) {
    this.path = join(dataDir, "token.json");
    this.now = now;
  }

  async save(token: StoredToken): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(token), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.path);
  }

  /** The live token, or null when there is none, it is unreadable, or it has expired. */
  async load(): Promise<StoredToken | null> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch {
      return null;
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      await this.clear();
      return null;
    }
    const t = data as Partial<StoredToken> | null;
    const expires = typeof t?.expiresAt === "string" ? Date.parse(t.expiresAt) : NaN;
    if (typeof t?.jwt !== "string" || !t.jwt || Number.isNaN(expires) || expires <= this.now().getTime()) {
      await this.clear();
      return null;
    }
    return { jwt: t.jwt, expiresAt: t.expiresAt as string, customerStatus: t.customerStatus ?? "" };
  }

  async clear(): Promise<void> {
    await rm(this.path, { force: true });
  }
}
