import {
  type DecisionTypeForMixedEntity,
  type SUPPORTED_SERVICES_TYPE,
  type SyncPlanType,
  type SyncTriggerSourceType,
  isFolderKey,
} from "./baseTypes";

export interface SyncRunSummary {
  readonly totalFiles: number;
  readonly uploaded: number;
  readonly createdLocal: number;
  readonly downloaded: number;
  readonly createdRemote: number;
  readonly deletedLocal: number;
  readonly deletedRemote: number;
  readonly equal: number;
  readonly equalByHash: number;
  readonly skipped: number;
}

export const summarizeSyncPlan = (plan: SyncPlanType): SyncRunSummary => {
  let totalFiles = 0;
  let uploaded = 0;
  let createdLocal = 0;
  let downloaded = 0;
  let createdRemote = 0;
  let deletedLocal = 0;
  let deletedRemote = 0;
  let equal = 0;
  let equalByHash = 0;
  let skipped = 0;

  for (const [key, entry] of Object.entries(plan)) {
    if (key === "/$@meta" || isFolderKey(key)) {
      continue;
    }
    totalFiles += 1;
    switch (entry.decision) {
      case "equal":
        equal += 1;
        if (entry.decisionBranch === 41) {
          equalByHash += 1;
        }
        break;
      case "local_is_created_then_push":
        createdLocal += 1;
        break;
      case "local_is_modified_then_push":
      case "conflict_created_then_keep_local":
      case "conflict_modified_then_keep_local":
        uploaded += 1;
        break;
      case "remote_is_created_then_pull":
        createdRemote += 1;
        break;
      case "remote_is_modified_then_pull":
      case "conflict_created_then_keep_remote":
      case "conflict_modified_then_keep_remote":
        downloaded += 1;
        break;
      case "conflict_created_then_smart_conflict":
      case "conflict_modified_then_smart_conflict":
        uploaded += 1;
        break;
      case "local_is_deleted_thus_also_delete_remote":
        deletedRemote += 1;
        break;
      case "remote_is_deleted_thus_also_delete_local":
        deletedLocal += 1;
        break;
      case "local_is_created_too_large_then_do_nothing":
      case "remote_is_created_too_large_then_do_nothing":
      case "conflict_created_then_do_nothing":
      case "only_history":
      default:
        skipped += 1;
        break;
    }
  }

  return {
    totalFiles,
    uploaded,
    createdLocal,
    downloaded,
    createdRemote,
    deletedLocal,
    deletedRemote,
    equal,
    equalByHash,
    skipped,
  };
};

const DECISION_SHORT_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    local_is_created_then_push: "create remote",
    local_is_modified_then_push: "upload",
    remote_is_created_then_pull: "download new",
    remote_is_modified_then_pull: "download",
    local_is_deleted_thus_also_delete_remote: "delete remote",
    remote_is_deleted_thus_also_delete_local: "delete local",
    conflict_created_then_keep_local: "conflict -> upload",
    conflict_modified_then_keep_local: "conflict -> upload",
    conflict_created_then_keep_remote: "conflict -> download",
    conflict_modified_then_keep_remote: "conflict -> download",
    conflict_created_then_smart_conflict: "smart merge",
    conflict_modified_then_smart_conflict: "smart merge",
    equal: "mark synced",
  } satisfies Partial<Record<DecisionTypeForMixedEntity, string>>)
);

const formatDuration = (elapsedMs: number): string => {
  const safe = Math.max(0, elapsedMs);
  if (safe < 1000) {
    return `${Math.round(safe)}ms`;
  }
  return `${(safe / 1000).toFixed(1)}s`;
};

const truncatePath = (filePath: string, maxLen = 48): string => {
  if (filePath.length <= maxLen) {
    return filePath;
  }
  return `…${filePath.slice(-(maxLen - 1))}`;
};

export const formatSyncStageMessage = (
  step: number,
  serviceType: SUPPORTED_SERVICES_TYPE,
  triggerSource: SyncTriggerSourceType
): string => {
  const prefix = triggerSource === "dry" ? "Dry run" : "Remotely Save";
  switch (step) {
    case 0:
      return `${prefix}: starting…`;
    case 1:
      return `${prefix} (1/6): connecting to ${serviceType}…`;
    case 2:
      return `${prefix} (2/6): checking credentials…`;
    case 3:
      return `${prefix} (3/6): listing remote (${serviceType})…`;
    case 4:
      return `${prefix} (4/6): scanning local vault…`;
    case 5:
      return `${prefix} (5/6): reading Turso prevSync…`;
    case 6:
      return `${prefix} (6/6): generating sync plan…`;
    case 7:
      return triggerSource === "dry"
        ? `${prefix}: skipping transfers (dry run)`
        : `${prefix}: syncing files…`;
    default:
      return `${prefix}: finishing…`;
  }
};

export const formatFileProgressMessage = (
  doneCount: number,
  totalCount: number,
  pathName: string,
  decision: string
): string => {
  const label = DECISION_SHORT_LABELS.get(decision) ?? decision;
  const shownDone = Math.min(doneCount + 1, Math.max(totalCount, 1));
  const pct =
    totalCount > 0 ? Math.min(100, Math.round((shownDone * 100) / totalCount)) : 100;
  return `Syncing ${shownDone}/${totalCount} (${pct}%): ${truncatePath(pathName)} [${label}]`;
};

export const formatSyncSummaryLine = (
  summary: SyncRunSummary | undefined,
  elapsedMs: number,
  dryRun: boolean
): string => {
  const dur = formatDuration(elapsedMs);
  const head = dryRun ? `Dry run complete (${dur})` : `Synced (${dur})`;
  if (summary === undefined) {
    return head;
  }

  const parts: string[] = [];
  if (summary.uploaded > 0) {
    parts.push(`${summary.uploaded} uploaded`);
  }
  if (summary.createdLocal > 0) {
    parts.push(`${summary.createdLocal} new pushed`);
  }
  if (summary.downloaded > 0) {
    parts.push(`${summary.downloaded} downloaded`);
  }
  if (summary.createdRemote > 0) {
    parts.push(`${summary.createdRemote} new pulled`);
  }
  if (summary.deletedRemote > 0) {
    parts.push(`${summary.deletedRemote} deleted remote`);
  }
  if (summary.deletedLocal > 0) {
    parts.push(`${summary.deletedLocal} deleted local`);
  }

  if (parts.length === 0) {
    const hashNote =
      summary.equalByHash > 0 ? `, ${summary.equalByHash} hash-verified` : "";
    return `${head}: up to date (${summary.equal} equal${hashNote})`;
  }

  const eqText =
    summary.equalByHash > 0
      ? `${summary.equal} equal (${summary.equalByHash} hash-verified)`
      : `${summary.equal} equal`;
  parts.push(eqText);
  return `${head}: ${parts.join(", ")}`;
};

export const formatStatusBarStage = (
  step: number,
  serviceType: SUPPORTED_SERVICES_TYPE,
  doneCount?: number,
  totalCount?: number
): string => {
  if (doneCount !== undefined && totalCount !== undefined && totalCount > 0) {
    const shown = Math.min(doneCount + 1, totalCount);
    return `Syncing ${shown}/${totalCount}…`;
  }
  switch (step) {
    case 1:
    case 2:
      return `Syncing (${serviceType} auth)…`;
    case 3:
      return `Syncing (listing ${serviceType})…`;
    case 4:
      return "Syncing (scanning vault)…";
    case 5:
      return "Syncing (reading Turso)…";
    case 6:
      return "Syncing (planning)…";
    case 7:
      return "Syncing (transferring)…";
    default:
      return "Syncing…";
  }
};
