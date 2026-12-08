import { homedir } from "node:os";
import { join } from "node:path";
import manifest from "../manifest.json" with { type: "json" };

// iris, the Wealth Beacon API server. WB_BASE_URL points a development build at a local iris.
export const DEFAULT_BASE_URL = "https://prod.wealthbeacon.ai";
/** The release version. manifest.json is the only place it is written; `npm run bump` changes it. */
export const CLIENT_VERSION: string = manifest.version;
// build.mjs sets this to the git commit the bundle was built from ("<sha>-dirty" with uncommitted changes).
declare const WB_BUILD_COMMIT: string;
/** The commit this bundle was built from; "source" when it runs unbundled (tests, `node src/main.ts`). */
export const BUILD_COMMIT: string = typeof WB_BUILD_COMMIT === "string" ? WB_BUILD_COMMIT : "source";
/** Sent on every request as the WB-Client header; the server logs it. */
export const CLIENT_ID = `advance-tax-extension/${CLIENT_VERSION}+${BUILD_COMMIT}`;

export interface Config {
  baseUrl: string;
  dataDir: string;
  downloadsDir: string;
  /** A folder only for the tax agent. Users who don't want to give access to Downloads put files here. */
  inboxDir: string;
  /** Where rendered reports (summary, challan, working figures) are written for the user. */
  reportsDir: string;
  /** Whether Downloads is searched too. Off means the agent reads the inbox folder and nothing else. */
  useDownloads: boolean;
  signInIdleMs: number;
  /** WB_OTTO_POC=1 (or true) turns on the development tools (dev-tools.ts). A release has none. */
  ottoPoc?: boolean;
  /** Development builds only (WB_ECAS_CLOUD_PARSE). The only way to turn it on; a tool call can only turn it off for a session. */
  ecasCloudParse?: boolean;
  deviceName: string;
}

export class InvalidBaseUrl extends Error {}

/** HTTPS anywhere; plain HTTP only to this machine (a local iris in development). */
export function checkBaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvalidBaseUrl("The Wealth Beacon API URL is not a valid URL.");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "https:" || (parsed.protocol === "http:" && local)) {
    return url.replace(/\/+$/, "");
  }
  throw new InvalidBaseUrl("The Wealth Beacon API URL must use https (or http to 127.0.0.1 for development).");
}

/** WB_* settings by name. */
export type Settings = Record<string, string | undefined>;

/** The command-line arguments a release takes (`--name=value`) and the setting each one sets. */
const ARG_SETTINGS: Record<string, string> = {
  "--base-url": "WB_BASE_URL",
  "--data-dir": "WB_DATA_DIR",
  "--downloads-dir": "WB_DOWNLOADS_DIR",
  "--inbox-dir": "WB_INBOX_DIR",
  "--reports-dir": "WB_REPORTS_DIR",
  "--use-downloads": "WB_USE_DOWNLOADS",
  "--device-name": "WB_DEVICE_NAME",
};

/** Reads `--name=value` arguments. Anything else, and an empty or unexpanded (`${...}`) value, is refused, so a
 * mistyped test or install fails instead of quietly running against prod. */
export function settingsFromArgs(argv: readonly string[]): Settings {
  const settings: Settings = {};
  for (const arg of argv) {
    const eq = arg.indexOf("=");
    const name = eq > 0 ? ARG_SETTINGS[arg.slice(0, eq)] : undefined;
    if (!name) throw new Error(`Unknown argument ${arg}. The server takes ${Object.keys(ARG_SETTINGS).map((a) => `${a}=…`).join(", ")}.`);
    const value = arg.slice(eq + 1);
    if (!value || value.startsWith("${")) throw new Error(`${arg.slice(0, eq)} needs a value: got "${value}".`);
    settings[name] = value;
  }
  return settings;
}

/**
 * The release's config (main.ts): the defaults, changed only by command-line arguments (a test points it at a stub
 * server; the plugin's .mcp.json passes none). It never reads the environment, so the release bundle has no
 * `process.env` (the plugin directory reads an environment read as a credential that may be sent away);
 * build-release.mjs refuses a bundle that has one.
 */
export function configFromArgs(argv: readonly string[], home: string = homedir()): Config {
  return configFromSettings(settingsFromArgs(argv), home);
}

/** Development builds (dev-tools.ts): WB_* from the environment, with command-line arguments over them. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env, home: string = homedir(), argv: readonly string[] = []): Config {
  return configFromSettings({ ...env, ...settingsFromArgs(argv) }, home);
}

function configFromSettings(env: Settings, home: string): Config {
  // An mcpb passes an unset optional setting through as an empty string or an unexpanded placeholder.
  const set = (v: string | undefined) => (v && !v.startsWith("${") ? v : undefined);
  return {
    baseUrl: checkBaseUrl(set(env["WB_BASE_URL"]) ?? DEFAULT_BASE_URL),
    dataDir: set(env["WB_DATA_DIR"]) ?? join(home, ".wealthbeacon", "advance-tax"),
    downloadsDir: set(env["WB_DOWNLOADS_DIR"]) ?? join(home, "Downloads"),
    inboxDir: set(env["WB_INBOX_DIR"]) ?? join(home, "AdvanceTax"),
    reportsDir: set(env["WB_REPORTS_DIR"]) ?? join(set(env["WB_INBOX_DIR"]) ?? join(home, "AdvanceTax"), "Reports"),
    useDownloads: set(env["WB_USE_DOWNLOADS"]) !== "false",
    signInIdleMs: 10 * 60 * 1000,
    // "1" for a developer shell; "true" is how a boolean user_config setting of the installed bundle arrives.
    ottoPoc: ["1", "true"].includes(set(env["WB_OTTO_POC"]) ?? ""),
    ecasCloudParse: ["1", "true"].includes(set(env["WB_ECAS_CLOUD_PARSE"]) ?? ""),
    deviceName: set(env["WB_DEVICE_NAME"]) ?? `${process.platform === "darwin" ? "Mac" : "Computer"} (Claude Desktop)`,
  };
}
