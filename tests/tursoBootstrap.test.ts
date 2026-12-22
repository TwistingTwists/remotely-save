import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import {
  ensureNativeAddonInPluginDir,
  resolveTursoAddonFilename,
} from "../src/tursoBootstrap";

const tempDirs: string[] = [];

const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "turso-bootstrap-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

describe("Turso native addon first-run bootstrap", () => {
  it("maps platform/arch to the expected Turso release asset filename", () => {
    expect(resolveTursoAddonFilename("darwin", "arm64")).toBe(
      "turso.darwin-arm64.node"
    );
    expect(resolveTursoAddonFilename("linux", "x64")).toBe(
      "turso.linux-x64-gnu.node"
    );
    expect(resolveTursoAddonFilename("win32", "x64")).toBe(
      "turso.win32-x64-msvc.node"
    );
  });

  it("skips download when the native addon already exists in pluginDir", async () => {
    const dir = makeTempDir();
    const existing = path.join(dir, "turso.darwin-arm64.node");
    writeFileSync(existing, new Uint8Array([1, 2, 3, 4]));

    let called = false;
    const res = await ensureNativeAddonInPluginDir(dir, {
      platform: "darwin",
      arch: "arm64",
      bootstrap: {
        downloader: async () => {
          called = true;
          return new Uint8Array([9, 9, 9]);
        },
      },
    });

    expect(called).toBe(false);
    expect(res.downloaded).toBe(false);
    expect(res.addonPath).toBe(existing);
    expect(Array.from(readFileSync(existing))).toEqual([1, 2, 3, 4]);
  });

  it("downloads, verifies SHA-256, and writes atomically when addon is missing", async () => {
    const dir = makeTempDir();
    const payload = new TextEncoder().encode("fake-turso-native-binary-bytes");
    const sha = createHash("sha256").update(payload).digest("hex");
    const statuses: string[] = [];
    let requestedUrl = "";

    const res = await ensureNativeAddonInPluginDir(dir, {
      platform: "darwin",
      arch: "arm64",
      onStatus: (m) => statuses.push(m),
      bootstrap: {
        releaseRepo: "TwistingTwists/remotely-save",
        releaseTag: "0.5.25-turso.1",
        expectedSha256Map: { "turso.darwin-arm64.node": sha },
        downloader: async (url, onProgress) => {
          requestedUrl = url;
          onProgress?.(payload.byteLength, payload.byteLength);
          return payload;
        },
      },
    });

    expect(requestedUrl).toBe(
      "https://github.com/TwistingTwists/remotely-save/releases/download/0.5.25-turso.1/turso.darwin-arm64.node"
    );
    expect(res.downloaded).toBe(true);
    expect(existsSync(res.addonPath)).toBe(true);
    expect(Buffer.from(readFileSync(res.addonPath)).equals(Buffer.from(payload))).toBe(true);
    expect(statuses.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects SHA-256 mismatch and leaves no addon file on disk", async () => {
    const dir = makeTempDir();
    const payload = new TextEncoder().encode("corrupted-bytes");

    await expect(
      ensureNativeAddonInPluginDir(dir, {
        platform: "darwin",
        arch: "arm64",
        bootstrap: {
          releaseRepo: "TwistingTwists/remotely-save",
          releaseTag: "0.5.25-turso.1",
          expectedSha256Map: {
            "turso.darwin-arm64.node": "0".repeat(64),
          },
          downloader: async () => payload,
        },
      })
    ).rejects.toThrow(/SHA-256 mismatch/);

    expect(existsSync(path.join(dir, "turso.darwin-arm64.node"))).toBe(false);
  });
});
