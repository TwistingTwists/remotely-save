import {
  type DecisionTypeForMixedEntity,
  type Entity,
  type MixedEntity,
  type SyncPlanMeta,
  type SyncPlanType,
  isFolderKey,
  isValidByteSize,
} from "./baseTypes";

export type AbortItemCategory =
  | "phantom_corrupted_prev_sync"
  | "phantom_mtime_only"
  | "real_local_edit"
  | "real_remote_edit"
  | "deletion"
  | "conflict"
  | "new_local"
  | "new_remote"
  | "equal"
  | "only_history"
  | "other";

export interface SyncAbortItemTrace {
  directEqual: boolean;
  localEqPrevMtime: boolean;
  localEqPrevSize: boolean;
  remoteEqPrevMtime: boolean;
  remoteEqPrevSize: boolean;
  hasWeakPrevETag: boolean;
  hasMissingPrevSize: boolean;
}

export interface SyncAbortItem {
  key: string;
  topDir: string;
  ext: string;
  category: AbortItemCategory;
  countsTowardAbort: boolean;
  decision: DecisionTypeForMixedEntity | "";
  decisionBranch: number;
  localSize?: number;
  prevSyncSize?: number;
  remoteSize?: number;
  localMtimeFmt?: string;
  prevSyncCliMtimeFmt?: string;
  prevSyncSvrMtimeFmt?: string;
  remoteMtimeFmt?: string;
  prevSyncEtag?: string;
  remoteEtag?: string;
  trace: SyncAbortItemTrace;
}

export interface SyncAbortReport {
  meta?: SyncPlanMeta;
  allFilesCount: number;
  realModifyDeleteCount: number;
  percent: number;
  threshold: number;
  aborted: boolean;
  countsByCategory: Record<AbortItemCategory, number>;
  countsByFolder: Array<{ folder: string; count: number }>;
  countsByExt: Array<{ ext: string; count: number; weakEtagCount: number }>;
  items: SyncAbortItem[];
}

export interface AnalyzeSyncPlanOverride {
  protectModifyPercentage?: number;
  realModifyDeleteCount?: number;
  allFilesCount?: number;
}

export interface SyncAbortItemFilter {
  onlyAbortItems?: boolean;
  category?: AbortItemCategory | "all";
  folder?: string;
  ext?: string;
  query?: string;
}

const META_KEY = "/$@meta";

const CATEGORY_SORT_ORDER: Record<AbortItemCategory, number> = {
  phantom_corrupted_prev_sync: 0,
  conflict: 1,
  deletion: 2,
  real_local_edit: 3,
  real_remote_edit: 4,
  phantom_mtime_only: 5,
  new_local: 6,
  new_remote: 7,
  other: 8,
  only_history: 9,
  equal: 10,
};

/**
 * Matches `splitFourStepsOnEntityMappings` in `pro/src/sync.ts`:
 * file deletions (`*deleted*`), file modifications (`*modified*`), and
 * active conflicts (`conflict_*` excluding `conflict_created_then_do_nothing`).
 */
const ABORT_COUNTING_DECISIONS: ReadonlySet<DecisionTypeForMixedEntity> =
  new Set([
    "local_is_deleted_thus_also_delete_remote",
    "remote_is_deleted_thus_also_delete_local",
    "local_is_modified_then_push",
    "remote_is_modified_then_pull",
    "conflict_created_then_keep_local",
    "conflict_created_then_keep_remote",
    "conflict_created_then_smart_conflict",
    "conflict_modified_then_keep_local",
    "conflict_modified_then_keep_remote",
    "conflict_modified_then_smart_conflict",
  ]);

const isWeakETag = (etag: string | undefined): boolean =>
  etag !== undefined && /^\s*W\//i.test(etag);

const normalizeStrongETag = (etag: string | undefined): string | undefined => {
  if (etag === undefined) {
    return undefined;
  }
  const trimmed = etag.trim();
  if (trimmed === "" || isWeakETag(trimmed)) {
    return undefined;
  }
  return trimmed.replace(/^"+|"+$/g, "");
};

const getTopDir = (key: string): string => {
  const slashIndex = key.indexOf("/");
  if (slashIndex <= 0) {
    return "(root)";
  }
  return key.slice(0, slashIndex);
};

const getExtension = (key: string): string => {
  const slashIndex = key.lastIndexOf("/");
  const baseName = slashIndex >= 0 ? key.slice(slashIndex + 1) : key;
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return "(no ext)";
  }
  return baseName.slice(dotIndex + 1).toLowerCase();
};

const formatMtimeFallback = (
  fmt: string | undefined,
  ts: number | undefined
): string | undefined => {
  if (fmt !== undefined && fmt !== "") {
    return fmt;
  }
  if (ts !== undefined && Number.isFinite(ts) && ts > 0) {
    return new Date(ts).toISOString();
  }
  return undefined;
};

const getComparableSize = (entity: Entity | undefined): number | undefined => {
  if (entity === undefined) {
    return undefined;
  }
  if (isValidByteSize(entity.sizeEnc)) {
    return entity.sizeEnc;
  }
  return undefined;
};

const getDisplaySize = (entity: Entity | undefined): number | undefined => {
  if (entity === undefined) {
    return undefined;
  }
  if (isValidByteSize(entity.sizeEnc)) {
    return entity.sizeEnc;
  }
  if (isValidByteSize(entity.size)) {
    return entity.size;
  }
  return undefined;
};

const buildTrace = (entry: MixedEntity): SyncAbortItemTrace => {
  const { local, prevSync, remote } = entry;
  const localSizeEnc = getComparableSize(local);
  const prevSizeEnc = getComparableSize(prevSync);
  const remoteSizeEnc = getComparableSize(remote);

  const directEqual =
    local !== undefined &&
    remote !== undefined &&
    local.mtimeCli !== undefined &&
    (local.mtimeCli === remote.mtimeCli ||
      local.mtimeCli === remote.mtimeSvr) &&
    localSizeEnc !== undefined &&
    remoteSizeEnc !== undefined &&
    localSizeEnc === remoteSizeEnc;

  const localEqPrevMtime =
    local !== undefined &&
    prevSync !== undefined &&
    local.mtimeCli !== undefined &&
    prevSync.mtimeCli !== undefined &&
    prevSync.mtimeCli === local.mtimeCli;

  const localEqPrevSize =
    localSizeEnc !== undefined &&
    prevSizeEnc !== undefined &&
    prevSizeEnc === localSizeEnc;

  const remoteEqPrevMtime =
    remote !== undefined &&
    prevSync !== undefined &&
    prevSync.mtimeSvr !== undefined &&
    ((remote.mtimeCli !== undefined && prevSync.mtimeSvr === remote.mtimeCli) ||
      (remote.mtimeSvr !== undefined && prevSync.mtimeSvr === remote.mtimeSvr));

  const remoteEqPrevSize =
    remoteSizeEnc !== undefined &&
    prevSizeEnc !== undefined &&
    prevSizeEnc === remoteSizeEnc;

  const hasWeakPrevETag = isWeakETag(prevSync?.etag);
  const hasMissingPrevSize = prevSync !== undefined && prevSizeEnc === undefined;

  return {
    directEqual,
    localEqPrevMtime,
    localEqPrevSize,
    remoteEqPrevMtime,
    remoteEqPrevSize,
    hasWeakPrevETag,
    hasMissingPrevSize,
  };
};

const classifyItem = (
  entry: MixedEntity,
  trace: SyncAbortItemTrace
): AbortItemCategory => {
  const { local, prevSync, remote, decision } = entry;

  if (decision === "equal") {
    return "equal";
  }
  if (decision === "only_history") {
    return "only_history";
  }
  if (decision === "local_is_created_then_push") {
    return "new_local";
  }
  if (decision === "remote_is_created_then_pull") {
    return "new_remote";
  }
  if (
    decision === "local_is_deleted_thus_also_delete_remote" ||
    decision === "remote_is_deleted_thus_also_delete_local"
  ) {
    return "deletion";
  }

  if (decision === undefined || !ABORT_COUNTING_DECISIONS.has(decision)) {
    return "other";
  }

  const localSizeEnc = getComparableSize(local);
  const remoteSizeEnc = getComparableSize(remote);
  const sameLocalRemoteSize =
    localSizeEnc !== undefined &&
    remoteSizeEnc !== undefined &&
    localSizeEnc === remoteSizeEnc;

  const prevStrongEtag = normalizeStrongETag(prevSync?.etag);
  const remoteStrongEtag = normalizeStrongETag(remote?.etag);
  const remoteEtagChanged =
    prevStrongEtag !== undefined &&
    remoteStrongEtag !== undefined &&
    prevStrongEtag !== remoteStrongEtag;

  const isCorruptedPrevSync =
    prevSync !== undefined &&
    ((trace.hasMissingPrevSize &&
      (sameLocalRemoteSize ||
        trace.localEqPrevMtime ||
        trace.remoteEqPrevMtime)) ||
      (trace.hasWeakPrevETag &&
        sameLocalRemoteSize &&
        (!trace.localEqPrevSize || !trace.remoteEqPrevSize)));

  if (isCorruptedPrevSync) {
    return "phantom_corrupted_prev_sync";
  }

  const isPhantomMtimeOnly =
    local !== undefined &&
    remote !== undefined &&
    prevSync !== undefined &&
    sameLocalRemoteSize &&
    trace.localEqPrevSize &&
    trace.remoteEqPrevSize &&
    !remoteEtagChanged;

  if (isPhantomMtimeOnly) {
    return "phantom_mtime_only";
  }

  if (decision === "local_is_modified_then_push") {
    return "real_local_edit";
  }
  if (decision === "remote_is_modified_then_pull") {
    return "real_remote_edit";
  }

  return "conflict";
};

const createEmptyCategoryCounts = (): Record<AbortItemCategory, number> => ({
  phantom_corrupted_prev_sync: 0,
  phantom_mtime_only: 0,
  real_local_edit: 0,
  real_remote_edit: 0,
  deletion: 0,
  conflict: 0,
  new_local: 0,
  new_remote: 0,
  equal: 0,
  only_history: 0,
  other: 0,
});

export function analyzeSyncPlan(
  mixedEntityMappings: SyncPlanType,
  override?: AnalyzeSyncPlanOverride
): SyncAbortReport {
  const meta = mixedEntityMappings[META_KEY]?.sideNotes;
  const countsByCategory = createEmptyCategoryCounts();
  const folderCounts = new Map<string, number>();
  const extCounts = new Map<string, { count: number; weakEtagCount: number }>();
  const items: SyncAbortItem[] = [];

  let computedAbortCount = 0;

  for (const [key, entry] of Object.entries(mixedEntityMappings)) {
    if (key === META_KEY || isFolderKey(key)) {
      continue;
    }

    const trace = buildTrace(entry);
    const decision = entry.decision ?? "";
    const countsTowardAbort =
      entry.decision !== undefined &&
      ABORT_COUNTING_DECISIONS.has(entry.decision);
    const category = classifyItem(entry, trace);
    const topDir = getTopDir(key);
    const ext = getExtension(key);

    countsByCategory[category] += 1;

    if (countsTowardAbort) {
      computedAbortCount += 1;
      folderCounts.set(topDir, (folderCounts.get(topDir) ?? 0) + 1);
      const extEntry = extCounts.get(ext) ?? { count: 0, weakEtagCount: 0 };
      extEntry.count += 1;
      if (trace.hasWeakPrevETag) {
        extEntry.weakEtagCount += 1;
      }
      extCounts.set(ext, extEntry);
    }

    items.push({
      key,
      topDir,
      ext,
      category,
      countsTowardAbort,
      decision,
      decisionBranch: entry.decisionBranch ?? -1,
      localSize: getDisplaySize(entry.local),
      prevSyncSize: getComparableSize(entry.prevSync),
      remoteSize: getDisplaySize(entry.remote),
      localMtimeFmt: formatMtimeFallback(
        entry.local?.mtimeCliFmt,
        entry.local?.mtimeCli
      ),
      prevSyncCliMtimeFmt: formatMtimeFallback(
        entry.prevSync?.mtimeCliFmt,
        entry.prevSync?.mtimeCli
      ),
      prevSyncSvrMtimeFmt: formatMtimeFallback(
        entry.prevSync?.mtimeSvrFmt,
        entry.prevSync?.mtimeSvr
      ),
      remoteMtimeFmt:
        formatMtimeFallback(
          entry.remote?.mtimeSvrFmt,
          entry.remote?.mtimeSvr
        ) ??
        formatMtimeFallback(entry.remote?.mtimeCliFmt, entry.remote?.mtimeCli),
      prevSyncEtag: entry.prevSync?.etag,
      remoteEtag: entry.remote?.etag,
      trace,
    });
  }

  items.sort((a, b) => {
    if (a.countsTowardAbort !== b.countsTowardAbort) {
      return a.countsTowardAbort ? -1 : 1;
    }
    const orderDiff =
      CATEGORY_SORT_ORDER[a.category] - CATEGORY_SORT_ORDER[b.category];
    if (orderDiff !== 0) {
      return orderDiff;
    }
    return a.key.localeCompare(b.key);
  });

  const countsByFolder = Array.from(folderCounts.entries())
    .map(([folder, count]) => ({ folder, count }))
    .sort((a, b) => b.count - a.count || a.folder.localeCompare(b.folder));

  const countsByExt = Array.from(extCounts.entries())
    .map(([ext, stats]) => ({
      ext,
      count: stats.count,
      weakEtagCount: stats.weakEtagCount,
    }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));

  const allFilesCount = override?.allFilesCount ?? items.length;
  const realModifyDeleteCount =
    override?.realModifyDeleteCount ?? computedAbortCount;
  const threshold =
    override?.protectModifyPercentage ?? meta?.protectModifyPercentage ?? 50;
  const percent =
    allFilesCount > 0
      ? Number(((100 * realModifyDeleteCount) / allFilesCount).toFixed(1))
      : 0;
  const aborted =
    threshold >= 0 &&
    realModifyDeleteCount >= 0 &&
    allFilesCount > 0 &&
    !(threshold === 100 && realModifyDeleteCount === allFilesCount) &&
    realModifyDeleteCount * 100 >= allFilesCount * threshold;

  return {
    meta,
    allFilesCount,
    realModifyDeleteCount,
    percent,
    threshold,
    aborted,
    countsByCategory,
    countsByFolder,
    countsByExt,
    items,
  };
}

export function filterSyncAbortItems(
  items: readonly SyncAbortItem[],
  filter: SyncAbortItemFilter
): SyncAbortItem[] {
  const query = filter.query?.trim().toLowerCase() ?? "";
  const folder =
    filter.folder && filter.folder !== "all" ? filter.folder : undefined;
  const ext = filter.ext && filter.ext !== "all" ? filter.ext : undefined;
  const category =
    filter.category && filter.category !== "all" ? filter.category : undefined;

  return items.filter((item) => {
    if (filter.onlyAbortItems && !item.countsTowardAbort) {
      return false;
    }
    if (category !== undefined && item.category !== category) {
      return false;
    }
    if (folder !== undefined && item.topDir !== folder) {
      return false;
    }
    if (ext !== undefined && item.ext !== ext) {
      return false;
    }
    if (query !== "" && !item.key.toLowerCase().includes(query)) {
      return false;
    }
    return true;
  });
}
