import { useCallback, useEffect, useState } from "react";
import {
  CopyCheck,
  Download,
  FileJson,
  FolderPlus,
  History,
  Languages,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import {
  createCollection,
  deleteCollection,
  exportTranslationsText,
  fetchCollections,
  fetchDuplicates,
  fetchGlobalChapterDisplayMode,
  fetchOpJournal,
  getLibrarySourceMode,
  importTranslationsText,
  mergeDuplicates,
  openTextFileWithDialog,
  readTextFileByPath,
  saveTextWithDialog,
  updateGlobalChapterDisplayMode,
  type ChapterDisplayMode,
  type CollectionItem,
  type DuplicateGroup,
  type GlobalChapterDisplayModeResponse,
  type LibrarySourceMode,
  type OpJournalEntry,
  type TranslationImportReport,
} from "../api/client";

const GLOBAL_DISPLAY_MODE_OPTIONS: ReadonlyArray<{
  id: ChapterDisplayMode;
  label: string;
}> = [
  { id: "translated_only", label: "仅译名" },
  { id: "translated_and_original", label: "译名 + 原名" },
  { id: "original_only", label: "仅原名" },
];

export type ToolTab = "translations" | "duplicates" | "collections" | "journal";

interface LibraryToolsViewProps {
  onOpenImport: () => void;
  onDataChanged: () => void;
  onNotify: (msg: string) => void;
  initialTab?: ToolTab;
  allowedTabs?: ToolTab[];
  embedded?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const toolsCache: {
  sourceMode: LibrarySourceMode;
  duplicates: DuplicateGroup[] | null;
  keepSelection: Record<string, number>;
  collections: CollectionItem[] | null;
  journal: OpJournalEntry[] | null;
} = {
  sourceMode: getLibrarySourceMode(),
  duplicates: null,
  keepSelection: {},
  collections: null,
  journal: null,
};

function ensureToolsCacheMode() {
  const mode = getLibrarySourceMode();
  if (toolsCache.sourceMode !== mode) {
    toolsCache.sourceMode = mode;
    toolsCache.duplicates = null;
    toolsCache.keepSelection = {};
    toolsCache.collections = null;
    toolsCache.journal = null;
  }
}

export function LibraryToolsView({
  onOpenImport,
  onDataChanged,
  onNotify,
  initialTab,
  allowedTabs,
  embedded = false,
}: LibraryToolsViewProps) {
  ensureToolsCacheMode();
  const visibleTabs = allowedTabs ?? [
    "translations",
    "duplicates",
    "collections",
    "journal",
  ];
  const [tab, setTab] = useState<ToolTab>(initialTab ?? visibleTabs[0]);

  useEffect(() => {
    if (initialTab && visibleTabs.includes(initialTab)) {
      setTab(initialTab);
    }
  }, [initialTab]);

  // 译名互通状态
  const [onlyUntranslated, setOnlyUntranslated] = useState(true);
  const [importText, setImportText] = useState("");
  const [importReport, setImportReport] =
    useState<TranslationImportReport | null>(null);
  const [transBusy, setTransBusy] = useState(false);
  const [transDragActive, setTransDragActive] = useState(false);
  const [globalDisplayMode, setGlobalDisplayMode] =
    useState<GlobalChapterDisplayModeResponse | null>(null);
  const [displayModeBusy, setDisplayModeBusy] = useState(false);

  // 重复项状态
  const [duplicates, setDuplicates] = useState<DuplicateGroup[]>(
    () => toolsCache.duplicates ?? [],
  );
  const [keepSelection, setKeepSelection] = useState<Record<string, number>>(
    () => toolsCache.keepSelection,
  );
  const [dupLoading, setDupLoading] = useState(false);

  // 合集与日志
  const [collections, setCollections] = useState<CollectionItem[]>(
    () => toolsCache.collections ?? [],
  );
  const [newColName, setNewColName] = useState("");
  const [journal, setJournal] = useState<OpJournalEntry[]>(
    () => toolsCache.journal ?? [],
  );

  const loadDuplicates = useCallback(async () => {
    ensureToolsCacheMode();
    if (!toolsCache.duplicates) {
      setDupLoading(true);
    }
    try {
      const groups = await fetchDuplicates();
      const defaults: Record<string, number> = {};
      for (const g of groups) {
        defaults[g.group_key] = g.items[0]?.chapter.id ?? 0;
      }
      toolsCache.duplicates = groups;
      toolsCache.keepSelection = defaults;
      setDuplicates(groups);
      setKeepSelection(defaults);
    } finally {
      setDupLoading(false);
    }
  }, []);

  const loadCollections = useCallback(async () => {
    ensureToolsCacheMode();
    const list = await fetchCollections();
    toolsCache.collections = list;
    setCollections(list);
  }, []);

  const loadJournal = useCallback(async () => {
    ensureToolsCacheMode();
    const rows = await fetchOpJournal(60);
    toolsCache.journal = rows;
    setJournal(rows);
  }, []);

  const loadGlobalDisplayMode = useCallback(async () => {
    try {
      const res = await fetchGlobalChapterDisplayMode();
      setGlobalDisplayMode(res);
    } catch {
      // 静默忽略读取失败，避免干扰导入导出主流程
    }
  }, []);

  useEffect(() => {
    if (tab === "translations") void loadGlobalDisplayMode();
    if (tab === "duplicates") void loadDuplicates();
    if (tab === "collections") void loadCollections();
    if (tab === "journal") void loadJournal();
  }, [tab, loadGlobalDisplayMode, loadDuplicates, loadCollections, loadJournal]);

  const handleSetGlobalDisplayMode = useCallback(
    async (mode: ChapterDisplayMode) => {
      setDisplayModeBusy(true);
      try {
        const res = await updateGlobalChapterDisplayMode(mode);
        setGlobalDisplayMode(res);
        onDataChanged();
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "切换篇目标题显示失败");
      } finally {
        setDisplayModeBusy(false);
      }
    },
    [onDataChanged, onNotify],
  );

  const handleExport = async (format: "json" | "csv") => {
    setTransBusy(true);
    try {
      const text = await exportTranslationsText({
        format,
        only_untranslated: onlyUntranslated,
      });
      const suffix = onlyUntranslated ? "untranslated" : "all";
      const saved = await saveTextWithDialog(
        `mienna_translations_${suffix}.${format}`,
        text,
      );
      if (saved) onNotify(`已导出 ${format.toUpperCase()} 译名文件`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "导出失败");
    } finally {
      setTransBusy(false);
    }
  };

  const runTranslationImport = useCallback(
    async (content: string, clearPaste = false) => {
      if (!content.trim()) return;
      setTransBusy(true);
      try {
        const report = await importTranslationsText(content, "auto");
        setImportReport(report);
        if (clearPaste) setImportText("");
        void loadGlobalDisplayMode();
        onDataChanged();
        onNotify(
          `导入完成：更新 ${report.matched_works} 作品、${report.matched_chapters} 篇目`,
        );
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "导入失败");
      } finally {
        setTransBusy(false);
      }
    },
    [loadGlobalDisplayMode, onDataChanged, onNotify],
  );

  // 监听来自 App.tsx 的 Tauri 原生拖放译名文件事件（支持直接把 JSON/CSV/TXT 拖进此卡片导入）
  useEffect(() => {
    if (tab !== "translations") return;
    const onHover = (ev: Event) => {
      setTransDragActive(Boolean((ev as CustomEvent<boolean>).detail));
    };
    const onDropFiles = (ev: Event) => {
      const filePaths = (ev as CustomEvent<string[]>).detail;
      setTransDragActive(false);
      if (!Array.isArray(filePaths) || filePaths.length === 0) return;
      void (async () => {
        setTransBusy(true);
        let totalRows = 0;
        let mergedWorks = 0;
        let mergedChapters = 0;
        let skippedEmpty = 0;
        let skippedRef = 0;
        let unmatched = 0;
        try {
          for (const fp of filePaths) {
            const text = await readTextFileByPath(fp);
            const rep = await importTranslationsText(text, "auto");
            totalRows += rep.total_rows;
            mergedWorks += rep.matched_works;
            mergedChapters += rep.matched_chapters;
            skippedEmpty += rep.skipped_empty;
            skippedRef += rep.skipped_reference;
            unmatched += rep.unmatched;
          }
          setImportReport({
            total_rows: totalRows,
            matched_works: mergedWorks,
            matched_chapters: mergedChapters,
            skipped_empty: skippedEmpty,
            skipped_reference: skippedRef,
            unmatched,
          });
          void loadGlobalDisplayMode();
          onDataChanged();
          onNotify(
            `已拖入导入 ${filePaths.length} 个文件：更新 ${mergedWorks} 作品、${mergedChapters} 篇目`,
          );
        } catch (err) {
          onNotify(err instanceof Error ? err.message : "拖入导入译名失败");
        } finally {
          setTransBusy(false);
        }
      })();
    };
    window.addEventListener("mienna:translation-drag-hover", onHover);
    window.addEventListener("mienna:translation-drop-files", onDropFiles);
    return () => {
      window.removeEventListener("mienna:translation-drag-hover", onHover);
      window.removeEventListener("mienna:translation-drop-files", onDropFiles);
      setTransDragActive(false);
    };
  }, [tab, loadGlobalDisplayMode, onDataChanged, onNotify]);

  const handleImportFromFile = async () => {
    const content = await openTextFileWithDialog();
    if (!content) return;
    await runTranslationImport(content);
  };

  const handleImportFromPaste = async () => {
    if (!importText.trim()) return;
    await runTranslationImport(importText, true);
  };

  const handleTranslationHtmlDrop = (e: React.DragEvent) => {
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) =>
      /\.(json|csv|txt)$/i.test(f.name),
    );
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    setTransDragActive(false);
    void (async () => {
      for (const f of files) {
        const text = await f.text();
        await runTranslationImport(text);
      }
    })();
  };

  const handleMergeGroup = async (group: DuplicateGroup) => {
    const keepId = keepSelection[group.group_key];
    if (!keepId) return;
    const removeIds = group.items
      .map((i) => i.chapter.id)
      .filter((id) => id !== keepId);
    if (removeIds.length === 0) return;

    try {
      const res = await mergeDuplicates(keepId, removeIds);
      onNotify(
        `已合并重复项并保留元数据（${res.trashed_count} 项淘汰文件已进回收站）`,
      );
      onDataChanged();
      void loadDuplicates();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "合并失败");
    }
  };

  const handleCreateCol = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newColName.trim()) return;
    try {
      await createCollection(newColName.trim());
      setNewColName("");
      onDataChanged();
      void loadCollections();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "新建合集失败");
    }
  };

  const handleDeleteCol = async (id: number) => {
    await deleteCollection(id);
    onDataChanged();
    void loadCollections();
  };

  const tabItems = (
    [
      { id: "translations", label: "导入导出译名", icon: Languages },
      { id: "duplicates", label: "重复项合并", icon: CopyCheck },
      { id: "collections", label: "虚拟合集", icon: FolderPlus },
      { id: "journal", label: "事务日志", icon: History },
    ] as const
  ).filter((item) => visibleTabs.includes(item.id));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(!embedded || tabItems.length > 1) && (
        <div
          className={
            embedded
              ? "mb-4 flex items-center justify-between gap-3"
              : "flex h-14 shrink-0 items-center justify-between border-b border-outline-variant/60 bg-surface-container-lowest/70 px-6"
          }
        >
          <div className="flex items-center gap-3">
            {!embedded && (
              <h1 className="text-base font-semibold text-on-surface">
                书库整理
              </h1>
            )}
            {tabItems.length > 1 && (
              <div className="flex items-center gap-1 rounded-full bg-surface-container-high p-0.5">
                {tabItems.map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      tab === id
                        ? "bg-secondary-container text-on-secondary-container"
                        : "text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {!embedded && (
            <button
              type="button"
              onClick={onOpenImport}
              className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary hover:opacity-90"
            >
              <Upload className="h-3.5 w-3.5" />
              导入本地文件
            </button>
          )}
        </div>
      )}

      <div className={embedded ? "min-h-0 flex-1" : "min-h-0 flex-1 overflow-y-auto p-6"}>
        <div className={embedded ? "flex w-full flex-col gap-5" : "mx-auto flex w-full max-w-4xl flex-col gap-5"}>
          {tab === "translations" && (
            <>
              <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-outline-variant/60 bg-surface-container-low px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-medium text-on-surface">
                    篇目标题
                  </h2>
                  {globalDisplayMode?.effective_mode === "mixed" && (
                    <span className="text-xs text-on-surface-variant">
                      部分作品不同
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1 rounded-full bg-surface-container-high p-0.5">
                  {GLOBAL_DISPLAY_MODE_OPTIONS.map((opt) => {
                    const active = globalDisplayMode?.effective_mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={displayModeBusy}
                        onClick={() => void handleSetGlobalDisplayMode(opt.id)}
                        className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                          active
                            ? "bg-secondary-container text-on-secondary-container"
                            : "text-on-surface-variant hover:text-on-surface"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </section>

              <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-sm font-medium text-on-surface">
                    导出译名（Mihon Vienna JSON / UTF-8 CSV 互通）
                  </h2>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-on-surface-variant">
                    <input
                      type="checkbox"
                      checked={onlyUntranslated}
                      onChange={(e) => setOnlyUntranslated(e.target.checked)}
                      className="accent-primary"
                    />
                    <span>仅导出未翻译（附同作者 referenceOnly 参考译名）</span>
                  </label>
                </div>

                <div className="flex flex-wrap gap-2.5">
                  <button
                    type="button"
                    disabled={transBusy}
                    onClick={() => void handleExport("json")}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-50"
                  >
                    <FileJson className="h-3.5 w-3.5" />
                    导出 JSON
                  </button>
                  <button
                    type="button"
                    disabled={transBusy}
                    onClick={() => void handleExport("csv")}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-4 py-2 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出 UTF-8 CSV
                  </button>
                </div>
              </section>

              <section
                data-translation-drop-zone="true"
                onDragOver={(e) => {
                  if (e.dataTransfer?.types?.includes("Files")) {
                    e.preventDefault();
                    setTransDragActive(true);
                  }
                }}
                onDragLeave={() => setTransDragActive(false)}
                onDrop={handleTranslationHtmlDrop}
                className={`rounded-2xl border p-5 transition-colors ${
                  transDragActive
                    ? "border-dashed border-primary bg-primary/8 ring-2 ring-primary/30"
                    : "border-outline-variant/60 bg-surface-container-low"
                }`}
              >
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-sm font-medium text-on-surface">
                    {transDragActive
                      ? "松开即可导入 JSON / CSV 译名文件"
                      : "导入译名（空值与参考行绝不覆盖已有译名）"}
                  </h2>
                  <button
                    type="button"
                    disabled={transBusy}
                    onClick={() => void handleImportFromFile()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-4 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    选择 JSON / CSV 文件
                  </button>
                </div>

                <textarea
                  value={importText}
                  onChange={(e) => setImportText(e.target.value)}
                  rows={6}
                  placeholder="可直接将 JSON / CSV / TXT 文件拖入此卡片导入，或粘贴文本后点击下方导入…"
                  className="w-full rounded-xl border border-dashed border-outline-variant/45 bg-surface-container p-3 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:border-primary/60 focus:outline-none"
                />

                <div className="mt-3 flex items-center justify-between gap-4">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-on-surface-variant">
                    {importReport && (
                      <span>
                        已处理 {importReport.total_rows} 行：更新{" "}
                        <strong className="text-tertiary">
                          {importReport.matched_works}
                        </strong>{" "}
                        作品 /{" "}
                        <strong className="text-tertiary">
                          {importReport.matched_chapters}
                        </strong>{" "}
                        篇目，跳过空值 {importReport.skipped_empty}、参考行{" "}
                        {importReport.skipped_reference}，未匹配{" "}
                        {importReport.unmatched}
                      </span>
                    )}
                    {importReport &&
                      (importReport.matched_works > 0 ||
                        importReport.matched_chapters > 0) &&
                      (globalDisplayMode?.original_only_works ?? 0) > 0 && (
                        <button
                          type="button"
                          disabled={displayModeBusy}
                          onClick={() =>
                            void handleSetGlobalDisplayMode("translated_only")
                          }
                          className="cursor-pointer rounded-full bg-secondary-container px-2.5 py-0.5 text-xs font-medium text-on-secondary-container hover:opacity-90 disabled:opacity-50"
                        >
                          显示译名
                        </button>
                      )}
                  </div>
                  <button
                    type="button"
                    disabled={transBusy || !importText.trim()}
                    onClick={() => void handleImportFromPaste()}
                    className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
                  >
                    导入粘贴内容
                  </button>
                </div>
              </section>
            </>
          )}

          {tab === "duplicates" && (
            <section className="flex flex-col gap-4">
              <div className="flex items-center justify-between">
                <span className="text-xs text-on-surface-variant">
                  发现 {duplicates.length} 组重复候选（合并时保留进度/译名/收藏/标签，淘汰文件移入系统回收站）
                </span>
                <button
                  type="button"
                  disabled={dupLoading}
                  onClick={() => void loadDuplicates()}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs text-on-surface hover:bg-surface-container-highest"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${dupLoading ? "animate-spin" : ""}`}
                  />
                  重新检测
                </button>
              </div>

              {!dupLoading && duplicates.length === 0 ? (
                <div className="rounded-2xl border border-outline-variant/60 bg-surface-container-low py-12 text-center text-xs text-on-surface-variant">
                  书库很干净，未发现重复条目
                </div>
              ) : (
                duplicates.map((group) => (
                  <div
                    key={group.group_key}
                    className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-4"
                  >
                    <div className="mb-3 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                            group.match_type === "exact_hash"
                              ? "bg-primary-container text-on-primary-container"
                              : "bg-surface-container-high text-on-surface-variant"
                          }`}
                        >
                          {group.match_type === "exact_hash"
                            ? "内容指纹完全一致"
                            : "清洗标题高度相似"}
                        </span>
                        <span className="text-xs text-on-surface-variant">
                          {group.items.length} 份副本
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleMergeGroup(group)}
                        className="cursor-pointer rounded-full bg-primary px-3.5 py-1.5 text-xs font-medium text-on-primary hover:opacity-90"
                      >
                        保留选中项并合并
                      </button>
                    </div>

                    <div className="flex flex-col gap-2">
                      {group.items.map((cand) => {
                        const checked =
                          keepSelection[group.group_key] === cand.chapter.id;
                        return (
                          <label
                            key={cand.chapter.id}
                            className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl px-3.5 py-2.5 text-xs transition-colors ${
                              checked
                                ? "bg-secondary-container/40 ring-1 ring-primary"
                                : "bg-surface-container hover:bg-surface-container-high"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <input
                                type="radio"
                                name={group.group_key}
                                checked={checked}
                                onChange={() =>
                                  setKeepSelection((prev) => ({
                                    ...prev,
                                    [group.group_key]: cand.chapter.id,
                                  }))
                                }
                                className="accent-primary"
                              />
                              <div className="min-w-0">
                                <div className="truncate font-medium text-on-surface">
                                  {cand.chapter.display_title}
                                </div>
                                <div className="truncate font-mono text-[11px] text-on-surface-variant">
                                  {cand.chapter.rel_path}
                                </div>
                              </div>
                            </div>

                            <div className="flex shrink-0 items-center gap-2.5 text-[11px] text-on-surface-variant">
                              <span className="uppercase">
                                {cand.chapter.source_type}
                              </span>
                              <span>{formatBytes(cand.chapter.file_size)}</span>
                              {cand.chapter.is_read && (
                                <span className="text-tertiary">已读</span>
                              )}
                              {cand.work_favorite && (
                                <span className="text-primary">收藏</span>
                              )}
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))
              )}
            </section>
          )}

          {tab === "collections" && (
            <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
              <form onSubmit={(e) => void handleCreateCol(e)} className="mb-4 flex gap-2">
                <input
                  type="text"
                  value={newColName}
                  onChange={(e) => setNewColName(e.target.value)}
                  placeholder="新建自定义虚拟合集（不移动磁盘文件）"
                  className="h-9 flex-1 rounded-full bg-surface-container-high px-4 text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={!newColName.trim()}
                  className="flex cursor-pointer items-center gap-1 rounded-full bg-primary px-4 text-xs font-medium text-on-primary disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建
                </button>
              </form>

              {collections.length === 0 ? (
                <div className="py-8 text-center text-xs text-on-surface-variant">
                  暂无虚拟合集
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-outline-variant/40">
                  {collections.map((col) => (
                    <div
                      key={col.id}
                      className="flex items-center justify-between py-3 text-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        <span className="text-sm font-medium text-on-surface">
                          {col.name}
                        </span>
                        <span className="text-on-surface-variant">
                          {col.work_count} 部作品
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteCol(col.id)}
                        title="删除合集（不影响磁盘文件与作品）"
                        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-error-container hover:text-on-error-container"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {tab === "journal" && (
            <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-medium text-on-surface">
                  最近事务操作日志（op_journal）
                </h2>
                <button
                  type="button"
                  onClick={() => void loadJournal()}
                  className="cursor-pointer rounded-full bg-surface-container-high px-3 py-1 text-xs text-on-surface-variant hover:text-on-surface"
                >
                  刷新
                </button>
              </div>

              {journal.length === 0 ? (
                <div className="py-8 text-center text-xs text-on-surface-variant">
                  暂无文件管理事务记录
                </div>
              ) : (
                <div className="flex flex-col divide-y divide-outline-variant/40">
                  {journal.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-center justify-between gap-4 py-2.5 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-medium text-on-surface">
                            #{entry.id} {entry.op_type}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              entry.status === "committed"
                                ? "bg-surface-container-highest text-tertiary"
                                : "bg-error-container/70 text-on-error-container"
                            }`}
                          >
                            {entry.status}
                          </span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-on-surface-variant/80">
                          {entry.error_message || entry.payload_json}
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
                        {new Date(entry.created_at).toLocaleString("zh-CN", {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
