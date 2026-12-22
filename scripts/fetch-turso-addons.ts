import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const TURSO_VERSION = process.env.TURSO_VERSION || "0.8.4";
const OUT_DIR = path.resolve(".turso-addons");

const PLATFORMS: ReadonlyArray<{ pkg: string; file: string }> = [
  { pkg: "@tursodatabase/database-darwin-arm64", file: "turso.darwin-arm64.node" },
  { pkg: "@tursodatabase/database-linux-arm64-gnu", file: "turso.linux-arm64-gnu.node" },
  { pkg: "@tursodatabase/database-linux-x64-gnu", file: "turso.linux-x64-gnu.node" },
  { pkg: "@tursodatabase/database-win32-x64-msvc", file: "turso.win32-x64-msvc.node" },
];

mkdirSync(OUT_DIR, { recursive: true });

for (const spec of PLATFORMS) {
  const dest = path.join(OUT_DIR, spec.file);
  if (existsSync(dest)) {
    const sha = createHash("sha256").update(readFileSync(dest)).digest("hex");
    console.log(`[cached] ${spec.file} (${(readFileSync(dest).byteLength / 1048576).toFixed(2)} MB, sha256=${sha.slice(0, 12)}…)`);
    continue;
  }

  const localNodeMod = path.join("node_modules", spec.pkg, spec.file);
  if (existsSync(localNodeMod)) {
    const bytes = readFileSync(localNodeMod);
    writeFileSync(dest, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    console.log(`[local]  ${spec.file} (${(bytes.byteLength / 1048576).toFixed(2)} MB, sha256=${sha.slice(0, 12)}…)`);
    continue;
  }

  const metaUrl = `https://registry.npmjs.org/${spec.pkg}/${TURSO_VERSION}`;
  const metaResp = await fetch(metaUrl);
  if (!metaResp.ok) {
    throw new Error(`Failed to fetch npm metadata for ${spec.pkg}@${TURSO_VERSION}: HTTP ${metaResp.status}`);
  }
  const rawMeta: unknown = await metaResp.json();
  let tarballUrl: string | undefined;
  if (
    typeof rawMeta === "object" &&
    rawMeta !== null &&
    "dist" in rawMeta &&
    typeof rawMeta.dist === "object" &&
    rawMeta.dist !== null &&
    "tarball" in rawMeta.dist &&
    typeof rawMeta.dist.tarball === "string"
  ) {
    tarballUrl = rawMeta.dist.tarball;
  }
  if (!tarballUrl) {
    throw new Error(`No tarball URL found for ${spec.pkg}@${TURSO_VERSION}`);
  }

  console.log(`[fetch]  ${spec.pkg}@${TURSO_VERSION}…`);
  const tarResp = await fetch(tarballUrl);
  if (!tarResp.ok) {
    throw new Error(`Failed to download tarball ${tarballUrl}: HTTP ${tarResp.status}`);
  }
  const tarPath = path.join(OUT_DIR, `${spec.file}.tgz`);
  writeFileSync(tarPath, new Uint8Array(await tarResp.arrayBuffer()));

  const extractDir = path.join(OUT_DIR, `extract-${spec.file}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });

  const proc = Bun.spawnSync(["tar", "-xzf", tarPath, "-C", extractDir]);
  if (proc.exitCode !== 0) {
    throw new Error(`tar extraction failed for ${spec.file}: ${proc.stderr.toString()}`);
  }

  const extractedAddon = path.join(extractDir, "package", spec.file);
  if (!existsSync(extractedAddon)) {
    throw new Error(`Expected ${extractedAddon} inside ${tarballUrl}`);
  }
  const bytes = readFileSync(extractedAddon);
  writeFileSync(dest, bytes);
  rmSync(tarPath, { force: true });
  rmSync(extractDir, { recursive: true, force: true });

  const sha = createHash("sha256").update(bytes).digest("hex");
  console.log(`[ready]  ${spec.file} (${(bytes.byteLength / 1048576).toFixed(2)} MB, sha256=${sha.slice(0, 12)}…)`);
}
