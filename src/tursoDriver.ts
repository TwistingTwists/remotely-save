import {
  DatabasePromise,
  type NativeDatabase,
  type Transaction,
} from "@tursodatabase/database-common";
import type {
  SqlClient,
  SqlParams,
  SqlQueryRunner,
  SqlRow,
  SqlRunResult,
} from "./sqlClient";

export type {
  SqlBindValue,
  SqlClient,
  SqlParams,
  SqlQueryRunner,
  SqlRow,
  SqlRowValue,
  SqlRunResult,
} from "./sqlClient";

export interface TursoOpenOptions {
  readonly dbPath: string;
  readonly pluginDir?: string;
  readonly addonPath?: string;
  readonly busyTimeoutMs?: number;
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
}

interface RuntimeNodeEnv {
  readonly isElectronDesktop: boolean;
  readonly require: RuntimeRequire;
  readonly process: RuntimeProcessInfo;
  readonly path: RuntimeNodePath;
  readonly fs: RuntimeNodeFs;
}

interface NodeRuntimeGlobal {
  require?: RuntimeRequire;
  process?: Partial<RuntimeProcessInfo>;
}

interface NativeTursoAddon {
  Database?: new (path: string) => NativeDatabase;
}

interface HighLevelTursoPackage {
  Database?: new (path: string) => DatabasePromise;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

function resolveCandidateAddonFilenames(
  platform: string,
  arch: string
): readonly string[] {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "darwin-arm64":
      return ["turso.darwin-arm64.node"];
    case "linux-x64":
      return ["turso.linux-x64-gnu.node", "turso.linux-x64.node"];
    case "linux-arm64":
      return ["turso.linux-arm64-gnu.node", "turso.linux-arm64.node"];
    case "win32-x64":
      return ["turso.win32-x64-msvc.node", "turso.win32-x64.node"];
    default:
      return [`turso.${key}.node`];
  }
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

function findExistingAddonInDir(
  env: RuntimeNodeEnv,
  dir: string
): string | undefined {
  const candidates = resolveCandidateAddonFilenames(
    env.process.platform,
    env.process.arch
  );
  for (const filename of candidates) {
    const full = env.path.join(dir, filename);
    if (env.fs.existsSync(full)) {
      return full;
    }
  }
  return undefined;
}

function createDatabasePromise(
  env: RuntimeNodeEnv,
  dbPath: string,
  pluginDir?: string,
  explicitAddonPath?: string
): DatabasePromise {
  if (explicitAddonPath) {
    if (!env.fs.existsSync(explicitAddonPath)) {
      throw new Error(
        `Turso native addon not found at "${explicitAddonPath}". Run Turso bootstrap setup first.`
      );
    }
    const opened = tryOpenNativeAddon(env, explicitAddonPath, dbPath);
    if (opened === undefined) {
      throw new Error(
        `Invalid Turso native addon at "${explicitAddonPath}": missing Database export`
      );
    }
    return opened;
  }

  if (env.isElectronDesktop) {
    if (!pluginDir) {
      throw new Error("Turso native addon requires pluginDir or addonPath in Obsidian Desktop");
    }
    const found = findExistingAddonInDir(env, pluginDir);
    if (!found) {
      const expected = resolveCandidateAddonFilenames(
        env.process.platform,
        env.process.arch
      )[0];
      throw new Error(
        `Turso native addon (${expected}) not found in "${pluginDir}". Run Turso bootstrap setup first.`
      );
    }
    const opened = tryOpenNativeAddon(env, found, dbPath);
    if (opened === undefined) {
      throw new Error(
        `Invalid Turso native addon at "${found}": missing Database export`
      );
    }
    return opened;
  }

  if (pluginDir) {
    const found = findExistingAddonInDir(env, pluginDir);
    if (found) {
      const opened = tryOpenNativeAddon(env, found, dbPath);
      if (opened !== undefined) {
        return opened;
      }
    }
  }

  // Construct package specifiers dynamically so bundlers never statically trace native addons.
  const scope = "@tursodatabase";
  const pkgName = `${scope}/database`;
  const platformArch = `${env.process.platform}-${env.process.arch}`;
  for (const filename of resolveCandidateAddonFilenames(
    env.process.platform,
    env.process.arch
  )) {
    const suffix = filename.replace(/^turso\./, "").replace(/\.node$/, "");
    const platformAddonSpec = `${pkgName}-${suffix}/${filename}`;
    try {
      const opened = tryOpenNativeAddon(env, platformAddonSpec, dbPath);
      if (opened !== undefined) {
        return opened;
      }
    } catch {
      // Try next candidate or high-level package below.
    }
  }

  const pkg = env.require<HighLevelTursoPackage | undefined>(pkgName);
  if (pkg?.Database === undefined) {
    throw new Error(
      `Failed to load Turso native database driver for "${platformArch}" via "${pkgName}"`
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

function wrapRunner(target: DatabasePromise | Transaction): SqlQueryRunner {
  return {
    async exec(sql: string): Promise<void> {
      await target.exec(sql);
    },
    async run(sql: string, params?: SqlParams): Promise<SqlRunResult> {
      const bindArgs = toBindArgs(params);
      return await target.run(sql, ...bindArgs);
    },
    async get<T extends SqlRow = SqlRow>(
      sql: string,
      params?: SqlParams
    ): Promise<T | undefined> {
      const bindArgs = toBindArgs(params);
      const row = await target.get(sql, ...bindArgs);
      // SAFETY: @tursodatabase/database-common returns untyped row objects from SQLite queries; callers type expected columns via T.
      return row as T | undefined;
    },
    async all<T extends SqlRow = SqlRow>(
      sql: string,
      params?: SqlParams
    ): Promise<T[]> {
      const bindArgs = toBindArgs(params);
      const rows = await target.all(sql, ...bindArgs);
      // SAFETY: @tursodatabase/database-common returns untyped row arrays from SQLite queries; callers type expected columns via T.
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

export class TursoClient implements SqlClient {
  readonly dbPath: string;
  private readonly db: DatabasePromise;
  private readonly env: RuntimeNodeEnv;
  private readonly runner: SqlQueryRunner;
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
      addonPath,
      busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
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

    const db = createDatabasePromise(env, dbPath, pluginDir, addonPath);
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

  async run(sql: string, params?: SqlParams): Promise<SqlRunResult> {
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

  async transaction<T>(fn: (tx: SqlQueryRunner) => Promise<T>): Promise<T> {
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
