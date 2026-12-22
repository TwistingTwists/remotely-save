import {
  DatabasePromise,
  type NativeDatabase,
  type Transaction,
} from "@tursodatabase/database-common";

export type SqlBindValue = string | number | bigint | Uint8Array | null;
export type SqlRowValue = SqlBindValue | ArrayBuffer | undefined;
export type SqlRow = Record<string, SqlRowValue>;
export type SqlParams = readonly SqlBindValue[] | Record<string, SqlBindValue>;

export interface TursoRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface TursoQueryRunner {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: SqlParams): Promise<TursoRunResult>;
  get<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T | undefined>;
  all<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T[]>;
}

export interface TursoAddonBootstrapConfig {
  readonly releaseRepo?: string;
  readonly releaseTag?: string;
  readonly expectedSha256Map?: Readonly<Record<string, string>>;
  readonly downloader?: (
    url: string,
    onProgress?: (receivedBytes: number, totalBytes?: number) => void
  ) => Promise<Uint8Array>;
}

export interface TursoOpenOptions {
  dbPath: string;
  pluginDir?: string;
  busyTimeoutMs?: number;
  onAddonStatus?: (message: string) => void;
  bootstrap?: TursoAddonBootstrapConfig;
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
  dirname: (p: string) => string;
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

interface RuntimeNodeEnv {
  isElectronDesktop: boolean;
  require: RuntimeRequire;
  process: RuntimeProcessInfo;
  path: RuntimeNodePath;
  fs: RuntimeNodeFs;
}

interface NodeRuntimeGlobal {
  require?: RuntimeRequire;
  process?: Partial<RuntimeProcessInfo>;
  __TURSO_RELEASE_REPO__?: string;
  __TURSO_RELEASE_TAG__?: string;
  __TURSO_ADDON_SHA256_MAP__?: Record<string, string>;
}

interface NativeTursoAddon {
  Database?: new (path: string) => NativeDatabase;
}

interface HighLevelTursoPackage {
  Database?: new (path: string) => DatabasePromise;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const MAX_DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 60_000;

declare const __TURSO_RELEASE_REPO__: string | undefined;
declare const __TURSO_RELEASE_TAG__: string | undefined;
declare const __TURSO_ADDON_SHA256_MAP__: Record<string, string> | undefined;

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
  const g = globalThis as NodeRuntimeGlobal;
  const releaseRepo =
    g.__TURSO_RELEASE_REPO__ ??
    (typeof __TURSO_RELEASE_REPO__ !== "undefined"
      ? __TURSO_RELEASE_REPO__
      : "TwistingTwists/remotely-save");
  const releaseTag =
    g.__TURSO_RELEASE_TAG__ ??
    (typeof __TURSO_RELEASE_TAG__ !== "undefined"
      ? __TURSO_RELEASE_TAG__
      : "0.5.25-turso.1");
  const sha256Map =
    g.__TURSO_ADDON_SHA256_MAP__ ??
    (typeof __TURSO_ADDON_SHA256_MAP__ !== "undefined"
      ? __TURSO_ADDON_SHA256_MAP__
      : {});
  return { releaseRepo, releaseTag, sha256Map };
}

function downloadBinaryViaNodeHttps(
  env: RuntimeNodeEnv,
  url: string,
  onProgress?: (receivedBytes: number, totalBytes?: number) => void,
  redirectDepth = 0
): Promise<Uint8Array> {
  if (redirectDepth > MAX_DOWNLOAD_REDIRECTS) {
    return Promise.reject(
      new Error(`Too many redirects while downloading Turso addon from ${url}`)
    );
  }
  const httpsModName = url.startsWith("http://") ? "http" : "https";
  const httpClient = env.require<RuntimeNodeHttps>(httpsModName);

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
          downloadBinaryViaNodeHttps(
            env,
            nextUrl,
            onProgress,
            redirectDepth + 1
          ).then(resolve, reject);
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
          const bytes =
            chunk instanceof Uint8Array
              ? chunk
              : new Uint8Array(chunk as ArrayBuffer);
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

export async function ensureNativeAddonInPluginDir(
  pluginDir: string,
  options?: {
    readonly onStatus?: (message: string) => void;
    readonly bootstrap?: TursoAddonBootstrapConfig;
    readonly platform?: string;
    readonly arch?: string;
  }
): Promise<{ readonly addonPath: string; readonly downloaded: boolean }> {
  const env = getRuntimeNodeEnv();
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

function getRuntimeNodeEnv(): RuntimeNodeEnv {
  // SAFETY: Obsidian Desktop (Electron renderer) attaches Node's require/process to window.
  const win: NodeRuntimeGlobal | undefined =
    typeof window !== "undefined" ? (window as NodeRuntimeGlobal) : undefined;

  if (win?.require !== undefined) {
    const nodeRequire = win.require;
    const nodeProcess = readProcessInfo(
      win.process,
      "Turso driver requires window.process.platform and window.process.arch in Electron/Obsidian Desktop"
    );
    const pathModName = "path";
    const fsModName = "fs";
    return {
      isElectronDesktop: true,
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
      "Turso driver requires Electron Desktop (window.require) or a Node/Bun runtime with require()"
    );
  }

  const proc = readProcessInfo(
    g.process,
    "Turso driver could not determine runtime platform/architecture"
  );
  const pathModName = "path";
  const fsModName = "fs";
  return {
    isElectronDesktop: false,
    require: runtimeRequire,
    process: proc,
    path: runtimeRequire<RuntimeNodePath>(pathModName),
    fs: runtimeRequire<RuntimeNodeFs>(fsModName),
  };
}

function tryOpenNativeAddon(
  env: RuntimeNodeEnv,
  specifier: string,
  dbPath: string
): DatabasePromise | undefined {
  const addon = env.require<NativeTursoAddon | undefined>(specifier);
  if (addon?.Database === undefined) {
    return undefined;
  }
  return new DatabasePromise(new addon.Database(dbPath));
}

async function createDatabasePromise(
  env: RuntimeNodeEnv,
  dbPath: string,
  pluginDir?: string,
  onAddonStatus?: (message: string) => void,
  bootstrap?: TursoAddonBootstrapConfig
): Promise<DatabasePromise> {
  const platformArch = `${env.process.platform}-${env.process.arch}`;
  const addonFilename = resolveTursoAddonFilename(
    env.process.platform,
    env.process.arch
  );

  if (env.isElectronDesktop) {
    if (!pluginDir) {
      throw new Error(
        `Turso native addon (${addonFilename}) requires pluginDir in Obsidian Desktop`
      );
    }
    const { addonPath } = await ensureNativeAddonInPluginDir(pluginDir, {
      onStatus: onAddonStatus,
      bootstrap,
    });
    const opened = tryOpenNativeAddon(env, addonPath, dbPath);
    if (opened === undefined) {
      throw new Error(
        `Invalid Turso native addon at "${addonPath}": missing Database export`
      );
    }
    return opened;
  }

  if (pluginDir) {
    const candidatePath = env.path.join(pluginDir, addonFilename);
    if (env.fs.existsSync(candidatePath)) {
      const opened = tryOpenNativeAddon(env, candidatePath, dbPath);
      if (opened !== undefined) {
        return opened;
      }
    }
  }

  // Construct package specifiers dynamically so bundlers never statically trace native addons.
  const scope = "@tursodatabase";
  const pkgName = `${scope}/database`;
  const platformAddonSpec = `${pkgName}-${platformArch}/${addonFilename}`;
  try {
    const opened = tryOpenNativeAddon(env, platformAddonSpec, dbPath);
    if (opened !== undefined) {
      return opened;
    }
  } catch {
    // Fall through to @tursodatabase/database (handles -gnu / -msvc platform package names).
  }

  const pkg = env.require<HighLevelTursoPackage | undefined>(pkgName);
  if (pkg?.Database === undefined) {
    throw new Error(
      `Failed to load Turso native database driver via "${platformAddonSpec}" or "${pkgName}"`
    );
  }
  return new pkg.Database(dbPath);
}

function toBindArgs(params?: SqlParams): unknown[] {
  if (params === undefined) {
    return [];
  }
  if (Array.isArray(params)) {
    return params.length === 0 ? [] : [[...params]];
  }
  return [params];
}

function wrapRunner(target: DatabasePromise | Transaction): TursoQueryRunner {
  return {
    async exec(sql: string): Promise<void> {
      await target.exec(sql);
    },
    async run(sql: string, params?: SqlParams): Promise<TursoRunResult> {
      const bindArgs = toBindArgs(params);
      return await target.run(sql, ...bindArgs);
    },
    async get<T extends SqlRow = SqlRow>(
      sql: string,
      params?: SqlParams
    ): Promise<T | undefined> {
      const bindArgs = toBindArgs(params);
      const row = await target.get(sql, ...bindArgs);
      // SAFETY: @tursodatabase/database-common returns untyped row objects from SQLite queries; callers type the expected columns via T.
      return row as T | undefined;
    },
    async all<T extends SqlRow = SqlRow>(
      sql: string,
      params?: SqlParams
    ): Promise<T[]> {
      const bindArgs = toBindArgs(params);
      const rows = await target.all(sql, ...bindArgs);
      // SAFETY: @tursodatabase/database-common returns untyped row arrays from SQLite queries; callers type the expected columns via T.
      return rows as T[];
    },
  };
}

export function joinRuntimePath(...segments: string[]): string {
  try {
    const env = getRuntimeNodeEnv();
    return env.path.join(...segments);
  } catch {
    return segments
      .filter((s) => s.length > 0)
      .join("/")
      .replace(/\/+/g, "/");
  }
}

export class TursoClient implements TursoQueryRunner {
  readonly dbPath: string;
  private readonly db: DatabasePromise;
  private readonly env: RuntimeNodeEnv;
  private readonly runner: TursoQueryRunner;
  private closed = false;

  private constructor(
    dbPath: string,
    db: DatabasePromise,
    env: RuntimeNodeEnv
  ) {
    this.dbPath = dbPath;
    this.db = db;
    this.env = env;
    this.runner = wrapRunner(db);
  }

  static async open(options: TursoOpenOptions): Promise<TursoClient> {
    const {
      dbPath,
      pluginDir,
      busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
      onAddonStatus,
      bootstrap,
    } = options;

    if (dbPath.trim() === "") {
      throw new Error("TursoClient.open requires a non-empty dbPath");
    }

    const env = getRuntimeNodeEnv();
    const isMemory = dbPath === ":memory:";

    if (!isMemory) {
      const parentDir = env.path.dirname(dbPath);
      if (parentDir && parentDir !== ".") {
        env.fs.mkdirSync(parentDir, { recursive: true });
      }
    }

    const db = await createDatabasePromise(
      env,
      dbPath,
      pluginDir,
      onAddonStatus,
      bootstrap
    );
    await db.connect();

    try {
      if (!isMemory) {
        await db.exec("PRAGMA journal_mode = WAL;");
      }
      const timeout = Math.max(0, Math.trunc(busyTimeoutMs));
      await db.exec(`PRAGMA busy_timeout = ${timeout};`);
    } catch (err) {
      await db.close();
      throw err;
    }

    return new TursoClient(dbPath, db, env);
  }

  async exec(sql: string): Promise<void> {
    await this.runner.exec(sql);
  }

  async run(sql: string, params?: SqlParams): Promise<TursoRunResult> {
    return await this.runner.run(sql, params);
  }

  async get<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T | undefined> {
    return await this.runner.get<T>(sql, params);
  }

  async all<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T[]> {
    return await this.runner.all<T>(sql, params);
  }

  async transaction<T>(fn: (tx: TursoQueryRunner) => Promise<T>): Promise<T> {
    const wrapped = this.db.transactionAsync(async (nativeTx: Transaction) => {
      return await fn(wrapRunner(nativeTx));
    });
    return await wrapped();
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.db.close();
  }

  async deleteDatabaseFiles(): Promise<void> {
    await this.close();
    if (this.dbPath === ":memory:") {
      return;
    }
    const candidates = [
      this.dbPath,
      `${this.dbPath}-wal`,
      `${this.dbPath}-shm`,
    ];
    for (const filePath of candidates) {
      this.env.fs.rmSync(filePath, { force: true });
    }
  }
}
