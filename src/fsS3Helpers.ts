import { Md5 } from "@aws-sdk/md5-js";
import * as path from "path";
import type { HeadObjectCommandOutput, _Object } from "@aws-sdk/client-s3";
import {
  type Entity,
  assertValidEntitySize,
  isValidByteSize,
} from "./baseTypes";

export const S3_DEFAULT_MULTIPART_CHUNK_BYTES = 5 * 1024 * 1024;

export const simpleTransRemotePrefix = (x: string): string => {
  if (x === undefined) {
    return "";
  }
  let y = path.posix.normalize(x.trim());
  if (y === undefined || y === "" || y === "/" || y === ".") {
    return "";
  }
  if (y.startsWith("/")) {
    y = y.slice(1);
  }
  if (!y.endsWith("/")) {
    y = `${y}/`;
  }
  return y;
};

export interface S3StatFallback {
  readonly size?: number;
  readonly etag?: string;
}

export const getLocalNoPrefixPath = (
  fileOrFolderPathWithRemotePrefix: string,
  remotePrefix: string
): string => {
  if (
    !(
      fileOrFolderPathWithRemotePrefix === `${remotePrefix}` ||
      fileOrFolderPathWithRemotePrefix.startsWith(`${remotePrefix}`)
    )
  ) {
    throw Error(
      `"${fileOrFolderPathWithRemotePrefix}" doesn't starts with "${remotePrefix}"`
    );
  }
  return fileOrFolderPathWithRemotePrefix.slice(`${remotePrefix}`.length);
};

export const getRemoteWithPrefixPath = (
  fileOrFolderPath: string,
  remotePrefix: string
): string => {
  if (remotePrefix === undefined || remotePrefix === "") {
    return fileOrFolderPath;
  }
  let key = fileOrFolderPath;
  if (fileOrFolderPath === "/" || fileOrFolderPath === "") {
    // special
    key = remotePrefix;
  }
  if (!fileOrFolderPath.startsWith("/")) {
    key = `${remotePrefix}${fileOrFolderPath}`;
  }
  return key;
};

export interface NormalizedS3ETag {
  readonly etag: string | undefined;
  readonly isWeak: boolean;
}

export function isWeakETag(etag?: string): boolean {
  if (etag === undefined) {
    return false;
  }
  return etag.trim().startsWith("W/");
}

export function normalizeS3ETag(etag?: string): NormalizedS3ETag {
  if (etag === undefined) {
    return { etag: undefined, isWeak: false };
  }
  const trimmed = etag.trim();
  if (trimmed === "") {
    return { etag: undefined, isWeak: false };
  }
  return {
    etag: trimmed,
    isWeak: isWeakETag(trimmed),
  };
}

const LEGACY_MS_EPOCH_THRESHOLD = 1_000_000_000_000;

/**
 * Resolves an S3 custom metadata mtime against the server mtime fallback.
 * RClone-compatible uploads store Unix seconds; older plugin versions stored milliseconds.
 */
function resolveClientMtime(
  rawMtime: number | undefined,
  fallbackMtimeSvr: number
): number {
  if (rawMtime === undefined || rawMtime === 0 || !Number.isFinite(rawMtime)) {
    return fallbackMtimeSvr;
  }
  return rawMtime >= LEGACY_MS_EPOCH_THRESHOLD ? rawMtime : rawMtime * 1000;
}

/**
 * Cloudflare R2 (and some S3-compatible CDNs) may auto-compress HEAD responses,
 * omitting Content-Length, returning compressed Content-Length with Content-Encoding,
 * or downgrading the ETag to a weak `W/"..."` ETag. In all of these cases,
 * HeadObject's ContentLength cannot be trusted as the stored object byte size.
 */
export function needsReliableStatFallback(
  head: HeadObjectCommandOutput
): boolean {
  if (!isValidByteSize(head.ContentLength)) {
    return true;
  }
  const contentEncoding = head.ContentEncoding?.trim().toLowerCase();
  if (
    contentEncoding !== undefined &&
    contentEncoding !== "" &&
    contentEncoding !== "identity"
  ) {
    return true;
  }
  if (isWeakETag(head.ETag)) {
    return true;
  }
  return false;
}

export function fromS3ObjectToEntity(
  x: _Object,
  remotePrefix: string,
  mtimeRecords: Record<string, number>,
  _ctimeRecords: Record<string, number>
): Entity {
  if (!x.Key) {
    throw new Error(`s3 object doesn't have a valid Key: ${JSON.stringify(x)}`);
  }
  // S3 officially only supports seconds precision.
  if (x.LastModified === undefined) {
    throw new Error(
      `s3 object ${x.Key} doesn't have LastModified value: ${JSON.stringify(x)}`
    );
  }
  if (!isValidByteSize(x.Size)) {
    throw new Error(
      `s3 object ${x.Key} has invalid Size=${String(x.Size)}: ${JSON.stringify(
        x
      )}`
    );
  }
  const mtimeSvr = Math.floor(x.LastModified.valueOf() / 1000.0) * 1000;
  const mtimeCli = resolveClientMtime(mtimeRecords[x.Key], mtimeSvr);
  const key = getLocalNoPrefixPath(x.Key, remotePrefix); // we remove prefix here
  const { etag } = normalizeS3ETag(x.ETag);
  const entity: Entity = {
    key: key, // from s3's perspective, the keyRaw is the key, we will change it in decryption
    keyRaw: key,
    mtimeSvr: mtimeSvr,
    mtimeCli: mtimeCli,
    sizeRaw: x.Size,
    size: x.Size, // from s3's perspective, the sizeRaw is the size, we will change it in decryption
    etag: etag,
    synthesizedFolder: false,
  };
  if (key !== "") {
    assertValidEntitySize(entity, "fromS3ObjectToEntity");
  }
  return entity;
}

export function fromS3HeadObjectToEntity(
  fileOrFolderPathWithRemotePrefix: string,
  x: HeadObjectCommandOutput,
  remotePrefix: string,
  useAccurateMTime: boolean,
  fallback?: S3StatFallback
): Entity {
  // S3 officially only supports seconds precision.
  if (x.LastModified === undefined) {
    throw new Error(
      `s3 object ${fileOrFolderPathWithRemotePrefix} doesn't have LastModified value: ${JSON.stringify(
        x
      )}`
    );
  }
  const mtimeSvr = Math.floor(x.LastModified.valueOf() / 1000.0) * 1000;
  const rawMetaMtime =
    useAccurateMTime && x.Metadata !== undefined
      ? Math.floor(
          Number.parseFloat(x.Metadata.mtime || x.Metadata.MTime || "0")
        )
      : undefined;
  const mtimeCli = resolveClientMtime(rawMetaMtime, mtimeSvr);

  let trustedSize: number;
  if (!needsReliableStatFallback(x) && isValidByteSize(x.ContentLength)) {
    trustedSize = x.ContentLength;
  } else if (isValidByteSize(fallback?.size)) {
    trustedSize = fallback.size;
  } else {
    throw new Error(
      `s3 head object "${fileOrFolderPathWithRemotePrefix}" has unreliable ContentLength (ContentLength=${String(
        x.ContentLength
      )}, ContentEncoding=${String(x.ContentEncoding)}, ETag=${String(
        x.ETag
      )}) and no valid fallback size was provided`
    );
  }

  const headETag = normalizeS3ETag(x.ETag);
  const fallbackETag = normalizeS3ETag(fallback?.etag);
  let trustedETag: string | undefined;
  if (headETag.etag !== undefined && !headETag.isWeak) {
    trustedETag = headETag.etag;
  } else if (fallbackETag.etag !== undefined && !fallbackETag.isWeak) {
    trustedETag = fallbackETag.etag;
  } else {
    trustedETag = fallbackETag.etag ?? headETag.etag;
  }

  const key = getLocalNoPrefixPath(
    fileOrFolderPathWithRemotePrefix,
    remotePrefix
  );

  const entity: Entity = {
    key: key,
    keyRaw: key,
    mtimeSvr: mtimeSvr,
    mtimeCli: mtimeCli,
    sizeRaw: trustedSize,
    size: trustedSize,
    etag: trustedETag,
    synthesizedFolder: false,
  };
  assertValidEntitySize(entity, "fromS3HeadObjectToEntity");
  return entity;
}

export interface ParsedS3ETag {
  readonly hex: string;
  readonly partCount: number | null;
}

const SINGLE_PART_ETAG_RE = /^([0-9a-f]{32})$/i;
const MULTIPART_ETAG_RE = /^([0-9a-f]{32})-([1-9][0-9]*)$/i;

/**
 * Parses a strong S3 ETag (single-part 32-hex MD5 or multipart `<32-hex>-<parts>`).
 * Returns undefined for missing, weak (`W/`), or non-MD5 ETags (e.g. KMS/SSE-KMS).
 */
export const parseStrongS3ETag = (
  rawEtag?: string
): ParsedS3ETag | undefined => {
  if (rawEtag === undefined) {
    return undefined;
  }
  const trimmed = rawEtag.trim();
  if (trimmed === "" || isWeakETag(trimmed)) {
    return undefined;
  }
  const unquoted =
    trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;

  const single = SINGLE_PART_ETAG_RE.exec(unquoted);
  if (single !== null) {
    return { hex: single[1].toLowerCase(), partCount: null };
  }

  const multi = MULTIPART_ETAG_RE.exec(unquoted);
  if (multi !== null) {
    return {
      hex: multi[1].toLowerCase(),
      partCount: Number.parseInt(multi[2], 10),
    };
  }

  return undefined;
};

const md5Bytes = async (data: Uint8Array): Promise<Uint8Array> => {
  const hash = new Md5();
  hash.update(data);
  return await hash.digest();
};

const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.byteLength; ++i) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
};

/**
 * Computes an S3-compatible ETag from local bytes using `@aws-sdk/md5-js`
 * (works identically on Desktop Electron, iOS WKWebView, and Android WebView):
 * - Single-part (`partCount === null`): lowercase hex MD5 of full content.
 * - Multipart (`partCount !== null`): `<md5(concat(md5(part_i)))>-<numParts>`
 *   using `partSizeBytes` (default 5 MiB, matching `Upload` in `src/fsS3.ts`).
 */
export const computeS3CompatibleETag = async (
  content: ArrayBuffer | Uint8Array,
  partCount: number | null,
  partSizeBytes: number = S3_DEFAULT_MULTIPART_CHUNK_BYTES
): Promise<string> => {
  const bytes =
    content instanceof Uint8Array ? content : new Uint8Array(content);

  if (partCount === null) {
    return bytesToHex(await md5Bytes(bytes));
  }

  if (bytes.byteLength === 0 || partSizeBytes <= 0) {
    return "";
  }

  const partDigests: Uint8Array[] = [];
  let totalDigestBytes = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += partSizeBytes) {
    const end = Math.min(offset + partSizeBytes, bytes.byteLength);
    const chunk = bytes.subarray(offset, end);
    const digest = await md5Bytes(chunk);
    partDigests.push(digest);
    totalDigestBytes += digest.byteLength;
  }

  const combined = new Uint8Array(totalDigestBytes);
  let pos = 0;
  for (const part of partDigests) {
    combined.set(part, pos);
    pos += part.byteLength;
  }

  const combinedHex = bytesToHex(await md5Bytes(combined));
  return `${combinedHex}-${partDigests.length}`;
};

/**
 * Cryptographically verifies whether local file bytes match a strong S3 ETag.
 * Returns false (never guesses) for weak, missing, or non-matching ETags.
 */
export const doesLocalContentMatchS3ETag = async (
  content: ArrayBuffer | Uint8Array,
  remoteETag?: string,
  partSizeBytes: number = S3_DEFAULT_MULTIPART_CHUNK_BYTES
): Promise<boolean> => {
  const parsed = parseStrongS3ETag(remoteETag);
  if (parsed === undefined) {
    return false;
  }
  const expected =
    parsed.partCount === null
      ? parsed.hex
      : `${parsed.hex}-${parsed.partCount}`;
  const actual = await computeS3CompatibleETag(
    content,
    parsed.partCount,
    partSizeBytes
  );
  return actual === expected;
};
