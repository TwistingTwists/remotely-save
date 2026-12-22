import { describe, expect, it } from "bun:test";
import type {
  EncryptedEntity,
  SyncPlanMeta,
  SyncPlanType,
} from "../src/baseTypes";
import {
  analyzeSyncPlan,
  filterSyncAbortItems,
} from "../src/syncAbortAnalyzer";

const makeCorruptedPrevEntity = (
  key: string,
  overrides: Partial<Omit<EncryptedEntity, "sizeEnc">> = {}
): EncryptedEntity => {
  const rawCorrupted: unknown = {
    key,
    keyEnc: key,
    keyRaw: key,
    mtimeCli: 1_700_000_000_000,
    mtimeSvr: 1_700_000_010_000,
    sizeRaw: 0,
    ...overrides,
  };
  // SAFETY: negative boundary test intentionally omits sizeEnc to verify corruption detection.
  return rawCorrupted as EncryptedEntity;
};

const makeEntity = (
  key: string,
  overrides: Partial<EncryptedEntity> = {}
): EncryptedEntity => ({
  key,
  keyEnc: key,
  keyRaw: key,
  size: 100,
  sizeEnc: 100,
  sizeRaw: 100,
  mtimeCli: 1_700_000_000_000,
  mtimeCliFmt: "2023-11-14T22:13:20.000Z",
  mtimeSvr: 1_700_000_010_000,
  mtimeSvrFmt: "2023-11-14T22:13:30.000Z",
  ...overrides,
});

const makeMeta = (overrides: Partial<SyncPlanMeta> = {}): SyncPlanMeta => ({
  version: "20240714 fs version",
  generateTime: 1_700_000_100_000,
  generateTimeFmt: "2023-11-14T22:15:00.000Z",
  service: "s3",
  concurrency: 5,
  hasPassword: false,
  syncConfigDir: false,
  syncBookmarks: false,
  syncUnderscoreItems: false,
  skipSizeLargerThan: -1,
  protectModifyPercentage: 50,
  conflictAction: "keep_newer",
  syncDirection: "bidirectional",
  triggerSource: "manual",
  sizeof: 1024,
  ...overrides,
});

describe("syncAbortAnalyzer", () => {
  it("classifies phantom corrupted prevSync (missing sizeEnc & weak ETag) accurately", () => {
    const corruptedPrev = makeCorruptedPrevEntity("Attachments/photo.PNG", {
      mtimeCliFmt: "2023-11-14T22:13:20.000Z",
      mtimeSvrFmt: "2023-11-14T22:13:30.000Z",
      etag: 'W/"abc123"',
    });

    const plan = {
      "/$@meta": {
        key: "/$@meta",
        sideNotes: makeMeta({ protectModifyPercentage: 50 }),
      },
      "Attachments/": {
        key: "Attachments/",
        local: makeEntity("Attachments/", { size: 0, sizeEnc: 0, sizeRaw: 0 }),
        remote: makeEntity("Attachments/", { size: 0, sizeEnc: 0, sizeRaw: 0 }),
        decision: "folder_existed_both_then_do_nothing",
        decisionBranch: 121,
        change: false,
      },
      "Attachments/photo.PNG": {
        key: "Attachments/photo.PNG",
        local: makeEntity("Attachments/photo.PNG", {
          size: 4096,
          sizeEnc: 4096,
          sizeRaw: 4096,
          mtimeCli: 1_700_000_000_000,
          mtimeSvr: undefined,
        }),
        prevSync: corruptedPrev,
        remote: makeEntity("Attachments/photo.PNG", {
          size: 4096,
          sizeEnc: 4096,
          sizeRaw: 4096,
          mtimeCli: undefined,
          mtimeSvr: 1_700_000_010_000,
          etag: '"abc123"',
        }),
        decision: "conflict_modified_then_keep_local",
        decisionBranch: 16,
        change: true,
      },
    } satisfies SyncPlanType;

    const report = analyzeSyncPlan(plan);
    expect(report.allFilesCount).toBe(1);
    expect(report.realModifyDeleteCount).toBe(1);
    expect(report.percent).toBe(100);
    expect(report.threshold).toBe(50);
    expect(report.aborted).toBe(true);
    expect(report.countsByCategory.phantom_corrupted_prev_sync).toBe(1);

    const item = report.items[0];
    expect(item.key).toBe("Attachments/photo.PNG");
    expect(item.topDir).toBe("Attachments");
    expect(item.ext).toBe("png");
    expect(item.category).toBe("phantom_corrupted_prev_sync");
    expect(item.countsTowardAbort).toBe(true);
    expect(item.localSize).toBe(4096);
    expect(item.prevSyncSize).toBeUndefined();
    expect(item.remoteSize).toBe(4096);
    expect(item.trace).toEqual({
      directEqual: false,
      localEqPrevMtime: true,
      localEqPrevSize: false,
      remoteEqPrevMtime: true,
      remoteEqPrevSize: false,
      hasWeakPrevETag: true,
      hasMissingPrevSize: true,
    });
    expect(report.countsByFolder).toEqual([{ folder: "Attachments", count: 1 }]);
    expect(report.countsByExt).toEqual([
      { ext: "png", count: 1, weakEtagCount: 1 },
    ]);
  });

  it("classifies real edits, mtime-only changes, deletions, conflicts, new files, and equal items", () => {
    const plan = {
      "/$@meta": {
        key: "/$@meta",
        sideNotes: makeMeta({ protectModifyPercentage: 50 }),
      },
      // 1. Real local edit (size changed locally, remote matches prevSync)
      "Notes/edited-local.md": {
        key: "Notes/edited-local.md",
        local: makeEntity("Notes/edited-local.md", {
          sizeEnc: 250,
          mtimeCli: 1_700_000_500_000,
        }),
        prevSync: makeEntity("Notes/edited-local.md", {
          sizeEnc: 200,
          mtimeCli: 1_700_000_000_000,
          mtimeSvr: 1_700_000_010_000,
        }),
        remote: makeEntity("Notes/edited-local.md", {
          sizeEnc: 200,
          mtimeCli: undefined,
          mtimeSvr: 1_700_000_010_000,
        }),
        decision: "local_is_modified_then_push",
        decisionBranch: 10,
        change: true,
      },
      // 2. Real remote edit (size changed remotely)
      "Notes/edited-remote.md": {
        key: "Notes/edited-remote.md",
        local: makeEntity("Notes/edited-remote.md", {
          sizeEnc: 200,
          mtimeCli: 1_700_000_000_000,
        }),
        prevSync: makeEntity("Notes/edited-remote.md", {
          sizeEnc: 200,
          mtimeCli: 1_700_000_000_000,
          mtimeSvr: 1_700_000_010_000,
        }),
        remote: makeEntity("Notes/edited-remote.md", {
          sizeEnc: 310,
          mtimeCli: undefined,
          mtimeSvr: 1_700_000_900_000,
        }),
        decision: "remote_is_modified_then_pull",
        decisionBranch: 9,
        change: true,
      },
      // 3. Phantom mtime-only (same size everywhere, only local mtime changed)
      "Notes/touched.md": {
        key: "Notes/touched.md",
        local: makeEntity("Notes/touched.md", {
          sizeEnc: 200,
          mtimeCli: 1_700_000_800_000,
        }),
        prevSync: makeEntity("Notes/touched.md", {
          sizeEnc: 200,
          mtimeCli: 1_700_000_000_000,
          mtimeSvr: 1_700_000_010_000,
          etag: '"same"',
        }),
        remote: makeEntity("Notes/touched.md", {
          sizeEnc: 200,
          mtimeCli: undefined,
          mtimeSvr: 1_700_000_010_000,
          etag: '"same"',
        }),
        decision: "local_is_modified_then_push",
        decisionBranch: 10,
        change: true,
      },
      // 4. Local deletion
      "Archive/deleted.txt": {
        key: "Archive/deleted.txt",
        prevSync: makeEntity("Archive/deleted.txt", { sizeEnc: 50 }),
        remote: makeEntity("Archive/deleted.txt", { sizeEnc: 50 }),
        decision: "local_is_deleted_thus_also_delete_remote",
        decisionBranch: 4,
        change: true,
      },
      // 5. Real conflict (both sides changed sizes)
      "README": {
        key: "README",
        local: makeEntity("README", {
          sizeEnc: 512,
          mtimeCli: 1_700_000_600_000,
        }),
        prevSync: makeEntity("README", {
          sizeEnc: 400,
          mtimeCli: 1_700_000_000_000,
          mtimeSvr: 1_700_000_010_000,
        }),
        remote: makeEntity("README", {
          sizeEnc: 600,
          mtimeCli: undefined,
          mtimeSvr: 1_700_000_700_000,
        }),
        decision: "conflict_modified_then_keep_remote",
        decisionBranch: 17,
        change: true,
      },
      // 6. New local file (does NOT count toward abort)
      "Inbox/brand-new.md": {
        key: "Inbox/brand-new.md",
        local: makeEntity("Inbox/brand-new.md", { sizeEnc: 120 }),
        decision: "local_is_created_then_push",
        decisionBranch: 6,
        change: true,
      },
      // 7. New remote file (does NOT count toward abort)
      "Inbox/from-phone.md": {
        key: "Inbox/from-phone.md",
        remote: makeEntity("Inbox/from-phone.md", { sizeEnc: 140 }),
        decision: "remote_is_created_then_pull",
        decisionBranch: 3,
        change: true,
      },
      // 8. Equal file (does NOT count toward abort)
      "Notes/unchanged.md": {
        key: "Notes/unchanged.md",
        local: makeEntity("Notes/unchanged.md", {
          sizeEnc: 100,
          mtimeCli: 1_700_000_000_000,
        }),
        prevSync: makeEntity("Notes/unchanged.md", {
          sizeEnc: 100,
          mtimeCli: 1_700_000_000_000,
          mtimeSvr: 1_700_000_010_000,
        }),
        remote: makeEntity("Notes/unchanged.md", {
          sizeEnc: 100,
          mtimeCli: undefined,
          mtimeSvr: 1_700_000_010_000,
        }),
        decision: "equal",
        decisionBranch: 21,
        change: false,
      },
      // 9. Only history (does NOT count toward abort)
      "Archive/gone.md": {
        key: "Archive/gone.md",
        prevSync: makeEntity("Archive/gone.md", { sizeEnc: 80 }),
        decision: "only_history",
        decisionBranch: 1,
        change: false,
      },
      // 10. Too large (other, does NOT count toward abort)
      "Media/huge.mp4": {
        key: "Media/huge.mp4",
        local: makeEntity("Media/huge.mp4", { sizeEnc: 99_999_999 }),
        decision: "local_is_created_too_large_then_do_nothing",
        decisionBranch: 37,
        change: false,
      },
    } satisfies SyncPlanType;

    const report = analyzeSyncPlan(plan);
    expect(report.allFilesCount).toBe(10);
    expect(report.realModifyDeleteCount).toBe(5);
    expect(report.percent).toBe(50);
    expect(report.aborted).toBe(true);

    expect(report.countsByCategory).toEqual({
      phantom_corrupted_prev_sync: 0,
      phantom_mtime_only: 1,
      real_local_edit: 1,
      real_remote_edit: 1,
      deletion: 1,
      conflict: 1,
      new_local: 1,
      new_remote: 1,
      equal: 1,
      only_history: 1,
      other: 1,
    });

    // Folder & extension rollups include only abort-counting files
    expect(report.countsByFolder).toEqual([
      { folder: "Notes", count: 3 },
      { folder: "(root)", count: 1 },
      { folder: "Archive", count: 1 },
    ]);
    expect(report.countsByExt).toEqual([
      { ext: "md", count: 3, weakEtagCount: 0 },
      { ext: "(no ext)", count: 1, weakEtagCount: 0 },
      { ext: "txt", count: 1, weakEtagCount: 0 },
    ]);
  });

  it("supports override counts and 100% threshold non-abort special case", () => {
    const plan = {
      "a.md": {
        key: "a.md",
        local: makeEntity("a.md", { sizeEnc: 200 }),
        prevSync: makeEntity("a.md", { sizeEnc: 100 }),
        remote: makeEntity("a.md", { sizeEnc: 100 }),
        decision: "local_is_modified_then_push",
        decisionBranch: 10,
      },
    } satisfies SyncPlanType;

    const report100 = analyzeSyncPlan(plan, { protectModifyPercentage: 100 });
    expect(report100.percent).toBe(100);
    expect(report100.aborted).toBe(false);

    const overridden = analyzeSyncPlan(plan, {
      protectModifyPercentage: 60,
      realModifyDeleteCount: 25,
      allFilesCount: 100,
    });
    expect(overridden.percent).toBe(25);
    expect(overridden.aborted).toBe(false);
  });

  it("filters items by abort status, category, folder, extension, and query", () => {
    const corruptedPrev = makeCorruptedPrevEntity("Docs/spec.pdf", {
      etag: 'W/"weak-etag"',
    });

    const plan = {
      "Docs/spec.pdf": {
        key: "Docs/spec.pdf",
        local: makeEntity("Docs/spec.pdf", { sizeEnc: 500 }),
        prevSync: corruptedPrev,
        remote: makeEntity("Docs/spec.pdf", {
          sizeEnc: 500,
          mtimeCli: undefined,
        }),
        decision: "conflict_modified_then_keep_local",
        decisionBranch: 16,
      },
      "Docs/draft.md": {
        key: "Docs/draft.md",
        local: makeEntity("Docs/draft.md", { sizeEnc: 300 }),
        prevSync: makeEntity("Docs/draft.md", { sizeEnc: 200 }),
        remote: makeEntity("Docs/draft.md", {
          sizeEnc: 200,
          mtimeCli: undefined,
        }),
        decision: "local_is_modified_then_push",
        decisionBranch: 10,
      },
      "Docs/new-idea.md": {
        key: "Docs/new-idea.md",
        local: makeEntity("Docs/new-idea.md", { sizeEnc: 150 }),
        decision: "local_is_created_then_push",
        decisionBranch: 6,
      },
      "Journal/today.md": {
        key: "Journal/today.md",
        local: makeEntity("Journal/today.md", { sizeEnc: 100 }),
        remote: makeEntity("Journal/today.md", { sizeEnc: 100 }),
        decision: "equal",
        decisionBranch: 2,
      },
    } satisfies SyncPlanType;

    const report = analyzeSyncPlan(plan);

    expect(
      filterSyncAbortItems(report.items, { onlyAbortItems: true }).map(
        (x) => x.key
      )
    ).toEqual(["Docs/spec.pdf", "Docs/draft.md"]);

    expect(
      filterSyncAbortItems(report.items, {
        category: "phantom_corrupted_prev_sync",
      }).map((x) => x.key)
    ).toEqual(["Docs/spec.pdf"]);

    expect(
      filterSyncAbortItems(report.items, { folder: "Docs", ext: "md" }).map(
        (x) => x.key
      )
    ).toEqual(["Docs/draft.md", "Docs/new-idea.md"]);

    expect(
      filterSyncAbortItems(report.items, {
        onlyAbortItems: true,
        folder: "Docs",
        ext: "md",
        query: "DRAFT",
      }).map((x) => x.key)
    ).toEqual(["Docs/draft.md"]);

    expect(
      filterSyncAbortItems(report.items, {
        folder: "all",
        ext: "all",
        category: "all",
        query: "today",
      }).map((x) => x.key)
    ).toEqual(["Journal/today.md"]);
  });
});
