import { describe, expect, it } from "bun:test";
import type { HeadObjectCommandOutput, _Object } from "@aws-sdk/client-s3";
import {
  computeS3CompatibleETag,
  doesLocalContentMatchS3ETag,
  fromS3HeadObjectToEntity,
  fromS3ObjectToEntity,
  isWeakETag,
  needsReliableStatFallback,
  normalizeS3ETag,
  parseStrongS3ETag,
} from "../src/fsS3Helpers";

const makeHead = (
  overrides: Partial<HeadObjectCommandOutput> = {}
): HeadObjectCommandOutput => ({
  $metadata: { httpStatusCode: 200 },
  LastModified: new Date("2026-10-01T12:00:00.500Z"),
  ContentLength: 1024,
  ETag: '"strong-etag-123"',
  ...overrides,
});

describe("fsS3Helpers: ETag helpers", () => {
  it("detects weak ETags accurately", () => {
    expect(isWeakETag('W/"abc123"')).toBe(true);
    expect(isWeakETag('  W/"abc123"  ')).toBe(true);
    expect(isWeakETag('"abc123"')).toBe(false);
    expect(isWeakETag("")).toBe(false);
    expect(isWeakETag(undefined)).toBe(false);
  });

  it("normalizes ETags while preserving weak flag", () => {
    expect(normalizeS3ETag(undefined)).toEqual({
      etag: undefined,
      isWeak: false,
    });
    expect(normalizeS3ETag("   ")).toEqual({
      etag: undefined,
      isWeak: false,
    });
    expect(normalizeS3ETag('  "abc123"  ')).toEqual({
      etag: '"abc123"',
      isWeak: false,
    });
    expect(normalizeS3ETag('  W/"abc123"  ')).toEqual({
      etag: 'W/"abc123"',
      isWeak: true,
    });
  });
});

describe("fsS3Helpers: needsReliableStatFallback", () => {
  it("returns false for strong ETag, valid ContentLength, and no compression", () => {
    expect(needsReliableStatFallback(makeHead())).toBe(false);
    expect(
      needsReliableStatFallback(makeHead({ ContentEncoding: "identity" }))
    ).toBe(false);
    expect(needsReliableStatFallback(makeHead({ ContentEncoding: "" }))).toBe(
      false
    );
  });

  it("returns true when ContentLength is missing or invalid", () => {
    expect(
      needsReliableStatFallback(makeHead({ ContentLength: undefined }))
    ).toBe(true);
    expect(
      needsReliableStatFallback(makeHead({ ContentLength: Number.NaN }))
    ).toBe(true);
    expect(needsReliableStatFallback(makeHead({ ContentLength: -1 }))).toBe(
      true
    );
    expect(
      needsReliableStatFallback(
        makeHead({ ContentLength: Number.POSITIVE_INFINITY })
      )
    ).toBe(true);
  });

  it("returns true when ContentEncoding indicates compression", () => {
    expect(
      needsReliableStatFallback(makeHead({ ContentEncoding: "gzip" }))
    ).toBe(true);
    expect(needsReliableStatFallback(makeHead({ ContentEncoding: "br" }))).toBe(
      true
    );
    expect(
      needsReliableStatFallback(makeHead({ ContentEncoding: "deflate" }))
    ).toBe(true);
  });

  it("returns true when ETag is weak even if ContentLength is present", () => {
    expect(
      needsReliableStatFallback(
        makeHead({ ETag: 'W/"weak-etag"', ContentLength: 512 })
      )
    ).toBe(true);
  });
});

describe("fsS3Helpers: fromS3HeadObjectToEntity", () => {
  it("uses fallback size and strong fallback ETag for Cloudflare R2 weak ETag + missing ContentLength", () => {
    const head = makeHead({
      ContentLength: undefined,
      ETag: 'W/"r2-weak-etag"',
    });

    const entity = fromS3HeadObjectToEntity(
      "vault/notes/test.md",
      head,
      "vault/",
      false,
      {
        size: 2048,
        etag: '"r2-strong-etag"',
      }
    );

    expect(entity.key).toBe("notes/test.md");
    expect(entity.keyRaw).toBe("notes/test.md");
    expect(entity.sizeRaw).toBe(2048);
    expect(entity.size).toBe(2048);
    expect(entity.etag).toBe('"r2-strong-etag"');
    expect(entity.mtimeSvr).toBe(new Date("2026-10-01T12:00:00.000Z").valueOf());
    expect(entity.mtimeCli).toBe(entity.mtimeSvr);
  });

  it("ignores compressed ContentLength when ContentEncoding is gzip and uses fallback.size", () => {
    const head = makeHead({
      ContentLength: 210,
      ContentEncoding: "gzip",
      ETag: 'W/"compressed-etag"',
    });

    const entity = fromS3HeadObjectToEntity(
      "notes/doc.md",
      head,
      "",
      false,
      {
        size: 1024,
        etag: '"orig-strong-etag"',
      }
    );

    expect(entity.sizeRaw).toBe(1024);
    expect(entity.size).toBe(1024);
    expect(entity.etag).toBe('"orig-strong-etag"');
  });

  it("throws instead of returning sizeRaw: undefined when HeadObject is unreliable and fallback is missing", () => {
    const headMissingLen = makeHead({
      ContentLength: undefined,
      ETag: 'W/"r2-weak-etag"',
    });

    expect(() =>
      fromS3HeadObjectToEntity("notes/test.md", headMissingLen, "", false)
    ).toThrow(/unreliable ContentLength|fallback/i);

    const headCompressed = makeHead({
      ContentLength: 120,
      ContentEncoding: "gzip",
      ETag: '"etag"',
    });

    expect(() =>
      fromS3HeadObjectToEntity("notes/test.md", headCompressed, "", false)
    ).toThrow(/unreliable ContentLength|fallback/i);
  });

  it("preserves strong ETag and ContentLength when HeadObject is reliable", () => {
    const head = makeHead({
      ContentLength: 4096,
      ETag: '"strong-head-etag"',
      ContentEncoding: undefined,
    });

    const entity = fromS3HeadObjectToEntity("notes/plain.md", head, "", false, {
      size: 9999,
      etag: 'W/"weak-fallback"',
    });

    expect(entity.sizeRaw).toBe(4096);
    expect(entity.size).toBe(4096);
    expect(entity.etag).toBe('"strong-head-etag"');
  });

  it("supports accurate mtime from metadata in seconds or milliseconds", () => {
    const headSeconds = makeHead({
      Metadata: { mtime: "1700000123.7" },
    });
    const entitySeconds = fromS3HeadObjectToEntity(
      "a.md",
      headSeconds,
      "",
      true
    );
    expect(entitySeconds.mtimeCli).toBe(1700000123000);

    const headMillis = makeHead({
      Metadata: { MTime: "1700000123000" },
    });
    const entityMillis = fromS3HeadObjectToEntity("a.md", headMillis, "", true);
    expect(entityMillis.mtimeCli).toBe(1700000123000);
  });
});

describe("fsS3Helpers: fromS3ObjectToEntity", () => {
  it("converts a valid S3 _Object into an Entity", () => {
    const obj: _Object = {
      Key: "prefix/folder/note.md",
      LastModified: new Date("2026-10-02T08:30:01.900Z"),
      Size: 512,
      ETag: '"obj-etag-1"',
    };

    const entity = fromS3ObjectToEntity(
      obj,
      "prefix/",
      { "prefix/folder/note.md": 1700000500 },
      {}
    );

    expect(entity.key).toBe("folder/note.md");
    expect(entity.keyRaw).toBe("folder/note.md");
    expect(entity.sizeRaw).toBe(512);
    expect(entity.size).toBe(512);
    expect(entity.etag).toBe('"obj-etag-1"');
    expect(entity.mtimeSvr).toBe(new Date("2026-10-02T08:30:01.000Z").valueOf());
    expect(entity.mtimeCli).toBe(1700000500000);
  });

  it("rejects invalid Size on S3 _Object", () => {
    const base: _Object = {
      Key: "note.md",
      LastModified: new Date("2026-10-02T08:30:01.000Z"),
      ETag: '"etag"',
    };

    expect(() =>
      fromS3ObjectToEntity({ ...base, Size: undefined }, "", {}, {})
    ).toThrow(/invalid Size/i);
    expect(() =>
      fromS3ObjectToEntity({ ...base, Size: -10 }, "", {}, {})
    ).toThrow(/invalid Size/i);
    expect(() =>
      fromS3ObjectToEntity({ ...base, Size: Number.NaN }, "", {}, {})
    ).toThrow(/invalid Size/i);
  });

  it("rejects missing Key or LastModified on S3 _Object", () => {
    expect(() =>
      fromS3ObjectToEntity(
        { Key: undefined, LastModified: new Date(), Size: 10 },
        "",
        {},
        {}
      )
    ).toThrow(/valid Key/i);

    expect(() =>
      fromS3ObjectToEntity(
        { Key: "note.md", LastModified: undefined, Size: 10 },
        "",
        {},
        {}
      )
    ).toThrow(/LastModified/i);
  });

  it("parses strong single-part and multipart S3 ETags and rejects weak/malformed ETags", () => {
    expect(parseStrongS3ETag('"d41d8cd98f00b204e9800998ecf8427e"')).toEqual({
      hex: "d41d8cd98f00b204e9800998ecf8427e",
      partCount: null,
    });
    expect(
      parseStrongS3ETag('"15c63fa053a46ea7003bac4cd847f3f2-2"')
    ).toEqual({
      hex: "15c63fa053a46ea7003bac4cd847f3f2",
      partCount: 2,
    });
    expect(
      parseStrongS3ETag('W/"d41d8cd98f00b204e9800998ecf8427e"')
    ).toBeUndefined();
    expect(parseStrongS3ETag("")).toBeUndefined();
    expect(parseStrongS3ETag('"not-an-md5"')).toBeUndefined();
  });

  it("verifies single-part and multipart S3 ETag matches against local bytes", async () => {
    const content = new TextEncoder().encode("hello turso obsidian sync!");
    const expectedSingle = `"${await computeS3CompatibleETag(content, null)}"`;
    expect(await doesLocalContentMatchS3ETag(content, expectedSingle)).toBe(
      true
    );

    // 1-byte modification of exact same length must fail
    const modified = new TextEncoder().encode("hello turso obsidian sync?");
    expect(modified.byteLength).toBe(content.byteLength);
    expect(await doesLocalContentMatchS3ETag(modified, expectedSingle)).toBe(
      false
    );

    // Weak ETag must never match
    expect(
      await doesLocalContentMatchS3ETag(content, `W/${expectedSingle}`)
    ).toBe(false);

    // Multipart ETag with 10-byte chunks (26 bytes -> 3 parts)
    const expectedMulti = `"${await computeS3CompatibleETag(content, 3, 10)}"`;
    expect(expectedMulti.endsWith('-3"')).toBe(true);
    expect(
      await doesLocalContentMatchS3ETag(content, expectedMulti, 10)
    ).toBe(true);
    expect(
      await doesLocalContentMatchS3ETag(modified, expectedMulti, 10)
    ).toBe(false);
    // Wrong chunk size mismatch must fail safely
    expect(
      await doesLocalContentMatchS3ETag(content, expectedMulti, 16)
    ).toBe(false);
  });
});
