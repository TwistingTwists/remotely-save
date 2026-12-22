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

export interface TursoOpenOptions {
  dbPath: string;
  pluginDir?: string;
  busyTimeoutMs?: number;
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
  isElectronDesktop: boolean;
  require: RuntimeRequire;
  process: RuntimeProcessInfo;
  path: RuntimeNodePath;
  fs: RuntimeNodeFs;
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

function createDatabasePromise(
  env: RuntimeNodeEnv,
  dbPath: string,
  pluginDir?: string
): DatabasePromise {
  const platformArch = `${env.process.platform}-${env.process.arch}`;
  const addonFilename = `turso.${platformArch}.node`;

  if (env.isElectronDesktop) {
    if (!pluginDir) {
      throw new Error(
        `Turso native addon (${addonFilename}) requires pluginDir in Obsidian Desktop`
      );
    }
    const addonPath = env.path.join(pluginDir, addonFilename);
    if (!env.fs.existsSync(addonPath)) {
      throw new Error(
        `Turso native addon not found at "${addonPath}". Ensure ${addonFilename} is placed next to main.js.`
      );
    }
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

    const db = createDatabasePromise(env, dbPath, pluginDir);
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
