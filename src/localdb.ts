import { nanoid } from "nanoid";

import {
  type EncryptedEntity,
  type Entity,
  type SUPPORTED_SERVICES_TYPE,
  type SyncPlanType,
  assertValidEntitySize,
  isValidByteSize,
} from "./baseTypes";
import type { SqlClient, SqlRow } from "./sqlClient";
import { TursoClient, joinRuntimePath } from "./tursoDriver";

export const SCHEMA_VERSION = "1";
export const DEFAULT_DB_FILENAME = "remotely-save.db";

const SYNC_PLAN_RETENTION_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const SYNC_PLAN_MAX_RECORDS = 20;
const PROFILER_MAX_RECORDS_PER_VAULT = 5;

export interface PrepareDBsOptions {
  dbPath?: string;
  pluginDir?: string;
  addonPath?: string;
  client?: SqlClient;
}

/**
 * Opaque database handle for callers outside the Turso storage layer.
 * Keeps the underlying TursoClient private so higher layers cannot run raw SQL
 * or bypass connection lifecycle management.
 */
export interface InternalDBs {
  readonly dbPath: string;
}

export interface VaultProfileBlobStore {
  put(
    vaultRandomID: string,
    profileID: string,
    key: string,
    bytes: Uint8Array
  ): Promise<void>;
  get(
    vaultRandomID: string,
    profileID: string,
    key: string
  ): Promise<Uint8Array | ArrayBuffer | null>;
  delete(vaultRandomID: string, profileID: string, key: string): Promise<void>;
  clearVault(vaultRandomID: string): Promise<void>;
}

interface MetaKvRow extends SqlRow {
  v: string;
}

interface PrevSyncRecordRow extends SqlRow {
  key: string;
  key_raw: string;
  key_enc: string;
  size: number | null;
  size_raw: number;
  size_enc: number;
  mtime_cli: number | null;
  mtime_svr: number | null;
  ctime_cli: number | null;
  prev_sync_time: number | null;
  hash: string | null;
  etag: string | null;
  synthesized_folder: number;
  synthesized_file: number;
}

interface SyncPlanRow extends SqlRow {
  sync_plan: string;
}

interface ProfilerResultRow extends SqlRow {
  content: string;
}

interface FileContentRow extends SqlRow {
  content: Uint8Array | ArrayBuffer | null;
}

const activeDBs = new Set<InternalDBs>();
const dbClients = new WeakMap<InternalDBs, SqlClient>();

function requireClient(db: InternalDBs): SqlClient {
  const client = dbClients.get(db);
  if (client === undefined) {
    throw new Error(`Invalid or closed InternalDBs handle for "${db.dbPath}"`);
  }
  return client;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta_kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prev_sync_records (
  vault_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  key TEXT NOT NULL CHECK(length(key) > 0),
  key_raw TEXT NOT NULL CHECK(length(key_raw) > 0),
  key_enc TEXT NOT NULL CHECK(length(key_enc) > 0),
  size INTEGER CHECK(size IS NULL OR size >= 0),
  size_raw INTEGER NOT NULL CHECK(size_raw >= 0),
  size_enc INTEGER NOT NULL CHECK(size_enc >= 0),
  mtime_cli INTEGER,
  mtime_svr INTEGER,
  ctime_cli INTEGER,
  prev_sync_time INTEGER,
  hash TEXT,
  etag TEXT,
  synthesized_folder INTEGER NOT NULL DEFAULT 0,
  synthesized_file INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (vault_id, profile_id, key)
);

CREATE TABLE IF NOT EXISTS sync_plans_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  remote_type TEXT NOT NULL,
  sync_plan TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_plans_history_vault_ts
  ON sync_plans_history (vault_id, ts);

CREATE TABLE IF NOT EXISTS profiler_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  remote_type TEXT NOT NULL,
  content TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_profiler_results_vault_ts
  ON profiler_results (vault_id, ts);

CREATE TABLE IF NOT EXISTS file_content_history (
  vault_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  key TEXT NOT NULL,
  content BLOB NOT NULL,
  PRIMARY KEY (vault_id, profile_id, key)
);
`;

function resolveDbPath(
  vaultBasePath: string,
  options?: PrepareDBsOptions
): string {
  if (options?.dbPath) {
    return options.dbPath;
  }
  if (options?.pluginDir) {
    return joinRuntimePath(options.pluginDir, DEFAULT_DB_FILENAME);
  }
  return joinRuntimePath(
    vaultBasePath,
    ".obsidian",
    "plugins",
    "remotely-save-turso",
    DEFAULT_DB_FILENAME
  );
}

function toOptionalFiniteInt(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Math.trunc(value);
}

function rowToEncryptedEntity(row: PrevSyncRecordRow): EncryptedEntity {
  const entity: EncryptedEntity = {
    key: row.key,
    keyRaw: row.key_raw,
    keyEnc: row.key_enc,
    sizeRaw: row.size_raw,
    sizeEnc: row.size_enc,
  };
  if (row.size !== null) {
    entity.size = row.size;
  }
  if (row.mtime_cli !== null) {
    entity.mtimeCli = row.mtime_cli;
  }
  if (row.mtime_svr !== null) {
    entity.mtimeSvr = row.mtime_svr;
  }
  if (row.ctime_cli !== null) {
    entity.ctimeCli = row.ctime_cli;
  }
  if (row.prev_sync_time !== null) {
    entity.prevSyncTime = row.prev_sync_time;
  }
  if (row.hash !== null) {
    entity.hash = row.hash;
  }
  if (row.etag !== null) {
    entity.etag = row.etag;
  }
  if (row.synthesized_folder === 1) {
    entity.synthesizedFolder = true;
  }
  if (row.synthesized_file === 1) {
    entity.synthesizedFile = true;
  }
  return entity;
}

async function getMetaKv(
  client: SqlClient,
  key: string
): Promise<string | null> {
  const row = await client.get<MetaKvRow>(
    "SELECT v FROM meta_kv WHERE k = ?",
    [key]
  );
  return row ? row.v : null;
}

async function setMetaKv(
  client: SqlClient,
  key: string,
  value: string
): Promise<void> {
  await client.run(
    "INSERT INTO meta_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
    [key, value]
  );
}

export const prepareDBs = async (
  vaultBasePath: string,
  vaultRandomIDFromOldConfigFile: string,
  _profileID: string,
  options?: PrepareDBsOptions
): Promise<{ db: InternalDBs; vaultRandomID: string }> => {
  const dbPath = options?.client?.dbPath ?? resolveDbPath(vaultBasePath, options);
  const client: SqlClient =
    options?.client ??
    (await TursoClient.open({
      dbPath,
      pluginDir: options?.pluginDir,
      addonPath: options?.addonPath,
    }));

  try {
    await client.exec(SCHEMA_SQL);
    await setMetaKv(client, "schema_version", SCHEMA_VERSION);

    const pathToIdKey = `path2id\t${vaultBasePath}`;
    let vaultRandomID = await getMetaKv(client, pathToIdKey);

    if (vaultRandomID === null) {
      vaultRandomID =
        vaultRandomIDFromOldConfigFile !== ""
          ? vaultRandomIDFromOldConfigFile
          : nanoid();

      if (vaultRandomID === "") {
        throw new Error("no vaultRandomID found or generated");
      }

      const idToPathKey = `id2path\t${vaultRandomID}`;
      await client.transaction(async (tx) => {
        await tx.run(
          "INSERT INTO meta_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          [pathToIdKey, vaultRandomID]
        );
        await tx.run(
          "INSERT INTO meta_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          [idToPathKey, vaultBasePath]
        );
      });
    }

    const db: InternalDBs = Object.freeze({ dbPath });
    dbClients.set(db, client);
    activeDBs.add(db);
    console.info(`turso db connected: ${dbPath}`);
    return {
      db,
      vaultRandomID,
    };
  } catch (err) {
    await client.close();
    throw err;
  }
};

export const flushDBs = async (db?: InternalDBs): Promise<void> => {
  if (db !== undefined) {
    const client = dbClients.get(db);
    if (client?.flush !== undefined) {
      await client.flush();
    }
    return;
  }
  await Promise.all(
    Array.from(activeDBs).map(async (handle) => {
      const client = dbClients.get(handle);
      if (client?.flush !== undefined) {
        await client.flush();
      }
    })
  );
};

export const closeDBs = async (db?: InternalDBs): Promise<void> => {
  if (db) {
    activeDBs.delete(db);
    const client = dbClients.get(db);
    dbClients.delete(db);
    if (client !== undefined) {
      await client.close();
    }
    return;
  }
  const toClose = Array.from(activeDBs);
  activeDBs.clear();
  await Promise.all(
    toClose.map(async (active) => {
      const client = dbClients.get(active);
      dbClients.delete(active);
      if (client !== undefined) {
        await client.close();
      }
    })
  );
};

export const destroyDBs = async (db?: InternalDBs): Promise<void> => {
  if (db) {
    activeDBs.delete(db);
    const client = dbClients.get(db);
    dbClients.delete(db);
    if (client !== undefined) {
      await client.deleteDatabaseFiles();
    }
    console.info(`turso db deleted: ${db.dbPath}`);
    return;
  }
  const toDestroy = Array.from(activeDBs);
  activeDBs.clear();
  await Promise.all(
    toDestroy.map(async (active) => {
      const client = dbClients.get(active);
      dbClients.delete(active);
      if (client !== undefined) {
        await client.deleteDatabaseFiles();
      }
      console.info(`turso db deleted: ${active.dbPath}`);
    })
  );
};

export const getFileContentBlobStore = (
  db: InternalDBs
): VaultProfileBlobStore => {
  const client = requireClient(db);
  return {
    async put(
      vaultRandomID: string,
      profileID: string,
      key: string,
      bytes: Uint8Array
    ): Promise<void> {
      await client.run(
        `INSERT INTO file_content_history (vault_id, profile_id, key, content)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(vault_id, profile_id, key) DO UPDATE SET
           content = excluded.content`,
        [vaultRandomID, profileID, key, bytes]
      );
    },
    async get(
      vaultRandomID: string,
      profileID: string,
      key: string
    ): Promise<Uint8Array | ArrayBuffer | null> {
      const row = await client.get<FileContentRow>(
        `SELECT content
         FROM file_content_history
         WHERE vault_id = ? AND profile_id = ? AND key = ?`,
        [vaultRandomID, profileID, key]
      );
      if (!row || row.content == null) {
        return null;
      }
      return row.content;
    },
    async delete(
      vaultRandomID: string,
      profileID: string,
      key: string
    ): Promise<void> {
      await client.run(
        `DELETE FROM file_content_history
         WHERE vault_id = ? AND profile_id = ? AND key = ?`,
        [vaultRandomID, profileID, key]
      );
    },
    async clearVault(vaultRandomID: string): Promise<void> {
      await client.run("DELETE FROM file_content_history WHERE vault_id = ?", [
        vaultRandomID,
      ]);
    },
  };
};

export const insertSyncPlanRecordByVault = async (
  db: InternalDBs,
  syncPlan: SyncPlanType,
  vaultRandomID: string,
  remoteType: SUPPORTED_SERVICES_TYPE,
  nowMs: number = Date.now()
): Promise<void> => {
  const serialized = JSON.stringify(syncPlan, null, 2);
  await requireClient(db).run(
    `INSERT INTO sync_plans_history (vault_id, ts, remote_type, sync_plan)
     VALUES (?, ?, ?, ?)`,
    [vaultRandomID, nowMs, remoteType, serialized]
  );
};

export const clearAllSyncPlanRecords = async (
  db: InternalDBs
): Promise<void> => {
  await requireClient(db).run("DELETE FROM sync_plans_history");
};

export const readAllSyncPlanRecordTextsByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<string[]> => {
  const rows = await requireClient(db).all<SyncPlanRow>(
    `SELECT sync_plan
     FROM sync_plans_history
     WHERE vault_id = ?
     ORDER BY ts DESC, id DESC`,
    [vaultRandomID]
  );
  return rows.map((row) => row.sync_plan);
};

export const readLatestSyncPlanRecordTextByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<string | undefined> => {
  const row = await requireClient(db).get<SyncPlanRow>(
    `SELECT sync_plan
     FROM sync_plans_history
     WHERE vault_id = ?
     ORDER BY ts DESC, id DESC
     LIMIT 1`,
    [vaultRandomID]
  );
  return row?.sync_plan;
};

/**
 * Remove sync plan records older than 7 days, and cap total retained records to 20 newest.
 */
export const clearExpiredSyncPlanRecords = async (
  db: InternalDBs,
  nowMs: number = Date.now()
): Promise<void> => {
  const expiredTs = nowMs - SYNC_PLAN_RETENTION_MS;
  await requireClient(db).transaction(async (tx) => {
    await tx.run("DELETE FROM sync_plans_history WHERE ts <= ?", [expiredTs]);
    await tx.run(
      `DELETE FROM sync_plans_history
       WHERE id NOT IN (
         SELECT id
         FROM sync_plans_history
         ORDER BY ts DESC, id DESC
         LIMIT ?
       )`,
      [SYNC_PLAN_MAX_RECORDS]
    );
  });
};

export const getAllPrevSyncRecordsByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string
): Promise<EncryptedEntity[]> => {
  const rows = await requireClient(db).all<PrevSyncRecordRow>(
    `SELECT
       key,
       key_raw,
       key_enc,
       size,
       size_raw,
       size_enc,
       mtime_cli,
       mtime_svr,
       ctime_cli,
       prev_sync_time,
       hash,
       etag,
       synthesized_folder,
       synthesized_file
     FROM prev_sync_records
     WHERE vault_id = ? AND profile_id = ?`,
    [vaultRandomID, profileID]
  );
  return rows.map(rowToEncryptedEntity);
};

export const upsertPrevSyncRecordByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  prevSync: Entity
): Promise<void> => {
  const context = "localdb.upsertPrevSyncRecordByVaultAndProfile";
  assertValidEntitySize(prevSync, context);

  if (!Number.isInteger(prevSync.sizeRaw)) {
    throw new Error(
      `[${context}] Entity "${prevSync.key}" has non-integer sizeRaw=${String(prevSync.sizeRaw)}`
    );
  }
  if (prevSync.size !== undefined && !Number.isInteger(prevSync.size)) {
    throw new Error(
      `[${context}] Entity "${prevSync.key}" has non-integer size=${String(prevSync.size)}`
    );
  }

  const sizeEnc = prevSync.sizeEnc ?? prevSync.sizeRaw;
  if (!isValidByteSize(sizeEnc) || !Number.isInteger(sizeEnc)) {
    throw new Error(
      `[${context}] Entity "${prevSync.key}" has invalid sizeEnc=${String(sizeEnc)}`
    );
  }

  const keyRaw = prevSync.keyRaw;
  if (keyRaw.length === 0) {
    throw new Error(
      `[${context}] Entity "${prevSync.key}" is missing a valid non-empty keyRaw`
    );
  }

  const keyEnc = prevSync.keyEnc ?? keyRaw;
  if (keyEnc.length === 0) {
    throw new Error(
      `[${context}] Entity "${prevSync.key}" is missing a valid non-empty keyEnc`
    );
  }

  await requireClient(db).run(
    `INSERT INTO prev_sync_records (
       vault_id,
       profile_id,
       key,
       key_raw,
       key_enc,
       size,
       size_raw,
       size_enc,
       mtime_cli,
       mtime_svr,
       ctime_cli,
       prev_sync_time,
       hash,
       etag,
       synthesized_folder,
       synthesized_file
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(vault_id, profile_id, key) DO UPDATE SET
       key_raw = excluded.key_raw,
       key_enc = excluded.key_enc,
       size = excluded.size,
       size_raw = excluded.size_raw,
       size_enc = excluded.size_enc,
       mtime_cli = excluded.mtime_cli,
       mtime_svr = excluded.mtime_svr,
       ctime_cli = excluded.ctime_cli,
       prev_sync_time = excluded.prev_sync_time,
       hash = excluded.hash,
       etag = excluded.etag,
       synthesized_folder = excluded.synthesized_folder,
       synthesized_file = excluded.synthesized_file`,
    [
      vaultRandomID,
      profileID,
      prevSync.key,
      keyRaw,
      keyEnc,
      prevSync.size ?? null,
      prevSync.sizeRaw,
      sizeEnc,
      toOptionalFiniteInt(prevSync.mtimeCli),
      toOptionalFiniteInt(prevSync.mtimeSvr),
      toOptionalFiniteInt(prevSync.ctimeCli),
      toOptionalFiniteInt(prevSync.prevSyncTime),
      prevSync.hash ?? null,
      prevSync.etag ?? null,
      prevSync.synthesizedFolder ? 1 : 0,
      prevSync.synthesizedFile ? 1 : 0,
    ]
  );
};

export const clearPrevSyncRecordByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  key: string
): Promise<void> => {
  await requireClient(db).run(
    `DELETE FROM prev_sync_records
     WHERE vault_id = ? AND profile_id = ? AND key = ?`,
    [vaultRandomID, profileID, key]
  );
};

export const clearAllPrevSyncRecordByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<void> => {
  await requireClient(db).run(
    "DELETE FROM prev_sync_records WHERE vault_id = ?",
    [vaultRandomID]
  );
};

export const upsertLastSuccessSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string,
  millis: number
): Promise<void> => {
  await setMetaKv(
    requireClient(db),
    `${vaultRandomID}-lastSuccessSyncMillis`,
    String(millis)
  );
};

export const getLastSuccessSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<number | null> => {
  const raw = await getMetaKv(
    requireClient(db),
    `${vaultRandomID}-lastSuccessSyncMillis`
  );
  if (raw === null) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

export const upsertLastFailedSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string,
  millis: number
): Promise<void> => {
  await setMetaKv(
    requireClient(db),
    `${vaultRandomID}-lastFailedSyncMillis`,
    String(millis)
  );
};

export const getLastFailedSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<number | null> => {
  const raw = await getMetaKv(
    requireClient(db),
    `${vaultRandomID}-lastFailedSyncMillis`
  );
  if (raw === null) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
};

export const upsertPluginVersionByVault = async (
  db: InternalDBs,
  vaultRandomID: string,
  newVersion: string
): Promise<{ oldVersion: string; newVersion: string }> => {
  const kvKey = `${vaultRandomID}-pluginversion`;
  const oldVersion = await requireClient(db).transaction(async (tx) => {
    const existing = await tx.get<MetaKvRow>(
      "SELECT v FROM meta_kv WHERE k = ?",
      [kvKey]
    );
    const prev = existing ? existing.v : "0.0.0";
    await tx.run(
      "INSERT INTO meta_kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      [kvKey, newVersion]
    );
    return prev;
  });

  return {
    oldVersion,
    newVersion,
  };
};

export const insertProfilerResultByVault = async (
  db: InternalDBs,
  profilerStr: string,
  vaultRandomID: string,
  remoteType: SUPPORTED_SERVICES_TYPE,
  nowMs: number = Date.now()
): Promise<void> => {
  await requireClient(db).transaction(async (tx) => {
    await tx.run(
      `INSERT INTO profiler_results (vault_id, ts, remote_type, content)
       VALUES (?, ?, ?, ?)`,
      [vaultRandomID, nowMs, remoteType, profilerStr]
    );
    await tx.run(
      `DELETE FROM profiler_results
       WHERE vault_id = ?
         AND id NOT IN (
           SELECT id
           FROM profiler_results
           WHERE vault_id = ?
           ORDER BY ts DESC, id DESC
           LIMIT ?
         )`,
      [vaultRandomID, vaultRandomID, PROFILER_MAX_RECORDS_PER_VAULT]
    );
  });
};

export const readAllProfilerResultsByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<string[]> => {
  const rows = await requireClient(db).all<ProfilerResultRow>(
    `SELECT content
     FROM profiler_results
     WHERE vault_id = ?
     ORDER BY ts DESC, id DESC`,
    [vaultRandomID]
  );
  return rows.map((row) => row.content);
};
