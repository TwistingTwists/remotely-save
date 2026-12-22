import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import {
  getFileContentHistoryByVaultAndProfile,
  upsertFileContentHistoryByVaultAndProfile,
} from "../pro/src/localdb";
import type { Entity } from "../src/baseTypes";
import {
  closeDBs,
  destroyDBs,
  flushDBs,
  getAllPrevSyncRecordsByVaultAndProfile,
  insertSyncPlanRecordByVault,
  prepareDBs,
  readLatestSyncPlanRecordTextByVault,
  upsertPrevSyncRecordByVaultAndProfile,
} from "../src/localdb";
import type { BinaryFileStore } from "../src/sqlClient";
import { SqlJsClient } from "../src/sqlJsDriver";

const SQLJS_WASM_BYTES = readFileSync(
  path.join(process.cwd(), "node_modules/sql.js/dist/sql-wasm-browser.wasm")
);

class MemoryBinaryStore implements BinaryFileStore {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>();
  writeCount = 0;

  async exists(filePath: string): Promise<boolean> {
    return this.files.has(filePath) || this.dirs.has(filePath);
  }

  async read(filePath: string): Promise<Uint8Array> {
    const data = this.files.get(filePath);
    if (!data) {
      throw new Error(`Missing file: ${filePath}`);
    }
    return new Uint8Array(data);
  }

  async write(filePath: string, data: Uint8Array): Promise<void> {
    this.files.set(filePath, new Uint8Array(data));
    this.writeCount += 1;
  }

  async remove(filePath: string): Promise<void> {
    this.files.delete(filePath);
  }

  async mkdir(dirPath: string): Promise<void> {
    this.dirs.add(dirPath);
  }
}

describe("SqlJsClient offline mobile SQLite driver", () => {
  it("runs full localdb schema, persists across close/reopen, enforces CHECK constraints, and round-trips BLOBs", async () => {
    const store = new MemoryBinaryStore();
    const dbRelPath = ".obsidian/plugins/remotely-save-turso/remotely-save.db";

    const client1 = await SqlJsClient.open({
      dbPath: dbRelPath,
      store,
      wasmBinary: SQLJS_WASM_BYTES,
      flushDebounceMs: 10,
    });

    const { db: db1, vaultRandomID } = await prepareDBs(
      "/mobile-vault",
      "",
      "s3-default-1",
      { client: client1 }
    );

    const fileEntity: Entity = {
      key: "notes/mobile.md",
      keyRaw: "notes/mobile.md",
      keyEnc: "notes/mobile.md",
      size: 128,
      sizeRaw: 128,
      sizeEnc: 128,
      mtimeCli: 1797500000000,
      mtimeSvr: 1797576600000,
      etag: '"abcdef0123456789abcdef0123456789"',
    };

    await upsertPrevSyncRecordByVaultAndProfile(
      db1,
      vaultRandomID,
      "s3-default-1",
      fileEntity
    );

    // Rejects invalid sizeRaw at JS boundary and SQLite CHECK constraint
    const badEntity: Entity = {
      key: "bad.md",
      keyRaw: "bad.md",
      sizeRaw: -5,
    };
    await expect(
      upsertPrevSyncRecordByVaultAndProfile(
        db1,
        vaultRandomID,
        "s3-default-1",
        badEntity
      )
    ).rejects.toThrow();

    await expect(
      client1.run(
        `INSERT INTO prev_sync_records (vault_id, profile_id, key, key_raw, key_enc, size_raw, size_enc)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [vaultRandomID, "s3-default-1", "neg.md", "neg.md", "neg.md", -1, 0]
      )
    ).rejects.toThrow();

    // Round-trip binary file_content_history BLOB
    const payload = new Uint8Array([0, 1, 2, 127, 255]).buffer;
    await upsertFileContentHistoryByVaultAndProfile(
      db1,
      vaultRandomID,
      "s3-default-1",
      fileEntity,
      payload
    );

    await insertSyncPlanRecordByVault(
      db1,
      { "notes/mobile.md": { key: "notes/mobile.md", decision: "equal" } },
      vaultRandomID,
      "s3",
      1797600000000
    );

    await flushDBs(db1);
    await closeDBs(db1);

    expect(store.files.has(dbRelPath)).toBe(true);
    const savedBytes = store.files.get(dbRelPath);
    expect(savedBytes && savedBytes.byteLength).toBeGreaterThan(4096);
    // Verify real SQLite format 3 magic header
    const header = new TextDecoder().decode(savedBytes?.slice(0, 15));
    expect(header).toBe("SQLite format 3");

    // Reopen from persisted BinaryFileStore bytes
    const client2 = await SqlJsClient.open({
      dbPath: dbRelPath,
      store,
      wasmBinary: SQLJS_WASM_BYTES,
    });
    const { db: db2, vaultRandomID: vaultId2 } = await prepareDBs(
      "/mobile-vault",
      "",
      "s3-default-1",
      { client: client2 }
    );
    expect(vaultId2).toBe(vaultRandomID);

    const records = await getAllPrevSyncRecordsByVaultAndProfile(
      db2,
      vaultId2,
      "s3-default-1"
    );
    expect(records.length).toBe(1);
    expect(records[0].key).toBe("notes/mobile.md");
    expect(records[0].sizeEnc).toBe(128);
    expect(records[0].etag).toBe('"abcdef0123456789abcdef0123456789"');

    const restoredBlob = await getFileContentHistoryByVaultAndProfile(
      db2,
      vaultId2,
      "s3-default-1",
      fileEntity
    );
    expect(restoredBlob instanceof ArrayBuffer).toBe(true);
    if (restoredBlob instanceof ArrayBuffer) {
      expect(Array.from(new Uint8Array(restoredBlob))).toEqual([
        0, 1, 2, 127, 255,
      ]);
    }

    const latestPlan = await readLatestSyncPlanRecordTextByVault(db2, vaultId2);
    expect(latestPlan).toContain("notes/mobile.md");

    // destroyDBs deletes persisted .db file from BinaryFileStore
    await destroyDBs(db2);
    expect(store.files.has(dbRelPath)).toBe(false);
  });
});
