// Builds the Advance Tax plugin's server, server/index.js, and server/THIRD_PARTY_NOTICES.md, from src/.
// The same file builds the release in Wealth Beacon's repository (build.mjs --tax-only) and in the public plugin
// repository (`npm run build`), so the public source rebuilds the published bundle byte for byte.
// Run on its own, the commit sent in the WB-Client header comes from WB_BUILD_COMMIT, else build-commit.txt.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

// The Claude plugin directory reads a file of code only up to 1 MiB and refuses a plugin that runs one it could not
// read, so the release bundle must stay under it.
export const MAX_BUNDLE_BYTES = 1024 * 1024;

// A release has no development tools: src/dev-tools.release.ts stands in for src/dev-tools.ts, so the development
// modules dev-tools.ts imports are not read at all.
const releaseTools = {
  name: "release-tools",
  setup(b) {
    b.onResolve({ filter: /^\.\/dev-tools\.ts$/ }, (args) => ({ path: resolve(args.resolveDir, "dev-tools.release.ts") }));
  },
};

// zod's error messages in English only. zod bundles every language it has (about 40, a third of the bundle) through
// its `locales` export; English is its default and nothing here picks another. Only the list of languages is cut:
// zod's code is not changed.
const zodEnglishOnly = {
  name: "zod-english-only",
  setup(b) {
    b.onLoad({ filter: /[\\/]node_modules[\\/]zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, (args) => ({
      contents: 'export { default as en } from "./en.js";\n',
      resolveDir: dirname(args.path),
      loader: "js",
    }));
  },
};

// Our own JSON, embedded compactly: esbuild would otherwise print it as indented JavaScript (the tool manifest
// alone grows from 59 to 86 KB). manifest.json keeps only `version`, the one field the server reads (config.ts).
const compactJson = {
  name: "compact-json",
  setup(b) {
    const manifest = resolve("manifest.json");
    b.onLoad({ filter: /\.json$/ }, (args) => {
      if (args.path.includes(`${sep}node_modules${sep}`)) return undefined;
      const { _comment, ...data } = JSON.parse(readFileSync(args.path, "utf8"));
      const value = args.path === manifest ? { version: data.version } : data;
      return { contents: `export default JSON.parse(${JSON.stringify(JSON.stringify(value))});\n`, loader: "js" };
    });
  },
};

/**
 * Builds the release bundle. Returns esbuild's metafile, keyed by paths relative to the working directory.
 * write: false only lists the inputs (scripts/export-public.mjs) and writes nothing.
 */
export async function buildRelease(commit, { write = true } = {}) {
  const result = await build({
    write,
    entryPoints: ["src/main.ts"],
    define: { WB_BUILD_COMMIT: JSON.stringify(commit) },
    plugins: [releaseTools, zodEnglishOnly, compactJson],
    metafile: true,
    outfile: "server/index.js",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    legalComments: "none",
    logLevel: write ? "info" : "silent",
  });
  const { bytes, inputs } = result.metafile.outputs["server/index.js"];
  if (bytes >= MAX_BUNDLE_BYTES) {
    throw new Error(`server/index.js is ${bytes} bytes, over the plugin directory's 1 MiB (${MAX_BUNDLE_BYTES}) read limit`);
  }
  // The plugin directory refuses a plugin whose code reads the environment and talks to a server
  // (MCP_FORWARDS_CREDENTIAL_ENV): it takes any environment read for a credential that may be sent away. A release
  // takes its settings from command-line arguments only (configFromArgs, src/config.ts).
  const text = write ? readFileSync("server/index.js", "utf8") : result.outputFiles[0].text;
  if (/process\s*\.\s*env\b/.test(text)) {
    throw new Error("server/index.js reads process.env: a release must not read the environment (see configFromArgs in src/config.ts)");
  }
  if (write) writeThirdPartyNotices(inputs);
  return result.metafile;
}

// The bundle drops the packages' license comments (legalComments: "none"), so their license texts ship in
// server/THIRD_PARTY_NOTICES.md instead: one section per npm package that has code in the bundle.
export function writeThirdPartyNotices(inputs) {
  const dirs = new Set();
  for (const [path, info] of Object.entries(inputs)) {
    const m = info.bytesInOutput > 0 && path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (m) dirs.add(m[1]);
  }
  const sections = [...dirs].sort().map((dir) => {
    const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
    const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
    if (!file) throw new Error(`No license file in ${dir}: add its license text to the notices by hand`);
    const license = typeof pkg.license === "string" ? pkg.license : pkg.license?.type ?? pkg.license?.name;
    return `## ${pkg.name} ${pkg.version}\n\nLicense: ${license ?? "See license text below"}\n\n\`\`\`\n${readFileSync(`${dir}/${file}`, "utf8").trim()}\n\`\`\`\n`;
  });
  writeFileSync(
    "server/THIRD_PARTY_NOTICES.md",
    `# Third-party notices\n\n\`server/index.js\` includes the following open-source packages, each under its own license.\n\n${sections.join("\n")}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const commit =
    process.env.WB_BUILD_COMMIT || (existsSync("build-commit.txt") ? readFileSync("build-commit.txt", "utf8").trim() : "source");
  await buildRelease(commit);
}
