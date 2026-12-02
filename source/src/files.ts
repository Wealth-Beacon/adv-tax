import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative } from "node:path";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** A shell-style pattern (`*` and `?`), matched case-sensitively like the recipes' file patterns. */
export function globToRegExp(pattern: string): RegExp {
  const source = [...pattern]
    .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`, "s");
}

/**
 * Like `globToRegExp`, but also accepts the name a browser gives a repeat download: `Report.xlsx` saved again
 * becomes `Report (1).xlsx`, `Report (2).xlsx` and so on.
 */
export function downloadNameToRegExp(pattern: string): RegExp {
  const dot = pattern.lastIndexOf(".");
  const split = dot > 0 ? [pattern.slice(0, dot), pattern.slice(dot)] : [pattern, ""];
  const [stem, ext] = split as [string, string];
  const escaped = (text: string): string => globToRegExp(text).source.slice(1, -1);
  return new RegExp(`^${escaped(stem)}(?: \\(\\d+\\))?${escaped(ext)}$`, "s");
}

export interface FoundFile {
  path: string;
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
}

/**
 * The newest regular file in `dirs` whose name passes `test`, written at or after `notBefore` (ms), with a sensible
 * size. Symlinks, partial downloads and unreadable folders are skipped, never reported.
 */
export async function newestMatching(dirs: string[], test: (name: string) => boolean, notBefore: number): Promise<FoundFile | null> {
  let best: FoundFile | null = null;
  for (const dir of dirs) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!test(name)) continue;
      const path = join(dir, name);
      const link = await lstat(path).catch(() => null);
      if (!link || link.isSymbolicLink() || !link.isFile()) continue;
      if (link.mtimeMs < notBefore || link.size <= 0 || link.size > MAX_FILE_BYTES) continue;
      if (best === null || link.mtimeMs > best.mtimeMs) best = { path, fileName: name, sizeBytes: link.size, mtimeMs: link.mtimeMs };
    }
  }
  return best;
}

export interface Clock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** Polls until a file turns up and has stopped growing, or the wait runs out. Call it right after the click. */
export async function awaitFile(
  pick: (notBefore: number) => Promise<FoundFile | null>,
  opts: { waitSeconds: number; maxAgeSeconds: number },
  clock: Clock = realClock,
): Promise<FoundFile | null> {
  const deadline = clock.now() + opts.waitSeconds * 1000;
  for (;;) {
    const candidate = await pick(clock.now() - opts.maxAgeSeconds * 1000);
    if (candidate) {
      await clock.sleep(500); // a download still being written grows between the two looks
      const again = await stat(candidate.path).catch(() => null);
      if (again && again.size === candidate.sizeBytes) return candidate;
    }
    if (clock.now() >= deadline) return null;
    await clock.sleep(1000);
  }
}

/** The real path of `path` if it is a file inside one of `roots` (after resolving links), else null. */
export async function insideRoots(path: string, roots: string[]): Promise<string | null> {
  const real = await realpath(path).catch(() => null);
  if (!real) return null;
  for (const dir of roots) {
    const root = await realpath(dir).catch(() => null);
    if (!root) continue;
    const rel = relative(root, real);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return real;
  }
  return null;
}

// --- password-protected downloads: hints only; the user supplies any password -----------------------------------------

const AIS_HINT =
  "AIS files are usually protected. Ask the user to unlock using the portal's instructions (often PAN lowercase " +
  "plus date of birth DDMMYYYY). Do not construct or try passwords without their yes.";
const TIS_HINT = "TIS files are usually protected like AIS. Ask the user how the portal says to unlock — do not guess passwords.";
const FORM26AS_HINT = "Form 26AS PDFs may be locked. Ask the user how to unlock per the portal or TRACES instructions.";
const HINTS: Record<string, string> = {
  ais: AIS_HINT,
  tis: TIS_HINT,
  form26as: FORM26AS_HINT,
  "annual-information-statement": AIS_HINT,
};
const LOCKED_NAME = /(?:^|[_\-.])(?:ais|tis)(?:[_\-.]|\.(?:pdf|json|csv|zip)$)|form26as/i;
const TIS_NAME = /(?:^|[_\-.])tis(?:[_\-.]|\.(?:pdf|json|csv|zip)$)/i;

/** Whether the path looks like a protected download, and a human-readable hint (no secrets). */
export function passwordNotes(path: string, document?: string | null): [boolean, string | null] {
  if (![".pdf", ".json", ".zip", ".csv"].includes(extname(path).toLowerCase())) return [false, null];
  const slug = (document ?? "").trim().toLowerCase();
  const known = HINTS[slug];
  if (known) return [true, known];
  const name = basename(path);
  if (LOCKED_NAME.test(name)) {
    if (TIS_NAME.test(name)) return [true, TIS_HINT];
    if (/form26as/i.test(name)) return [true, FORM26AS_HINT];
    return [true, AIS_HINT];
  }
  return [false, null];
}
