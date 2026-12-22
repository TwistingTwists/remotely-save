# Remotely Save (Turso Fork — S3 / R2 Backups)

Desktop-only fork of upstream `remotely-save` (`0.5.25`) focused on reliable **S3 and Cloudflare R2 vault backups** without IndexedDB corruption or silent sync aborts.

The original upstream README is preserved in `README.upstream.md`.

## What Changed

- **Local Turso SQLite replaces IndexedDB (`localforage` removed):** Sync state (`prev_sync_records`, `sync_plans_history`, `profiler_results`, `file_content_history`, metadata) lives in a real WAL-mode SQLite file at `.obsidian/plugins/remotely-save-turso/remotely-save.db` with `NOT NULL` and `CHECK(size_raw >= 0)` / `CHECK(size_enc >= 0)` constraints.
- **Cloudflare R2 / S3 `HeadObject` metadata fix:** Sends `accept-encoding: identity` on S3 requests, falls back to exact uploaded `body.byteLength` and `Upload.done()` strong ETag, and falls back to targeted `ListObjectsV2` whenever `HeadObject` drops `Content-Length` or returns a weak `W/"..."` ETag under edge compression.
- **Seamless S3 bootstrap via ETag / MD5 verification:** On a fresh Turso DB, new machine, or mtime skew (unencrypted S3), local files whose size and single-part MD5 or 5 MiB multipart ETag match S3 resolve as `equal` (`branch 41`) and seed Turso without re-downloading or triggering the >50% abort guard.
- **In-Obsidian Sync-Abort Inspector Modal:** Opens when `protectModifyPercentage` aborts a sync (or via the **Inspect last sync plan / >50% abort** command), grouping files by phantom corrupted `prevSync`, real local/remote edits, deletions, conflicts, and new files, with folder/extension filters and per-file decision traces.
- **Live single-toast progress + sticky Settings search:** Replaces 8 stacked notices with one live-updating progress toast + status bar counter + completion summary, and adds a sticky search bar at the top of Settings.
- **S3 credential migration:** Accepts upstream `obsidian://remotely-save?func=settings&...` URIs, `obsidian://remotely-save-turso?...` URIs, raw S3 JSON, and obfuscated upstream `data.json` in **Import Settings**, normalizing `remotePrefix` and trimming `ignorePaths`.
- **Pure Bun + TypeScript 7 build & onion-layer guardrails:** Replaced `webpack`/`esbuild` with `build.ts` (`Bun.build`) and `bun test`, tightened `EncryptedEntity` boundary types, and added `semguard` rules in `semguard.toml` + `.semguard/rules/`.

## Install via BRAT (Obsidian Desktop: macOS arm64, Linux arm64/x64, Windows x64)

1. Install and enable the **BRAT** community plugin in Obsidian.
2. Open **Settings -> BRAT -> Add Beta plugin** and enter `TwistingTwists/remotely-save`.
3. Disable upstream **Remotely Save** and enable **Remotely Save (Turso)**.
4. On first load, if your platform's native Turso binary (`turso.darwin-arm64.node`, `turso.linux-arm64-gnu.node`, `turso.linux-x64-gnu.node`, or `turso.win32-x64-msvc.node`) is not yet present in `.obsidian/plugins/remotely-save-turso/`, `src/tursoBootstrap.ts` automatically downloads it once from the matching GitHub Release, verifies its SHA-256 digest, saves it locally, and starts immediately (no restart needed). If the binary is already present, startup makes zero network requests.
5. Import your existing S3 credentials under **Settings -> Remotely Save (Turso) -> Import Settings** (accepts upstream `obsidian://remotely-save?func=settings&...` URIs, raw S3 JSON, or obfuscated `data.json`).

## Build from Source

```sh
bun install
bun test
bun run build          # current host platform
bun run build:release  # fetch all 4 Turso 0.8.4 platform binaries & bake all SHA-256 hashes
```

Copy `main.js`, `manifest.json`, `styles.css` (and optionally `turso.darwin-arm64.node`) into `<vault>/.obsidian/plugins/remotely-save-turso/`.
