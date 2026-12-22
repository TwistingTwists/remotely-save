import type { Entity } from "../../src/baseTypes";
import {
  type InternalDBs,
  getFileContentBlobStore,
} from "../../src/localdb";

function toExactArrayBuffer(data: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (data instanceof ArrayBuffer) {
    return data.slice(0);
  }
  const out = new ArrayBuffer(data.byteLength);
  new Uint8Array(out).set(data);
  return out;
}

export const upsertFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  prevSync: Entity,
  prevContent: ArrayBuffer
): Promise<void> => {
  if (!prevSync.key) {
    throw new Error(
      "[pro/localdb.upsertFileContentHistoryByVaultAndProfile] Entity is missing a valid key"
    );
  }
  const bytes = new Uint8Array(prevContent);
  await getFileContentBlobStore(db).put(
    vaultRandomID,
    profileID,
    prevSync.key,
    bytes
  );
};

export const getFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  prevSync: Entity
): Promise<ArrayBuffer | null> => {
  const raw = await getFileContentBlobStore(db).get(
    vaultRandomID,
    profileID,
    prevSync.key
  );
  if (raw === null) {
    return null;
  }
  return toExactArrayBuffer(raw);
};

export const clearFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  key: string
): Promise<void> => {
  await getFileContentBlobStore(db).delete(vaultRandomID, profileID, key);
};

export const clearAllFileContentHistoryByVault = async (
  db: InternalDBs,
  vaultRandomID: string
): Promise<void> => {
  await getFileContentBlobStore(db).clearVault(vaultRandomID);
};
