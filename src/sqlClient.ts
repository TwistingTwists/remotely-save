/**
 * Narrow, engine-agnostic SQL client contract (Layer 0).
 * Implemented by Desktop native Turso (`src/tursoDriver.ts`) and Mobile/fallback
 * offline SQLite WASM (`src/sqlJsDriver.ts`).
 */

export type SqlBindValue = string | number | bigint | Uint8Array | null;
export type SqlRowValue = SqlBindValue | ArrayBuffer | undefined;
export type SqlRow = Record<string, SqlRowValue>;
export type SqlParams = readonly SqlBindValue[] | Record<string, SqlBindValue>;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number;
}

export interface SqlQueryRunner {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: SqlParams): Promise<SqlRunResult>;
  get<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T | undefined>;
  all<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T[]>;
}

export interface SqlClient extends SqlQueryRunner {
  readonly dbPath: string;
  transaction<T>(fn: (tx: SqlQueryRunner) => Promise<T>): Promise<T>;
  flush?(): Promise<void>;
  close(): Promise<void>;
  deleteDatabaseFiles(): Promise<void>;
}

/**
 * Minimal binary persistence contract for file-backed WASM SQLite (`SqlJsClient`).
 * Keeps `src/sqlJsDriver.ts` completely decoupled from Obsidian's `Vault`/`DataAdapter`.
 */
export interface BinaryFileStore {
  exists(filePath: string): Promise<boolean>;
  read(filePath: string): Promise<Uint8Array>;
  write(filePath: string, data: Uint8Array): Promise<void>;
  remove(filePath: string): Promise<void>;
  mkdir(dirPath: string): Promise<void>;
}
