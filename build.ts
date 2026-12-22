import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { BunPlugin } from "bun";

const prod = process.argv.includes("--production");
const rawManifest: unknown = JSON.parse(readFileSync("manifest.json", "utf8"));
if (
  typeof rawManifest !== "object" ||
  rawManifest === null ||
  !("version" in rawManifest) ||
  typeof rawManifest.version !== "string"
) {
  throw new Error("manifest.json is missing a string version field");
}
const manifest = { version: rawManifest.version };
const TURSO_RELEASE_REPO =
  process.env.TURSO_RELEASE_REPO || "TwistingTwists/remotely-save";
const TURSO_RELEASE_TAG = process.env.TURSO_RELEASE_TAG || manifest.version;

const PLATFORM_ADDON_SPECS: ReadonlyArray<{ pkg: string; file: string }> = [
  { pkg: "@tursodatabase/database-darwin-arm64", file: "turso.darwin-arm64.node" },
  { pkg: "@tursodatabase/database-linux-arm64-gnu", file: "turso.linux-arm64-gnu.node" },
  { pkg: "@tursodatabase/database-linux-x64-gnu", file: "turso.linux-x64-gnu.node" },
  { pkg: "@tursodatabase/database-win32-x64-msvc", file: "turso.win32-x64-msvc.node" },
];

const resolveLocalAddonPath = (spec: { pkg: string; file: string }): string | undefined => {
  const staged = path.join(".turso-addons", spec.file);
  if (existsSync(staged)) {
    return staged;
  }
  const installed = path.join("node_modules", spec.pkg, spec.file);
  if (existsSync(installed)) {
    return installed;
  }
  return undefined;
};

const computeAddonSha256Map = (): Record<string, string> => {
  const map: Record<string, string> = {};
  for (const spec of PLATFORM_ADDON_SPECS) {
    const p = resolveLocalAddonPath(spec);
    if (p) {
      map[spec.file] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  }
  return map;
};

const loadSqlJsWasmBase64 = (): string => {
  const wasmPath = path.join("node_modules", "sql.js", "dist", "sql-wasm-browser.wasm");
  if (!existsSync(wasmPath)) {
    throw new Error(`Missing sql.js browser WASM binary at ${wasmPath}`);
  }
  return readFileSync(wasmPath).toString("base64");
};

const envDefine = (name: string): string => JSON.stringify(process.env[name] ?? "");

const inlineWorkerPlugin: BunPlugin = {
  name: "inline-worker",
  setup(build) {
    build.onLoad({ filter: /\.worker\.ts$/ }, async (args) => {
      const workerResult = await Bun.build({
        entrypoints: [args.path],
        target: "browser",
        format: "iife",
        minify: prod,
        define: {
          global: "self",
          "process.env.NODE_DEBUG": "undefined",
          "process.env.DEBUG": "undefined",
        },
      });
      if (!workerResult.success) {
        const msgs = workerResult.logs.map((l) => l.message).join("\n");
        throw new Error(`Failed to bundle worker ${args.path}:\n${msgs}`);
      }
      const workerCode = await workerResult.outputs[0].text();
      const wrapped = `
const __workerSource = ${JSON.stringify(workerCode)};
export default class InlineWorker {
  constructor() {
    const blob = new Blob([__workerSource], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    return worker;
  }
}
`;
      return { contents: wrapped, loader: "js" };
    });
  },
};

const svgTextPlugin: BunPlugin = {
  name: "svg-text",
  setup(build) {
    build.onLoad({ filter: /\.svg$/ }, async (args) => {
      const text = await Bun.file(args.path).text();
      return {
        contents: `export default ${JSON.stringify(text)};`,
        loader: "js",
      };
    });
  },
};

/**
 * Resolves Node built-ins to mobile-safe browser polyfills so `main.js` loads
 * cleanly in Obsidian Mobile (iOS WKWebView & Android WebView) with zero
 * static Node `require()` calls.
 */
const mobileNodePolyfillPlugin: BunPlugin = {
  name: "mobile-node-polyfills",
  setup(build) {
    const nm = (rel: string) => path.resolve(process.cwd(), "node_modules", rel);
    const pkgMap: Record<string, string> = {
      path: nm("path-browserify/index.js"),
      "node:path": nm("path-browserify/index.js"),
      stream: nm("stream-browserify/index.js"),
      "node:stream": nm("stream-browserify/index.js"),
      crypto: nm("crypto-browserify/index.js"),
      "node:crypto": nm("crypto-browserify/index.js"),
      buffer: nm("buffer/index.js"),
      "node:buffer": nm("buffer/index.js"),
      util: nm("util/util.js"),
      "node:util": nm("util/util.js"),
      assert: nm("assert/build/assert.js"),
      "node:assert": nm("assert/build/assert.js"),
      process: nm("process/browser.js"),
      "node:process": nm("process/browser.js"),
    };

    build.onResolve(
      { filter: /^(node:)?(path|stream|crypto|buffer|util|assert|process)$/ },
      (args) => {
        const resolved = pkgMap[args.path];
        if (!resolved) {
          return undefined;
        }
        return { path: resolved };
      }
    );

    const urlPolyfill = nm("url/url.js");
    // `clean-stack` imports `fileURLToPath` from `node:url`, which the `url` browser polyfill omits.
    build.onResolve({ filter: /^(node:)?url$/ }, () => ({
      path: "virtual:browser-url",
      namespace: "mobile-shim",
    }));
    build.onLoad({ filter: /^virtual:browser-url$/, namespace: "mobile-shim" }, () => ({
      contents: `
        import * as urlPkg from ${JSON.stringify(urlPolyfill)};
        export * from ${JSON.stringify(urlPolyfill)};
        export const fileURLToPath = (u) => {
          if (typeof u === "string") return u.replace(/^file:\\/\\//, "");
          if (u && typeof u.pathname === "string") return u.pathname;
          return String(u ?? "");
        };
        export default Object.assign({}, urlPkg, { fileURLToPath });
      `,
      loader: "js",
    }));

    // Optional Node-only modules referenced behind runtime checks inside third-party SDKs (e.g. msal-node / azure).
    const emptyStubRe = /^(node:)?(fs|os|http|https|http2|net|tls|dns|zlib|child_process|vm|worker_threads)$/;
    build.onResolve({ filter: emptyStubRe }, (args) => ({
      path: `virtual:empty-${args.path.replace(/^node:/, "")}`,
      namespace: "mobile-empty",
    }));
    build.onLoad({ filter: /^virtual:empty-/, namespace: "mobile-empty" }, () => ({
      contents: "module.exports = {};",
      loader: "js",
    }));
  },
};

const banner = `/*
THIS IS A GENERATED/BUNDLED FILE BY BUN
Remotely Save (Turso + Mobile SQLite WASM) - Obsidian Plugin
*/
if (typeof globalThis.process === "undefined") {
  globalThis.process = {
    env: {},
    version: "",
    versions: {},
    browser: true,
    platform: "browser",
    arch: "wasm",
    cwd: function () { return "/"; },
    nextTick: function (fn) {
      var args = Array.prototype.slice.call(arguments, 1);
      queueMicrotask(function () { fn.apply(undefined, args); });
    },
  };
}
`;

function verifyZeroStaticNodeRequires(bundlePath: string): void {
  const code = readFileSync(bundlePath, "utf8");
  const reqRe = /(?<![.[\w$])require\((["'])([^"']+)\1\)/g;
  const disallowed = new Set<string>();
  const allowed = new Set<string>(["obsidian", "electron"]);

  let match: RegExpExecArray | null;
  while ((match = reqRe.exec(code)) !== null) {
    const mod = match[2];
    if (!allowed.has(mod)) {
      disallowed.add(mod);
    }
  }

  if (disallowed.size > 0) {
    throw new Error(
      `Mobile safety gate FAILED: main.js contains static require() calls unavailable in Obsidian Mobile WebView: ${Array.from(disallowed).sort().join(", ")}`
    );
  }
}

async function runBuild() {
  const addonSha256Map = computeAddonSha256Map();
  const sqlJsWasmBase64 = loadSqlJsWasmBase64();

  const result = await Bun.build({
    entrypoints: ["./src/main.ts"],
    outdir: ".",
    naming: "main.js",
    target: "browser",
    format: "cjs",
    minify: prod,
    sourcemap: prod ? "none" : "inline",
    banner,
    external: ["obsidian", "electron"],
    define: {
      "global.DEFAULT_DROPBOX_APP_KEY": envDefine("DROPBOX_APP_KEY"),
      "global.DEFAULT_ONEDRIVE_CLIENT_ID": envDefine("ONEDRIVE_CLIENT_ID"),
      "global.DEFAULT_ONEDRIVE_AUTHORITY": envDefine("ONEDRIVE_AUTHORITY"),
      "global.DEFAULT_REMOTELYSAVE_WEBSITE": envDefine("REMOTELYSAVE_WEBSITE"),
      "global.DEFAULT_REMOTELYSAVE_CLIENT_ID": envDefine("REMOTELYSAVE_CLIENT_ID"),
      "global.DEFAULT_GOOGLEDRIVE_CLIENT_ID": envDefine("GOOGLEDRIVE_CLIENT_ID"),
      "global.DEFAULT_GOOGLEDRIVE_CLIENT_SECRET": envDefine("GOOGLEDRIVE_CLIENT_SECRET"),
      "global.DEFAULT_BOX_CLIENT_ID": envDefine("BOX_CLIENT_ID"),
      "global.DEFAULT_BOX_CLIENT_SECRET": envDefine("BOX_CLIENT_SECRET"),
      "global.DEFAULT_PCLOUD_CLIENT_ID": envDefine("PCLOUD_CLIENT_ID"),
      "global.DEFAULT_PCLOUD_CLIENT_SECRET": envDefine("PCLOUD_CLIENT_SECRET"),
      "global.DEFAULT_YANDEXDISK_CLIENT_ID": envDefine("YANDEXDISK_CLIENT_ID"),
      "global.DEFAULT_YANDEXDISK_CLIENT_SECRET": envDefine("YANDEXDISK_CLIENT_SECRET"),
      "global.DEFAULT_KOOFR_CLIENT_ID": envDefine("KOOFR_CLIENT_ID"),
      "global.DEFAULT_KOOFR_CLIENT_SECRET": envDefine("KOOFR_CLIENT_SECRET"),
      global: "window",
      "process.env.NODE_DEBUG": "undefined",
      "process.env.DEBUG": "undefined",
      "globalThis.process.versions": "undefined",
      __TURSO_RELEASE_REPO__: JSON.stringify(TURSO_RELEASE_REPO),
      __TURSO_RELEASE_TAG__: JSON.stringify(TURSO_RELEASE_TAG),
      __TURSO_ADDON_SHA256_MAP__: JSON.stringify(addonSha256Map),
      __SQLJS_WASM_BASE64__: JSON.stringify(sqlJsWasmBase64),
    },
    plugins: [inlineWorkerPlugin, svgTextPlugin, mobileNodePolyfillPlugin],
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  verifyZeroStaticNodeRequires("main.js");
  console.log("Mobile safety gate PASSED: zero static Node require() calls in main.js");

  for (const spec of PLATFORM_ADDON_SPECS) {
    const srcAddon = resolveLocalAddonPath(spec);
    if (srcAddon) {
      copyFileSync(srcAddon, spec.file);
      console.log(
        `Built main.js and copied ${spec.file} (sha256=${addonSha256Map[spec.file]?.slice(0, 12)}…)`
      );
    }
  }
}

await runBuild();
