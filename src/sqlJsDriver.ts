/**
 * Offline single-threaded SQLite WASM driver (`sql.js`) implementing `SqlClient`.
 * Used on Obsidian Mobile (iOS WKWebView & Android WebView) and unsupported
 * Desktop architectures (Intel Mac, Windows ARM64, musl/old-glibc Linux).
 *
 * Zero `SharedArrayBuffer`, zero IndexedDB, zero `obsidian` imports, zero Node `require()`.
 */

import type {
  BindParams,
  Database as SqlJsDatabase,
  SqlJsStatic,
  SqlValue,
} from "sql.js";
import initSqlJs from "sql.js/dist/sql-wasm-browser.js";
import type {
  BinaryFileStore,
  SqlBindValue,
  SqlClient,
  SqlParams,
  SqlQueryRunner,
  SqlRow,
  SqlRowValue,
  SqlRunResult,
} from "./sqlClient";

export interface SqlJsOpenOptions {
  readonly dbPath: string;
  readonly store?: BinaryFileStore;
  readonly wasmBinary?: ArrayBuffer | Uint8Array;
  readonly flushDebounceMs?: number;
}

declare const __SQLJS_WASM_BASE64__: string | undefined;

const DEFAULT_FLUSH_DEBOUNCE_MS = 200;

let cachedSqlJsPromise: Promise<SqlJsStatic> | undefined;

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; ++i) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function getDefaultWasmBinary(): Uint8Array | undefined {
  if (
    typeof __SQLJS_WASM_BASE64__ !== "undefined" &&
    __SQLJS_WASM_BASE64__.length > 0
  ) {
    return decodeBase64ToBytes(__SQLJS_WASM_BASE64__);
  }
  return undefined;
}

function toOwnedArrayBuffer(input: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (input instanceof ArrayBuffer) {
    return input;
  }
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  return copy.buffer;
}

async function loadSqlJsStatic(
  wasmBinaryOverride?: ArrayBuffer | Uint8Array
): Promise<SqlJsStatic> {
  if (wasmBinaryOverride !== undefined) {
    return await initSqlJs({
      wasmBinary: toOwnedArrayBuffer(wasmBinaryOverride),
    });
  }

  if (cachedSqlJsPromise === undefined) {
    const embedded = getDefaultWasmBinary();
    const initConfig =
      embedded !== undefined
        ? { wasmBinary: toOwnedArrayBuffer(embedded) }
        : {};
    cachedSqlJsPromise = initSqlJs(initConfig).catch((err) => {
      cachedSqlJsPromise = undefined;
      throw err;
    });
  }
  return await cachedSqlJsPromise;
}

function toSqlJsValue(val: SqlBindValue): SqlValue {
  if (val === null) {
    return null;
  }
  if (typeof val === "bigint") {
    return Number(val);
  }
  return val;
}

function toSqlJsBindParams(params?: SqlParams): BindParams | undefined {
  if (params === undefined) {
    return undefined;
  }
  if (Array.isArray(params)) {
    return params.length === 0 ? undefined : params.map(toSqlJsValue);
  }
  const named: Record<string, SqlValue> = {};
  for (const [k, v] of Object.entries(params)) {
    named[k] = toSqlJsValue(v);
  }
  return named;
}

function normalizeSqlJsRow<T extends SqlRow>(
  raw: Record<string, SqlValue>
): T {
  const out: Record<string, SqlRowValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v instanceof Uint8Array) {
      // Copy so subsequent statement resets cannot mutate the returned slice.
      out[k] = new Uint8Array(v);
    } else {
      out[k] = v;
    }
  }
  // SAFETY: sql.js returns column-name -> SqlValue dictionaries; callers specify expected row shape via T.
  return out as T;
}

function getParentDir(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) {
    return "";
  }
  return normalized.slice(0, idx);
}

export class SqlJsClient implements SqlClient {
  readonly dbPath: string;
  private readonly db: SqlJsDatabase;
  private readonly store: BinaryFileStore | undefined;
  private readonly flushDebounceMs: number;
  private closed = false;
  private dirty = false;
  private txDepth = 0;
  private opQueue: Promise<unknown> = Promise.resolve();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  private constructor(
    dbPath: string,
    db: SqlJsDatabase,
    store: BinaryFileStore | undefined,
    flushDebounceMs: number
  ) {
    this.dbPath = dbPath;
    this.db = db;
    this.store = store;
    this.flushDebounceMs = flushDebounceMs;
  }

  static async open(options: SqlJsOpenOptions): Promise<SqlJsClient> {
    const {
      dbPath,
      store,
      wasmBinary,
      flushDebounceMs = DEFAULT_FLUSH_DEBOUNCE_MS,
    } = options;

    if (dbPath.trim() === "") {
      throw new Error("SqlJsClient.open requires a non-empty dbPath");
    }

    const SQL = await loadSqlJsStatic(wasmBinary);
    let initialBytes: Uint8Array | undefined;

    if (dbPath !== ":memory:" && store !== undefined) {
      if (await store.exists(dbPath)) {
        const loaded = await store.read(dbPath);
        if (loaded.byteLength > 0) {
          initialBytes = loaded;
        }
      }
    }

    const db = new SQL.Database(initialBytes);
    return new SqlJsClient(dbPath, db, store, flushDebounceMs);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`SqlJsClient for "${this.dbPath}" is already closed`);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private scheduleDebouncedFlush(): void {
    if (
      this.dbPath === ":memory:" ||
      this.store === undefined ||
      this.txDepth > 0 ||
      this.closed
    ) {
      return;
    }
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch((err) => {
        console.error("Failed to flush SqlJsClient database:", err);
      });
    }, this.flushDebounceMs);
  }

  private async persistNow(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty || this.dbPath === ":memory:" || this.store === undefined) {
      return;
    }
    const parentDir = getParentDir(this.dbPath);
    if (parentDir !== "") {
      await this.store.mkdir(parentDir);
    }
    const exported = this.db.export();
    await this.store.write(this.dbPath, exported);
    this.dirty = false;
  }

  private execSync(sql: string): void {
    this.assertOpen();
    this.db.exec(sql);
    this.dirty = true;
  }

  private runSync(sql: string, params?: SqlParams): SqlRunResult {
    this.assertOpen();
    const bind = toSqlJsBindParams(params);
    if (bind !== undefined) {
      this.db.run(sql, bind);
    } else {
      this.db.run(sql);
    }
    this.dirty = true;
    const changes = this.db.getRowsModified();
    const rowidRes = this.db.exec("SELECT last_insert_rowid() AS id");
    const rawId = rowidRes[0]?.values?.[0]?.[0];
    const lastInsertRowid = typeof rawId === "number" ? rawId : 0;
    return { changes, lastInsertRowid };
  }

  private getSync<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): T | undefined {
    this.assertOpen();
    const stmt = this.db.prepare(sql);
    try {
      const bind = toSqlJsBindParams(params);
      if (bind !== undefined) {
        stmt.bind(bind);
      }
      if (!stmt.step()) {
        return undefined;
      }
      return normalizeSqlJsRow<T>(stmt.getAsObject());
    } finally {
      stmt.free();
    }
  }

  private allSync<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): T[] {
    this.assertOpen();
    const stmt = this.db.prepare(sql);
    try {
      const bind = toSqlJsBindParams(params);
      if (bind !== undefined) {
        stmt.bind(bind);
      }
      const rows: T[] = [];
      while (stmt.step()) {
        rows.push(normalizeSqlJsRow<T>(stmt.getAsObject()));
      }
      return rows;
    } finally {
      stmt.free();
    }
  }

  async exec(sql: string): Promise<void> {
    await this.enqueue(async () => {
      this.execSync(sql);
      this.scheduleDebouncedFlush();
    });
  }

  async run(sql: string, params?: SqlParams): Promise<SqlRunResult> {
    return await this.enqueue(async () => {
      const res = this.runSync(sql, params);
      this.scheduleDebouncedFlush();
      return res;
    });
  }

  async get<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T | undefined> {
    return await this.enqueue(async () => this.getSync<T>(sql, params));
  }

  async all<T extends SqlRow = SqlRow>(
    sql: string,
    params?: SqlParams
  ): Promise<T[]> {
    return await this.enqueue(async () => this.allSync<T>(sql, params));
  }

  async transaction<T>(fn: (tx: SqlQueryRunner) => Promise<T>): Promise<T> {
    return await this.enqueue(async () => {
      this.assertOpen();
      const txRunner: SqlQueryRunner = {
        exec: async (sql) => {
          this.execSync(sql);
        },
        run: async (sql, params) => this.runSync(sql, params),
        get: async <R extends SqlRow = SqlRow>(sql: string, params?: SqlParams) =>
          this.getSync<R>(sql, params),
        all: async <R extends SqlRow = SqlRow>(sql: string, params?: SqlParams) =>
          this.allSync<R>(sql, params),
      };

      this.txDepth += 1;
      const isOuter = this.txDepth === 1;
      if (isOuter) {
        this.db.run("BEGIN IMMEDIATE");
      }
      try {
        const result = await fn(txRunner);
        if (isOuter) {
          this.db.run("COMMIT");
          this.txDepth -= 1;
          await this.persistNow();
        } else {
          this.txDepth -= 1;
        }
        return result;
      } catch (err) {
        if (isOuter) {
          try {
            this.db.run("ROLLBACK");
          } catch {
            // Ignore rollback errors if statement already aborted transaction.
          }
        }
        this.txDepth -= 1;
        throw err;
      }
    });
  }

  async flush(): Promise<void> {
    await this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      await this.persistNow();
    });
  }

  async close(): Promise<void> {
    await this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      await this.persistNow();
      this.closed = true;
      this.db.close();
    });
  }

  async deleteDatabaseFiles(): Promise<void> {
    await this.enqueue(async () => {
      if (this.flushTimer !== undefined) {
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
      this.dirty = false;
      if (!this.closed) {
        this.closed = true;
        this.db.close();
      }
      if (this.dbPath !== ":memory:" && this.store !== undefined) {
        if (await this.store.exists(this.dbPath)) {
          await this.store.remove(this.dbPath);
        }
      }
    });
  }
}
