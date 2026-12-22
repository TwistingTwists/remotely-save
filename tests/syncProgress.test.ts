import { describe, expect, it } from "bun:test";
import type { SyncPlanType } from "../src/baseTypes";
import {
  formatFileProgressMessage,
  formatStatusBarStage,
  formatSyncStageMessage,
  formatSyncSummaryLine,
  summarizeSyncPlan,
} from "../src/syncProgress";

describe("syncProgress", () => {
  it("summarizes plan counts including hash-verified branch 41 equal files", () => {
    const plan: SyncPlanType = {
      "/$@meta": { key: "/$@meta" },
      "notes/": {
        key: "notes/",
        decision: "folder_existed_both_then_do_nothing",
        decisionBranch: 101,
      },
      "notes/a.md": {
        key: "notes/a.md",
        decision: "equal",
        decisionBranch: 41,
      },
      "notes/b.md": {
        key: "notes/b.md",
        decision: "equal",
        decisionBranch: 21,
      },
      "notes/c.md": {
        key: "notes/c.md",
        decision: "local_is_modified_then_push",
        decisionBranch: 10,
      },
      "notes/d.md": {
        key: "notes/d.md",
        decision: "local_is_created_then_push",
        decisionBranch: 6,
      },
      "notes/e.md": {
        key: "notes/e.md",
        decision: "remote_is_modified_then_pull",
        decisionBranch: 9,
      },
    };

    const summary = summarizeSyncPlan(plan);
    expect(summary).toEqual({
      totalFiles: 5,
      uploaded: 1,
      createdLocal: 1,
      downloaded: 1,
      createdRemote: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      equal: 2,
      equalByHash: 1,
      skipped: 0,
    });

    const line = formatSyncSummaryLine(summary, 1420, false);
    expect(line).toBe(
      "Synced (1.4s): 1 uploaded, 1 new pushed, 1 downloaded, 2 equal (1 hash-verified)"
    );
  });

  it("formats up-to-date summary when no files changed", () => {
    const summary = summarizeSyncPlan({
      "a.md": { key: "a.md", decision: "equal", decisionBranch: 21 },
      "b.md": { key: "b.md", decision: "equal", decisionBranch: 41 },
    });
    expect(formatSyncSummaryLine(summary, 420, false)).toBe(
      "Synced (420ms): up to date (2 equal, 1 hash-verified)"
    );
    expect(formatSyncSummaryLine(summary, 420, true)).toBe(
      "Dry run complete (420ms): up to date (2 equal, 1 hash-verified)"
    );
  });

  it("formats stage messages, per-file progress, and status bar progress", () => {
    expect(formatSyncStageMessage(3, "s3", "manual")).toBe(
      "Remotely Save (3/6): listing remote (s3)…"
    );
    expect(formatSyncStageMessage(5, "s3", "dry")).toBe(
      "Dry run (5/6): reading Turso prevSync…"
    );
    expect(
      formatFileProgressMessage(
        13,
        41,
        "AGENTS.md",
        "local_is_modified_then_push"
      )
    ).toBe("Syncing 14/41 (34%): AGENTS.md [upload]");
    expect(formatStatusBarStage(7, "s3", 13, 41)).toBe("Syncing 14/41…");
  });
});
