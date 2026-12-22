import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  clearAllFileContentHistoryByVault,
  clearFileContentHistoryByVaultAndProfile,
  getFileContentHistoryByVaultAndProfile,
  upsertFileContentHistoryByVaultAndProfile,
} from "../pro/src/localdb";
import type { Entity, SyncPlanType } from "../src/baseTypes";
import {
  type InternalDBs,
  clearAllPrevSyncRecordByVault,
  clearAllSyncPlanRecords,
  clearExpiredSyncPlanRecords,
  clearPrevSyncRecordByVaultAndProfile,
  closeDBs,
  destroyDBs,
  getAllPrevSyncRecordsByVaultAndProfile,
  getLastFailedSyncTimeByVault,
  getLastSuccessSyncTimeByVault,
  insertProfilerResultByVault,
  insertSyncPlanRecordByVault,
  prepareDBs,
  readAllProfilerResultsByVault,
  readAllSyncPlanRecordTextsByVault,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
  upsertPluginVersionByVault,
  upsertPrevSyncRecordByVaultAndProfile,
} from "../src/localdb";
import { TursoClient } from "../src/tursoDriver";

const tempDirs: string[] = [];
const openedDbs: InternalDBs[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "remotely-save-turso-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openedDbs.length > 0) {
    const db = openedDbs.pop();
    if (db) {
      await closeDBs(db);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Turso localdb storage layer", () => {
  it("opens :memory: DB and persists vaultRandomID + metadata", async () => {
    const { db, vaultRandomID } = await prepareDBs("/vault/a", "", "prof1", {
      dbPath: ":memory:",
    });
    openedDbs.push(db);

    expect(db.dbPath).toBe(":memory:");
    expect(vaultRandomID.length).toBeGreaterThan(0);

    expect(await getLastSuccessSyncTimeByVault(db, vaultRandomID)).toBeNull();
    expect(await getLastFailedSyncTimeByVault(db, vaultRandomID)).toBeNull();

    await upsertLastSuccessSyncTimeByVault(db, vaultRandomID, 1700000001234);
    await upsertLastFailedSyncTimeByVault(db, vaultRandomID, 1700000005678);

    expect(await getLastSuccessSyncTimeByVault(db, vaultRandomID)).toBe(
      1700000001234
    );
    expect(await getLastFailedSyncTimeByVault(db, vaultRandomID)).toBe(
      1700000005678
    );

    const v1 = await upsertPluginVersionByVault(db, vaultRandomID, "0.5.25");
    expect(v1).toEqual({ oldVersion: "0.0.0", newVersion: "0.5.25" });

    const v2 = await upsertPluginVersionByVault(
      db,
      vaultRandomID,
      "0.5.25-turso.1"
    );
    expect(v2).toEqual({
      oldVersion: "0.5.25",
      newVersion: "0.5.25-turso.1",
    });
  });

  it("persists on disk across close and reopen and adopts old config vaultRandomID", async () => {
    const dir = makeTempDir();
    const dbFile = path.join(dir, "remotely-save.db");

    const first = await prepareDBs("/vault/disk", "legacy-vault-id-123", "p1", {
      dbPath: dbFile,
    });
    expect(first.vaultRandomID).toBe("legacy-vault-id-123");
    expect(existsSync(dbFile)).toBe(true);

    const entity: Entity = {
      key: "notes/hello.md",
      keyRaw: "notes/hello.md",
      keyEnc: "enc/hello.md",
      size: 128,
      sizeRaw: 128,
      sizeEnc: 160,
      mtimeCli: 1700000000000,
      mtimeSvr: 1700000001000,
      ctimeCli: 1699999999000,
      prevSyncTime: 1700000002000,
      hash: "abc123",
      etag: '"etag-1"',
    };
    await upsertPrevSyncRecordByVaultAndProfile(
      first.db,
      first.vaultRandomID,
      "p1",
      entity
    );
    await upsertLastSuccessSyncTimeByVault(
      first.db,
      first.vaultRandomID,
      1700000002000
    );
    await closeDBs(first.db);

    // Reopen with empty oldConfigID: must return the persisted vaultRandomID and rows.
    const second = await prepareDBs("/vault/disk", "", "p1", {
      dbPath: dbFile,
    });
    openedDbs.push(second.db);

    expect(second.vaultRandomID).toBe("legacy-vault-id-123");
    expect(
      await getLastSuccessSyncTimeByVault(second.db, second.vaultRandomID)
    ).toBe(1700000002000);

    const records = await getAllPrevSyncRecordsByVaultAndProfile(
      second.db,
      second.vaultRandomID,
      "p1"
    );
    expect(records).toEqual([
      {
        key: "notes/hello.md",
        keyRaw: "notes/hello.md",
        keyEnc: "enc/hello.md",
        size: 128,
        sizeRaw: 128,
        sizeEnc: 160,
        mtimeCli: 1700000000000,
        mtimeSvr: 1700000001000,
        ctimeCli: 1699999999000,
        prevSyncTime: 1700000002000,
        hash: "abc123",
        etag: '"etag-1"',
      },
    ]);
  });

  it("derives <pluginDir>/remotely-save.db when pluginDir is provided without dbPath", async () => {
    const dir = makeTempDir();
    const { db } = await prepareDBs("/vault/unused", "", "p1", {
      pluginDir: dir,
    });
    openedDbs.push(db);

    const expectedPath = path.join(dir, "remotely-save.db");
    expect(db.dbPath).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);
  });

  it("supports prev_sync_records upsert, optional field reconstruction, delete, and vault clear", async () => {
    const { db, vaultRandomID } = await prepareDBs("/vault/prev", "", "p1", {
      dbPath: ":memory:",
    });
    openedDbs.push(db);

    // Minimal entity without optional fields; sizeEnc/keyEnc fall back to sizeRaw/keyRaw.
    await upsertPrevSyncRecordByVaultAndProfile(db, vaultRandomID, "p1", {
      key: "folder/",
      keyRaw: "folder/",
      sizeRaw: 0,
      synthesizedFolder: true,
    });

    await upsertPrevSyncRecordByVaultAndProfile(db, vaultRandomID, "p1", {
      key: "a.md",
      keyRaw: "a.md",
      keyEnc: "enc-a.md",
      sizeRaw: 10,
      sizeEnc: 26,
    });

    // Different profile in the same vault must be isolated.
    await upsertPrevSyncRecordByVaultAndProfile(db, vaultRandomID, "p2", {
      key: "other.md",
      keyRaw: "other.md",
      sizeRaw: 5,
    });

    const p1Records = await getAllPrevSyncRecordsByVaultAndProfile(
      db,
      vaultRandomID,
      "p1"
    );
    expect(p1Records).toHaveLength(2);

    const folderRec = p1Records.find((r) => r.key === "folder/");
    expect(folderRec).toEqual({
      key: "folder/",
      keyRaw: "folder/",
      keyEnc: "folder/",
      sizeRaw: 0,
      sizeEnc: 0,
      synthesizedFolder: true,
    });
    if (folderRec === undefined) {
      throw new Error("Expected folder/ record to exist");
    }
    // Ensure optional fields are omitted rather than null.
    expect("size" in folderRec).toBe(false);
    expect("mtimeCli" in folderRec).toBe(false);
    expect("etag" in folderRec).toBe(false);
    expect("synthesizedFile" in folderRec).toBe(false);

    // Upsert update replaces existing record.
    await upsertPrevSyncRecordByVaultAndProfile(db, vaultRandomID, "p1", {
      key: "a.md",
      keyRaw: "a.md",
      keyEnc: "enc-a-v2.md",
      size: 20,
      sizeRaw: 20,
      sizeEnc: 36,
      etag: "v2",
    });

    const updatedA = (
      await getAllPrevSyncRecordsByVaultAndProfile(db, vaultRandomID, "p1")
    ).find((r) => r.key === "a.md");
    expect(updatedA?.sizeEnc).toBe(36);
    expect(updatedA?.keyEnc).toBe("enc-a-v2.md");
    expect(updatedA?.etag).toBe("v2");

    // Delete single key.
    await clearPrevSyncRecordByVaultAndProfile(db, vaultRandomID, "p1", "a.md");
    expect(
      await getAllPrevSyncRecordsByVaultAndProfile(db, vaultRandomID, "p1")
    ).toHaveLength(1);
    expect(
      await getAllPrevSyncRecordsByVaultAndProfile(db, vaultRandomID, "p2")
    ).toHaveLength(1);

    // Clear entire vault removes all profiles for that vault.
    await clearAllPrevSyncRecordByVault(db, vaultRandomID);
    expect(
      await getAllPrevSyncRecordsByVaultAndProfile(db, vaultRandomID, "p1")
    ).toHaveLength(0);
    expect(
      await getAllPrevSyncRecordsByVaultAndProfile(db, vaultRandomID, "p2")
    ).toHaveLength(0);
  });

  it("rejects missing, NaN, negative, or non-integer sizeRaw/sizeEnc and enforces SQLite CHECK constraints", async () => {
    const dir = makeTempDir();
    const dbFile = path.join(dir, "check-constraints.db");
    const { db, vaultRandomID } = await prepareDBs("/vault/bad", "", "p1", {
      dbPath: dbFile,
    });
    openedDbs.push(db);

    const rawMissingSize: unknown = {
      key: "missing-size.md",
      keyRaw: "missing-size.md",
    };
    // SAFETY: negative boundary test intentionally omits sizeRaw to verify runtime rejection.
    const missingSizeEntity = rawMissingSize as Entity;

    const invalidEntities: Entity[] = [
      missingSizeEntity,
      {
        key: "nan-size.md",
        keyRaw: "nan-size.md",
        sizeRaw: Number.NaN,
      },
      {
        key: "neg-size.md",
        keyRaw: "neg-size.md",
        sizeRaw: -1,
      },
      {
        key: "nan-size-enc.md",
        keyRaw: "nan-size-enc.md",
        sizeRaw: 10,
        sizeEnc: Number.NaN,
      },
      {
        key: "neg-size-enc.md",
        keyRaw: "neg-size-enc.md",
        sizeRaw: 10,
        sizeEnc: -5,
      },
      {
        key: "float-size-enc.md",
        keyRaw: "float-size-enc.md",
        sizeRaw: 10,
        sizeEnc: 12.5,
      },
      {
        key: "empty-key-enc.md",
        keyRaw: "empty-key-enc.md",
        keyEnc: "",
        sizeRaw: 10,
        sizeEnc: 10,
      },
    ];

    for (const bad of invalidEntities) {
      await expect(
        upsertPrevSyncRecordByVaultAndProfile(db, vaultRandomID, "p1", bad)
      ).rejects.toThrow();
    }

    // Verify InternalDBs does not expose raw TursoClient, and verify SQLite CHECK
    // constraint directly via an independent TursoClient connection on the same file.
    expect("client" in db).toBe(false);
    const rawClient = await TursoClient.open({ dbPath: dbFile });
    try {
      await expect(
        rawClient.run(
          `INSERT INTO prev_sync_records
            (vault_id, profile_id, key, key_raw, key_enc, size_raw, size_enc)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [vaultRandomID, "p1", "raw.md", "raw.md", "raw.md", 10, -1]
        )
      ).rejects.toThrow();
    } finally {
      await rawClient.close();
    }

    expect(
      await getAllPrevSyncRecordsByVaultAndProfile(db, vaultRandomID, "p1")
    ).toHaveLength(0);
  });

  it("inserts, reads newest-first, expires (>7 days), and clears sync_plans_history", async () => {
    const { db, vaultRandomID } = await prepareDBs("/vault/plans", "", "p1", {
      dbPath: ":memory:",
    });
    openedDbs.push(db);

    const baseTs = 1_700_000_000_000;
    const eightDaysMs = 8 * 24 * 60 * 60 * 1000;

    const oldPlan: SyncPlanType = {
      "old.md": { key: "old.md", decision: "only_history" },
    };
    const plan1: SyncPlanType = {
      "a.md": { key: "a.md", decision: "equal" },
    };
    const plan2: SyncPlanType = {
      "b.md": { key: "b.md", decision: "local_is_created_then_push" },
    };

    await insertSyncPlanRecordByVault(
      db,
      oldPlan,
      vaultRandomID,
      "s3",
      baseTs - eightDaysMs
    );
    await insertSyncPlanRecordByVault(db, plan1, vaultRandomID, "s3", baseTs);
    await insertSyncPlanRecordByVault(
      db,
      plan2,
      vaultRandomID,
      "s3",
      baseTs + 1000
    );

    const texts = await readAllSyncPlanRecordTextsByVault(db, vaultRandomID);
    expect(texts).toHaveLength(3);
    expect(JSON.parse(texts[0])).toEqual(plan2);
    expect(JSON.parse(texts[1])).toEqual(plan1);
    expect(JSON.parse(texts[2])).toEqual(oldPlan);

    await clearExpiredSyncPlanRecords(db, baseTs + 2000);
    const afterExpire = await readAllSyncPlanRecordTextsByVault(
      db,
      vaultRandomID
    );
    expect(afterExpire).toHaveLength(2);
    expect(afterExpire.some((t) => t.includes('"old.md"'))).toBe(false);

    await clearAllSyncPlanRecords(db);
    expect(
      await readAllSyncPlanRecordTextsByVault(db, vaultRandomID)
    ).toHaveLength(0);
  });

  it("caps profiler_results to the newest 5 items per vault", async () => {
    const { db, vaultRandomID } = await prepareDBs("/vault/prof", "", "p1", {
      dbPath: ":memory:",
    });
    openedDbs.push(db);

    for (let i = 1; i <= 8; i++) {
      await insertProfilerResultByVault(
        db,
        `profile-run-${i}`,
        vaultRandomID,
        "s3"
      );
    }
    // Insert for another vault to verify per-vault isolation.
    await insertProfilerResultByVault(db, "other-vault-run", "vault-2", "s3");

    const results = await readAllProfilerResultsByVault(db, vaultRandomID);
    expect(results).toEqual([
      "profile-run-8",
      "profile-run-7",
      "profile-run-6",
      "profile-run-5",
      "profile-run-4",
    ]);

    const otherResults = await readAllProfilerResultsByVault(db, "vault-2");
    expect(otherResults).toEqual(["other-vault-run"]);
  });

  it("round-trips exact binary ArrayBuffer bytes in file_content_history", async () => {
    const { db, vaultRandomID } = await prepareDBs("/vault/blob", "", "p1", {
      dbPath: ":memory:",
    });
    openedDbs.push(db);

    const entity: Entity = {
      key: "attachments/sample.bin",
      keyRaw: "attachments/sample.bin",
      sizeRaw: 256,
    };

    const payload = new Uint8Array(256);
    for (let i = 0; i < 256; i++) {
      payload[i] = i;
    }

    await upsertFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p1",
      entity,
      payload.buffer
    );

    const loaded = await getFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p1",
      entity
    );
    expect(loaded).toBeInstanceOf(ArrayBuffer);
    if (loaded === null) {
      throw new Error("Expected loaded ArrayBuffer to be non-null");
    }
    expect(loaded.byteLength).toBe(256);
    expect(Array.from(new Uint8Array(loaded))).toEqual(Array.from(payload));

    // Also test empty ArrayBuffer round-trip and overwrite.
    const emptyBuf = new ArrayBuffer(0);
    await upsertFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p1",
      entity,
      emptyBuf
    );
    const loadedEmpty = await getFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p1",
      entity
    );
    expect(loadedEmpty).toBeInstanceOf(ArrayBuffer);
    expect(loadedEmpty?.byteLength).toBe(0);

    // Delete single key and verify null return.
    await clearFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p1",
      entity.key
    );
    expect(
      await getFileContentHistoryByVaultAndProfile(
        db,
        vaultRandomID,
        "p1",
        entity
      )
    ).toBeNull();

    // Re-insert across two profiles and clear entire vault.
    await upsertFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p1",
      entity,
      payload.buffer
    );
    await upsertFileContentHistoryByVaultAndProfile(
      db,
      vaultRandomID,
      "p2",
      entity,
      payload.buffer
    );
    await clearAllFileContentHistoryByVault(db, vaultRandomID);
    expect(
      await getFileContentHistoryByVaultAndProfile(
        db,
        vaultRandomID,
        "p1",
        entity
      )
    ).toBeNull();
    expect(
      await getFileContentHistoryByVaultAndProfile(
        db,
        vaultRandomID,
        "p2",
        entity
      )
    ).toBeNull();
  });

  it("destroyDBs closes the database and deletes .db, -wal, and -shm files on disk", async () => {
    const dir = makeTempDir();
    const dbFile = path.join(dir, "remotely-save.db");

    const { db, vaultRandomID } = await prepareDBs("/vault/destroy", "", "p1", {
      dbPath: dbFile,
    });
    await upsertLastSuccessSyncTimeByVault(db, vaultRandomID, 1_700_000_000_000);

    expect(existsSync(dbFile)).toBe(true);

    await destroyDBs(db);

    expect(existsSync(dbFile)).toBe(false);
    expect(existsSync(`${dbFile}-wal`)).toBe(false);
    expect(existsSync(`${dbFile}-shm`)).toBe(false);
  });
});
