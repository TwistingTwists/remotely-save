/**
 * Isolated first-run provisioning step for the native Turso N-API binary.
 * Responsible ONLY for platform filename resolution, local presence checks,
 * HTTPS download (following GitHub Release redirects), SHA-256 verification,
 * and atomic installation into the plugin directory.
 *
 * Contains zero SQL, zero DatabasePromise, and zero domain knowledge.
 */

export interface TursoAddonBootstrapConfig {
  readonly releaseRepo?: string;
  readonly releaseTag?: string;
  readonly expectedSha256Map?: Readonly<Record<string, string>>;
  readonly downloader?: (
    url: string,
    onProgress?: (receivedBytes: number, totalBytes?: number) => void
  ) => Promise<Uint8Array>;
}

export interface EnsureAddonOptions {
  readonly onStatus?: (message: string) => void;
  readonly bootstrap?: TursoAddonBootstrapConfig;
  readonly platform?: string;
  readonly arch?: string;
}

export interface EnsureAddonResult {
  readonly addonPath: string;
  readonly downloaded: boolean;
}

interface RuntimeRequire {
  <T>(id: string): T;
}

interface RuntimeProcessInfo {
  readonly platform: string;
  readonly arch: string;
}

interface RuntimeNodePath {
  join: (...paths: string[]) => string;
}

interface RuntimeNodeFs {
  existsSync: (p: string) => boolean;
  mkdirSync: (p: string, opts?: { recursive?: boolean }) => void;
  rmSync: (p: string, opts?: { force?: boolean }) => void;
  writeFileSync: (p: string, data: Uint8Array) => void;
  renameSync: (oldPath: string, newPath: string) => void;
}

interface RuntimeNodeCrypto {
  createHash: (alg: string) => {
    update: (data: Uint8Array) => { digest: (enc: "hex") => string };
  };
}

interface RuntimeIncomingMessage {
  statusCode?: number;
  headers: Record<string, string | string[] | undefined>;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  resume: () => void;
}

interface RuntimeClientRequest {
  on: (event: string, listener: (err: Error) => void) => void;
  setTimeout: (ms: number, cb: () => void) => void;
  destroy: (err?: Error) => void;
}

interface RuntimeNodeHttps {
  get: (
    url: string,
    options: { headers?: Record<string, string> },
    cb: (res: RuntimeIncomingMessage) => void
  ) => RuntimeClientRequest;
}

interface BootstrapRuntimeEnv {
  readonly require: RuntimeRequire;
  readonly process: RuntimeProcessInfo;
  readonly path: RuntimeNodePath;
  readonly fs: RuntimeNodeFs;
}

interface NodeRuntimeGlobal {
  require?: RuntimeRequire;
  process?: Partial<RuntimeProcessInfo>;
}

const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 60_000;

declare const __TURSO_RELEASE_REPO__: string | undefined;
declare const __TURSO_RELEASE_TAG__: string | undefined;
declare const __TURSO_ADDON_SHA256_MAP__: Record<string, string> | undefined;

const SUPPORTED_NATIVE_PLATFORMS = new Set<string>([
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
]);

export function isSupportedNativeTursoPlatform(
  platform: string,
  arch: string
): boolean {
  return SUPPORTED_NATIVE_PLATFORMS.has(`${platform}-${arch}`);
}

export function canAttemptNativeTursoOnCurrentHost(): boolean {
  try {
    const env = getBootstrapRuntimeEnv();
    return isSupportedNativeTursoPlatform(
      env.process.platform,
      env.process.arch
    );
  } catch {
    return false;
  }
}

export function resolveTursoAddonFilename(
  platform: string,
  arch: string
): string {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "darwin-arm64":
      return "turso.darwin-arm64.node";
    case "linux-x64":
      return "turso.linux-x64-gnu.node";
    case "linux-arm64":
      return "turso.linux-arm64-gnu.node";
    case "win32-x64":
      return "turso.win32-x64-msvc.node";
    default:
      return `turso.${key}.node`;
  }
}

function getBuildBootstrapDefaults(): {
  releaseRepo: string;
  releaseTag: string;
  sha256Map: Record<string, string>;
} {
  const releaseRepo =
    typeof __TURSO_RELEASE_REPO__ !== "undefined"
      ? __TURSO_RELEASE_REPO__
      : "TwistingTwists/remotely-save";
  const releaseTag =
    typeof __TURSO_RELEASE_TAG__ !== "undefined"
      ? __TURSO_RELEASE_TAG__
      : "0.6.1";
  const sha256Map =
    typeof __TURSO_ADDON_SHA256_MAP__ !== "undefined"
      ? __TURSO_ADDON_SHA256_MAP__
      : {};
  return { releaseRepo, releaseTag, sha256Map };
}

function readProcessInfo(
  candidate: Partial<RuntimeProcessInfo> | undefined,
  errorMsg: string
): RuntimeProcessInfo {
  if (!candidate?.platform || !candidate?.arch) {
    throw new Error(errorMsg);
  }
  return {
    platform: candidate.platform,
    arch: candidate.arch,
  };
}

function getBootstrapRuntimeEnv(): BootstrapRuntimeEnv {
  // SAFETY: Obsidian Desktop (Electron renderer) attaches Node's require/process to window.
  const win: NodeRuntimeGlobal | undefined =
    typeof window !== "undefined" ? (window as NodeRuntimeGlobal) : undefined;

  if (win?.require !== undefined) {
    const nodeRequire = win.require;
    const nodeProcess = readProcessInfo(
      win.process,
      "Turso bootstrap requires window.process.platform and window.process.arch in Electron/Obsidian Desktop"
    );
    const pathModName = "path";
    const fsModName = "fs";
    return {
      require: nodeRequire,
      process: nodeProcess,
      path: nodeRequire<RuntimeNodePath>(pathModName),
      fs: nodeRequire<RuntimeNodeFs>(fsModName),
    };
  }

  // SAFETY: Node/Bun runtimes expose process (and optionally require) on globalThis.
  const g = globalThis as NodeRuntimeGlobal;
  const runtimeRequire: RuntimeRequire | undefined =
    g.require !== undefined
      ? g.require
      : typeof require === "function"
        ? <T>(id: string): T => require(id)
        : undefined;

  if (runtimeRequire === undefined) {
    throw new Error(
      "Turso bootstrap requires Electron Desktop (window.require) or a Node/Bun runtime with require()"
    );
  }

  const proc = readProcessInfo(
    g.process,
    "Turso bootstrap could not determine runtime platform/architecture"
  );
  const pathModName = "path";
  const fsModName = "fs";
  return {
    require: runtimeRequire,
    process: proc,
    path: runtimeRequire<RuntimeNodePath>(pathModName),
    fs: runtimeRequire<RuntimeNodeFs>(fsModName),
  };
}

function downloadBinaryViaNodeHttps(
  env: BootstrapRuntimeEnv,
  url: string,
  onProgress?: (receivedBytes: number, totalBytes?: number) => void,
  redirectDepth = 0
): Promise<Uint8Array> {
  if (redirectDepth > MAX_DOWNLOAD_REDIRECTS) {
    return Promise.reject(
      new Error(`Too many redirects while downloading Turso addon from ${url}`)
    );
  }
  const modName = url.startsWith("http://") ? "http" : "https";
  const httpClient = env.require<RuntimeNodeHttps>(modName);

  return new Promise<Uint8Array>((resolve, reject) => {
    const req = httpClient.get(
      url,
      {
        headers: {
          "User-Agent": "remotely-save-turso-obsidian",
          Accept: "application/octet-stream",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const locationHeader = res.headers.location;
        const location = Array.isArray(locationHeader)
          ? locationHeader[0]
          : locationHeader;

        if (
          (status === 301 ||
            status === 302 ||
            status === 303 ||
            status === 307 ||
            status === 308) &&
          location
        ) {
          res.resume();
          const nextUrl = new URL(location, url).href;
          void downloadBinaryViaNodeHttps(
            env,
            nextUrl,
            onProgress,
            redirectDepth + 1
          )
            .then(resolve)
            .catch(reject);
          return;
        }

        if (status !== 200) {
          res.resume();
          reject(
            new Error(
              `Failed to download Turso addon (${url}): HTTP ${status}`
            )
          );
          return;
        }

        const lenHeader = res.headers["content-length"];
        const lenStr = Array.isArray(lenHeader) ? lenHeader[0] : lenHeader;
        const totalBytes = lenStr ? Number.parseInt(lenStr, 10) : undefined;
        const chunks: Uint8Array[] = [];
        let received = 0;

        res.on("data", (chunk: unknown) => {
          let bytes: Uint8Array;
          if (chunk instanceof Uint8Array) {
            bytes = chunk;
          } else if (chunk instanceof ArrayBuffer) {
            bytes = new Uint8Array(chunk);
          } else if (typeof chunk === "string") {
            bytes = new TextEncoder().encode(chunk);
          } else {
            return;
          }
          chunks.push(bytes);
          received += bytes.byteLength;
          onProgress?.(
            received,
            totalBytes !== undefined && Number.isFinite(totalBytes)
              ? totalBytes
              : undefined
          );
        });

        res.on("end", () => {
          const out = new Uint8Array(received);
          let offset = 0;
          for (const part of chunks) {
            out.set(part, offset);
            offset += part.byteLength;
          }
          resolve(out);
        });

        res.on("error", (err: unknown) => {
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      }
    );

    req.setTimeout(DOWNLOAD_TIMEOUT_MS, () => {
      req.destroy(
        new Error(
          `Timed out after ${DOWNLOAD_TIMEOUT_MS / 1000}s downloading Turso addon`
        )
      );
    });
    req.on("error", reject);
  });
}

/**
 * Ensures the native Turso binary for the current desktop platform exists in
 * `pluginDir`. If already present on disk, returns immediately with zero
 * network calls; otherwise downloads it from the matching GitHub Release,
 * verifies SHA-256 against the build-time digest, and installs atomically.
 */
export async function ensureNativeAddonInPluginDir(
  pluginDir: string,
  options?: EnsureAddonOptions
): Promise<EnsureAddonResult> {
  const env = getBootstrapRuntimeEnv();
  const platform = options?.platform ?? env.process.platform;
  const arch = options?.arch ?? env.process.arch;
  const addonFilename = resolveTursoAddonFilename(platform, arch);
  const addonPath = env.path.join(pluginDir, addonFilename);

  if (env.fs.existsSync(addonPath)) {
    return { addonPath, downloaded: false };
  }

  const defaults = getBuildBootstrapDefaults();
  const releaseRepo = options?.bootstrap?.releaseRepo ?? defaults.releaseRepo;
  const releaseTag = options?.bootstrap?.releaseTag ?? defaults.releaseTag;
  const expectedSha256 =
    options?.bootstrap?.expectedSha256Map?.[addonFilename] ??
    defaults.sha256Map[addonFilename];

  const downloadUrl = `https://github.com/${releaseRepo}/releases/download/${encodeURIComponent(
    releaseTag
  )}/${encodeURIComponent(addonFilename)}`;

  options?.onStatus?.(
    `First-run setup: downloading Turso engine (${addonFilename})…`
  );

  let lastReportedPct = -1;
  const onProgress = (received: number, total?: number) => {
    if (!options?.onStatus) {
      return;
    }
    if (total !== undefined && total > 0) {
      const pct = Math.min(100, Math.floor((received * 100) / total));
      if (pct >= lastReportedPct + 5 || pct === 100) {
        lastReportedPct = pct;
        const recMb = (received / (1024 * 1024)).toFixed(1);
        const totMb = (total / (1024 * 1024)).toFixed(1);
        options.onStatus(
          `First-run setup: downloading Turso engine ${pct}% (${recMb} / ${totMb} MB)…`
        );
      }
    }
  };

  const bytes = options?.bootstrap?.downloader
    ? await options.bootstrap.downloader(downloadUrl, onProgress)
    : await downloadBinaryViaNodeHttps(env, downloadUrl, onProgress);

  if (bytes.byteLength === 0) {
    throw new Error(
      `Downloaded empty Turso addon from ${downloadUrl}; aborting setup.`
    );
  }

  if (expectedSha256 !== undefined && expectedSha256 !== "") {
    options?.onStatus?.("First-run setup: verifying Turso engine SHA-256…");
    const cryptoModName = "crypto";
    const nodeCrypto = env.require<RuntimeNodeCrypto>(cryptoModName);
    const actualSha256 = nodeCrypto
      .createHash("sha256")
      .update(bytes)
      .digest("hex");
    if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(
        `Turso addon SHA-256 mismatch for ${addonFilename}: expected ${expectedSha256}, got ${actualSha256}`
      );
    }
  }

  env.fs.mkdirSync(pluginDir, { recursive: true });
  const tmpPath = `${addonPath}.tmp.${Date.now()}`;
  try {
    env.fs.writeFileSync(tmpPath, bytes);
    env.fs.renameSync(tmpPath, addonPath);
  } catch (err) {
    env.fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  options?.onStatus?.("First-run setup complete: Turso SQLite engine ready.");
  return { addonPath, downloaded: true };
}
