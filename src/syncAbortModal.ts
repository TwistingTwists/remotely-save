import { type App, Modal, Notice, TFile } from "obsidian";
import {
  type AbortItemCategory,
  type SyncAbortItem,
  type SyncAbortItemFilter,
  type SyncAbortReport,
  filterSyncAbortItems,
} from "./syncAbortAnalyzer";

const CATEGORY_LABELS: Record<AbortItemCategory, string> = {
  phantom_corrupted_prev_sync: "Phantom prevSync",
  phantom_mtime_only: "Mtime Only",
  real_local_edit: "Local Edit",
  real_remote_edit: "Remote Edit",
  deletion: "Deletion",
  conflict: "Conflict",
  new_local: "New Local",
  new_remote: "New Remote",
  equal: "Equal",
  only_history: "Only History",
  other: "Other",
};

const DEFAULT_RENDER_LIMIT = 300;

const formatBytes = (size: number | undefined): string => {
  if (size === undefined) {
    return "—";
  }
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
};

const shortTime = (fmt: string | undefined): string => {
  if (!fmt) {
    return "—";
  }
  return fmt.replace("T", " ").replace(/\.\d{3}Z$/, "Z");
};

interface SummaryCardDef {
  id: string;
  label: string;
  count: number;
  tone: "danger" | "warn" | "info" | "neutral";
  isActive: (filter: SyncAbortItemFilter) => boolean;
  apply: () => Partial<SyncAbortItemFilter>;
}

export class SyncAbortInvestigationModal extends Modal {
  private readonly report: SyncAbortReport;
  private readonly onExportPlan: () => Promise<void>;
  private filter: SyncAbortItemFilter;
  private readonly expandedKeys = new Set<string>();
  private renderLimit = DEFAULT_RENDER_LIMIT;

  private cardsEl?: HTMLElement;
  private searchInputEl?: HTMLInputElement;
  private folderSelectEl?: HTMLSelectElement;
  private extSelectEl?: HTMLSelectElement;
  private resultsCountEl?: HTMLElement;
  private listEl?: HTMLElement;

  constructor(
    app: App,
    report: SyncAbortReport,
    onExportPlan: () => Promise<void>
  ) {
    super(app);
    this.report = report;
    this.onExportPlan = onExportPlan;
    this.filter = {
      onlyAbortItems: report.realModifyDeleteCount > 0,
      category: "all",
      folder: "all",
      ext: "all",
      query: "",
    };
  }

  onOpen() {
    this.modalEl.addClass("rs-abort-modal");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("rs-abort-modal-content");

    this.renderHeader(contentEl);
    this.cardsEl = contentEl.createDiv({ cls: "rs-abort-cards" });
    this.renderRollupStrip(contentEl);
    this.renderToolbar(contentEl);
    this.listEl = contentEl.createDiv({ cls: "rs-abort-list" });
    this.renderFooter(contentEl);

    this.refreshView();
  }

  onClose() {
    this.contentEl.empty();
  }

  private renderHeader(container: HTMLElement) {
    const banner = container.createDiv({
      cls: `rs-abort-banner ${this.report.aborted ? "is-aborted" : "is-ok"}`,
    });

    const topRow = banner.createDiv({ cls: "rs-abort-banner-top" });
    topRow.createEl("h2", {
      cls: "rs-abort-title",
      text: this.report.aborted
        ? "Sync Aborted: Protection Threshold Triggered"
        : "Sync Plan Investigation",
    });

    topRow.createSpan({
      cls: `rs-abort-status-pill ${this.report.aborted ? "is-aborted" : "is-ok"}`,
      text: this.report.aborted ? "ABORTED" : "WITHIN LIMIT",
    });

    banner.createDiv({
      cls: "rs-abort-metric-line",
      text: `${this.report.realModifyDeleteCount} / ${this.report.allFilesCount} files (${this.report.percent}%) vs ${this.report.threshold}% threshold`,
    });

    if (this.report.meta !== undefined) {
      const m = this.report.meta;
      banner.createDiv({
        cls: "rs-abort-meta-line",
        text: `Service: ${m.service} • Direction: ${m.syncDirection} • Conflict: ${m.conflictAction} • Generated: ${shortTime(m.generateTimeFmt)}`,
      });
    }

    const corruptedCount =
      this.report.countsByCategory.phantom_corrupted_prev_sync;
    if (corruptedCount > 0) {
      const callout = container.createDiv({ cls: "rs-abort-callout is-warn" });
      callout.createEl("strong", {
        text: `Diagnostic: ${corruptedCount} file(s) have corrupted prevSync metadata.`,
      });
      callout.createEl("p", {
        text: "Local and remote sizes match, but prevSync is missing sizeEnc and/or recorded a weak ETag (W/...). This causes both local and remote comparisons to fail and look like conflicts. Verify R2/S3 HeadObject handling or reset the local sync cache if needed.",
      });
    }

    const mtimeOnlyCount = this.report.countsByCategory.phantom_mtime_only;
    if (mtimeOnlyCount > 0) {
      const callout = container.createDiv({ cls: "rs-abort-callout is-info" });
      callout.createEl("strong", {
        text: `Note: ${mtimeOnlyCount} file(s) differ only by modified time (mtime) with identical sizes.`,
      });
    }
  }

  private getSummaryCards(): SummaryCardDef[] {
    const c = this.report.countsByCategory;
    return [
      {
        id: "abort",
        label: "Counts Toward Abort",
        count: this.report.realModifyDeleteCount,
        tone: this.report.aborted ? "danger" : "warn",
        isActive: (f) => Boolean(f.onlyAbortItems) && f.category === "all",
        apply: () => ({ onlyAbortItems: true, category: "all" }),
      },
      {
        id: "phantom_corrupted_prev_sync",
        label: "Phantom Corrupted prevSync",
        count: c.phantom_corrupted_prev_sync,
        tone: c.phantom_corrupted_prev_sync > 0 ? "danger" : "neutral",
        isActive: (f) => f.category === "phantom_corrupted_prev_sync",
        apply: () => ({
          onlyAbortItems: false,
          category: "phantom_corrupted_prev_sync",
        }),
      },
      ...(c.phantom_mtime_only > 0
        ? [
            {
              id: "phantom_mtime_only",
              label: "Mtime-Only Changes",
              count: c.phantom_mtime_only,
              tone: "warn" as const,
              isActive: (f: SyncAbortItemFilter) =>
                f.category === "phantom_mtime_only",
              apply: () => ({
                onlyAbortItems: false,
                category: "phantom_mtime_only" as const,
              }),
            },
          ]
        : []),
      {
        id: "real_local_edit",
        label: "Real Local Edits",
        count: c.real_local_edit,
        tone: "info",
        isActive: (f) => f.category === "real_local_edit",
        apply: () => ({ onlyAbortItems: false, category: "real_local_edit" }),
      },
      {
        id: "real_remote_edit",
        label: "Real Remote Edits",
        count: c.real_remote_edit,
        tone: "info",
        isActive: (f) => f.category === "real_remote_edit",
        apply: () => ({ onlyAbortItems: false, category: "real_remote_edit" }),
      },
      {
        id: "deletion",
        label: "Deletions",
        count: c.deletion,
        tone: c.deletion > 0 ? "warn" : "neutral",
        isActive: (f) => f.category === "deletion",
        apply: () => ({ onlyAbortItems: false, category: "deletion" }),
      },
      {
        id: "conflict",
        label: "Conflicts",
        count: c.conflict,
        tone: c.conflict > 0 ? "danger" : "neutral",
        isActive: (f) => f.category === "conflict",
        apply: () => ({ onlyAbortItems: false, category: "conflict" }),
      },
      {
        id: "new_local",
        label: "New Local",
        count: c.new_local,
        tone: "neutral",
        isActive: (f) => f.category === "new_local",
        apply: () => ({ onlyAbortItems: false, category: "new_local" }),
      },
      {
        id: "all",
        label: "All Files",
        count: this.report.allFilesCount,
        tone: "neutral",
        isActive: (f) => !f.onlyAbortItems && f.category === "all",
        apply: () => ({ onlyAbortItems: false, category: "all" }),
      },
    ];
  }

  private renderCards() {
    if (!this.cardsEl) {
      return;
    }
    this.cardsEl.empty();

    for (const card of this.getSummaryCards()) {
      const btn = this.cardsEl.createEl("button", {
        type: "button",
        cls: `rs-abort-card tone-${card.tone}${card.isActive(this.filter) ? " is-active" : ""}`,
      });
      btn.createDiv({ cls: "rs-abort-card-count", text: `${card.count}` });
      btn.createDiv({ cls: "rs-abort-card-label", text: card.label });
      btn.addEventListener("click", () => {
        this.filter = { ...this.filter, ...card.apply() };
        this.renderLimit = DEFAULT_RENDER_LIMIT;
        this.refreshView();
      });
    }
  }

  private renderRollupStrip(container: HTMLElement) {
    if (
      this.report.countsByFolder.length === 0 &&
      this.report.countsByExt.length === 0
    ) {
      return;
    }

    const strip = container.createDiv({ cls: "rs-abort-rollups" });

    if (this.report.countsByFolder.length > 0) {
      const group = strip.createDiv({ cls: "rs-abort-rollup-group" });
      group.createSpan({ cls: "rs-abort-rollup-label", text: "Top folders:" });
      for (const entry of this.report.countsByFolder.slice(0, 5)) {
        const chip = group.createEl("button", {
          type: "button",
          cls: "rs-abort-chip",
          text: `${entry.folder} (${entry.count})`,
        });
        chip.addEventListener("click", () => {
          this.filter.folder = entry.folder;
          if (this.folderSelectEl) {
            this.folderSelectEl.value = entry.folder;
          }
          this.renderLimit = DEFAULT_RENDER_LIMIT;
          this.refreshView();
        });
      }
    }

    if (this.report.countsByExt.length > 0) {
      const group = strip.createDiv({ cls: "rs-abort-rollup-group" });
      group.createSpan({ cls: "rs-abort-rollup-label", text: "Top ext:" });
      for (const entry of this.report.countsByExt.slice(0, 5)) {
        const weakSuffix =
          entry.weakEtagCount > 0 ? `, ${entry.weakEtagCount} W/` : "";
        const extLabel = entry.ext === "(no ext)" ? "(no ext)" : `.${entry.ext}`;
        const chip = group.createEl("button", {
          type: "button",
          cls: "rs-abort-chip",
          text: `${extLabel} (${entry.count}${weakSuffix})`,
        });
        chip.addEventListener("click", () => {
          this.filter.ext = entry.ext;
          if (this.extSelectEl) {
            this.extSelectEl.value = entry.ext;
          }
          this.renderLimit = DEFAULT_RENDER_LIMIT;
          this.refreshView();
        });
      }
    }
  }

  private renderToolbar(container: HTMLElement) {
    const toolbar = container.createDiv({ cls: "rs-abort-toolbar" });

    this.searchInputEl = toolbar.createEl("input", {
      type: "search",
      cls: "rs-abort-search",
      placeholder: "Filter by file path...",
    });
    this.searchInputEl.addEventListener("input", () => {
      this.filter.query = this.searchInputEl?.value ?? "";
      this.renderLimit = DEFAULT_RENDER_LIMIT;
      this.refreshList();
    });

    const folderMap = new Map<string, number>();
    for (const item of this.report.items) {
      folderMap.set(
        item.topDir,
        (folderMap.get(item.topDir) ?? 0) + (item.countsTowardAbort ? 1 : 0)
      );
    }
    const sortedFolders = Array.from(folderMap.entries()).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
    );

    this.folderSelectEl = toolbar.createEl("select", {
      cls: "rs-abort-select dropdown",
    });
    this.folderSelectEl.createEl("option", {
      value: "all",
      text: "All folders",
    });
    for (const [folder, abortCount] of sortedFolders) {
      this.folderSelectEl.createEl("option", {
        value: folder,
        text: abortCount > 0 ? `${folder} (${abortCount})` : folder,
      });
    }
    this.folderSelectEl.addEventListener("change", () => {
      this.filter.folder = this.folderSelectEl?.value ?? "all";
      this.renderLimit = DEFAULT_RENDER_LIMIT;
      this.refreshList();
    });

    const extMap = new Map<string, number>();
    for (const item of this.report.items) {
      extMap.set(
        item.ext,
        (extMap.get(item.ext) ?? 0) + (item.countsTowardAbort ? 1 : 0)
      );
    }
    const sortedExts = Array.from(extMap.entries()).sort(
      (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
    );

    this.extSelectEl = toolbar.createEl("select", {
      cls: "rs-abort-select dropdown",
    });
    this.extSelectEl.createEl("option", {
      value: "all",
      text: "All extensions",
    });
    for (const [ext, abortCount] of sortedExts) {
      const label = ext === "(no ext)" ? ext : `.${ext}`;
      this.extSelectEl.createEl("option", {
        value: ext,
        text: abortCount > 0 ? `${label} (${abortCount})` : label,
      });
    }
    this.extSelectEl.addEventListener("change", () => {
      this.filter.ext = this.extSelectEl?.value ?? "all";
      this.renderLimit = DEFAULT_RENDER_LIMIT;
      this.refreshList();
    });

    const resetBtn = toolbar.createEl("button", {
      type: "button",
      cls: "rs-abort-reset-btn",
      text: "Reset",
    });
    resetBtn.addEventListener("click", () => {
      this.filter = {
        onlyAbortItems: this.report.realModifyDeleteCount > 0,
        category: "all",
        folder: "all",
        ext: "all",
        query: "",
      };
      this.renderLimit = DEFAULT_RENDER_LIMIT;
      if (this.searchInputEl) {
        this.searchInputEl.value = "";
      }
      if (this.folderSelectEl) {
        this.folderSelectEl.value = "all";
      }
      if (this.extSelectEl) {
        this.extSelectEl.value = "all";
      }
      this.refreshView();
    });

    this.resultsCountEl = toolbar.createSpan({ cls: "rs-abort-results-count" });
  }

  private refreshView() {
    this.renderCards();
    this.refreshList();
  }

  private refreshList() {
    if (!this.listEl) {
      return;
    }
    this.listEl.empty();

    const filtered = filterSyncAbortItems(this.report.items, this.filter);
    if (this.resultsCountEl) {
      this.resultsCountEl.setText(
        `Showing ${Math.min(filtered.length, this.renderLimit)} of ${filtered.length} matching (${this.report.items.length} total)`
      );
    }

    if (filtered.length === 0) {
      this.listEl.createDiv({
        cls: "rs-abort-empty",
        text: "No files match the current filter.",
      });
      return;
    }

    const table = this.listEl.createDiv({ cls: "rs-abort-table" });
    const header = table.createDiv({ cls: "rs-abort-row rs-abort-row-header" });
    header.createDiv({ text: "Category" });
    header.createDiv({ text: "Path" });
    header.createDiv({ text: "Decision" });
    header.createDiv({ text: "Size (L / P / R)" });
    header.createDiv({ text: "Mtime (L / R)" });

    const visibleItems = filtered.slice(0, this.renderLimit);
    for (const item of visibleItems) {
      this.renderRow(table, item);
    }

    if (filtered.length > this.renderLimit) {
      const moreWrap = this.listEl.createDiv({ cls: "rs-abort-more-wrap" });
      const showAllBtn = moreWrap.createEl("button", {
        type: "button",
        text: `Show all ${filtered.length} matching files`,
      });
      showAllBtn.addEventListener("click", () => {
        this.renderLimit = filtered.length;
        this.refreshList();
      });
    }
  }

  private renderRow(container: HTMLElement, item: SyncAbortItem) {
    const isExpanded = this.expandedKeys.has(item.key);
    const wrapper = container.createDiv({
      cls: `rs-abort-row-group${isExpanded ? " is-expanded" : ""}`,
    });

    const row = wrapper.createDiv({ cls: "rs-abort-row rs-abort-row-data" });
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");

    const badgeCell = row.createDiv({ cls: "rs-abort-cell-badge" });
    badgeCell.createSpan({
      cls: `rs-abort-badge cat-${item.category}`,
      text: CATEGORY_LABELS[item.category],
    });

    const pathCell = row.createDiv({
      cls: "rs-abort-cell-path",
      text: item.key,
    });
    pathCell.setAttribute("title", item.key);

    const decisionText = item.decision
      ? `${item.decision} (b${item.decisionBranch})`
      : "—";
    const decisionCell = row.createDiv({
      cls: "rs-abort-cell-decision",
      text: decisionText,
    });
    decisionCell.setAttribute("title", decisionText);

    row.createDiv({
      cls: "rs-abort-cell-sizes",
      text: `${formatBytes(item.localSize)} / ${formatBytes(item.prevSyncSize)} / ${formatBytes(item.remoteSize)}`,
    });

    row.createDiv({
      cls: "rs-abort-cell-mtimes",
      text: `${shortTime(item.localMtimeFmt)} / ${shortTime(item.remoteMtimeFmt)}`,
    });

    const toggleExpand = () => {
      if (this.expandedKeys.has(item.key)) {
        this.expandedKeys.delete(item.key);
      } else {
        this.expandedKeys.add(item.key);
      }
      this.refreshList();
    };

    row.addEventListener("click", toggleExpand);
    row.addEventListener("keydown", (evt: KeyboardEvent) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        toggleExpand();
      }
    });

    if (isExpanded) {
      this.renderRowDetails(wrapper, item);
    }
  }

  private renderRowDetails(wrapper: HTMLElement, item: SyncAbortItem) {
    const details = wrapper.createDiv({ cls: "rs-abort-details" });

    const traceRow = details.createDiv({ cls: "rs-abort-trace-flags" });
    const flags: Array<[string, boolean, "good" | "bad"]> = [
      ["directEqual", item.trace.directEqual, "good"],
      ["localEqPrevMtime", item.trace.localEqPrevMtime, "good"],
      ["localEqPrevSize", item.trace.localEqPrevSize, "good"],
      ["remoteEqPrevMtime", item.trace.remoteEqPrevMtime, "good"],
      ["remoteEqPrevSize", item.trace.remoteEqPrevSize, "good"],
      ["hasWeakPrevETag", item.trace.hasWeakPrevETag, "bad"],
      ["hasMissingPrevSize", item.trace.hasMissingPrevSize, "bad"],
    ];

    for (const [name, val, polarity] of flags) {
      const isAlert =
        (polarity === "bad" && val) || (polarity === "good" && !val);
      traceRow.createSpan({
        cls: `rs-abort-flag ${isAlert ? "is-alert" : "is-ok"}`,
        text: `${name}=${String(val)}`,
      });
    }

    const metaGrid = details.createDiv({ cls: "rs-abort-details-grid" });
    const rows: Array<[string, string]> = [
      ["Local mtime", shortTime(item.localMtimeFmt)],
      ["prevSync cli mtime", shortTime(item.prevSyncCliMtimeFmt)],
      ["prevSync svr mtime", shortTime(item.prevSyncSvrMtimeFmt)],
      ["Remote mtime", shortTime(item.remoteMtimeFmt)],
      ["prevSync ETag", item.prevSyncEtag ?? "—"],
      ["Remote ETag", item.remoteEtag ?? "—"],
      [
        "Exact sizes (bytes)",
        `local=${item.localSize ?? "missing"}, prevSync=${item.prevSyncSize ?? "missing"}, remote=${item.remoteSize ?? "missing"}`,
      ],
      [
        "Counts toward abort",
        item.countsTowardAbort ? "yes" : "no",
      ],
    ];

    for (const [label, value] of rows) {
      const kv = metaGrid.createDiv({ cls: "rs-abort-kv" });
      kv.createSpan({ cls: "rs-abort-kv-label", text: `${label}: ` });
      kv.createSpan({ cls: "rs-abort-kv-val", text: value });
    }

    const actions = details.createDiv({ cls: "rs-abort-detail-actions" });
    const localAbstract = this.app.vault.getAbstractFileByPath(item.key);
    if (item.localSize !== undefined && localAbstract instanceof TFile) {
      const openBtn = actions.createEl("button", {
        type: "button",
        cls: "mod-cta",
        text: "Open file",
      });
      openBtn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        const fresh = this.app.vault.getAbstractFileByPath(item.key);
        if (fresh instanceof TFile) {
          void this.app.workspace.getLeaf(false).openFile(fresh);
          this.close();
        } else {
          new Notice(`Local file no longer exists: ${item.key}`);
        }
      });
    } else {
      actions.createSpan({
        cls: "rs-abort-empty",
        text: "Not present locally (cannot open without creating a file).",
      });
    }
  }

  private renderFooter(container: HTMLElement) {
    const footer = container.createDiv({ cls: "rs-abort-footer" });

    const exportBtn = footer.createEl("button", {
      type: "button",
      text: "Export Changing Plan to Vault",
    });
    exportBtn.addEventListener("click", async () => {
      try {
        await this.onExportPlan();
        new Notice("Exported latest changing sync plan to vault.");
      } catch (e) {
        console.error(e);
        new Notice(`Failed to export sync plan: ${e}`);
      }
    });

    const copyBtn = footer.createEl("button", {
      type: "button",
      text: "Copy JSON Report",
    });
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(
          JSON.stringify(this.report, null, 2)
        );
        new Notice("Copied sync abort report JSON to clipboard.");
      } catch (e) {
        console.error(e);
        new Notice(`Failed to copy JSON report: ${e}`);
      }
    });

    const closeBtn = footer.createEl("button", {
      type: "button",
      cls: "mod-cta",
      text: "Close",
    });
    closeBtn.addEventListener("click", () => {
      this.close();
    });
  }
}
