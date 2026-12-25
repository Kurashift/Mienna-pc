import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Circle,
  Clock,
  Flag,
  Heart,
  ListPlus,
  Play,
  Search,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import {
  chapterCoverUrl,
  clearAllHistory,
  fetchUnifiedHistory,
  getLibrarySourceMode,
  hideHistoryEntries,
  restoreChaptersSnapshot,
  setChapterFlag,
  setChapterGoodDoujin,
  unhideHistoryEntries,
  updateChapterProgress,
  type HistoryGroupMode,
  type LibrarySourceMode,
  type ReadingOverview,
  type UnifiedHistoryEntry,
} from "../api/client";
import { useKeyboardGridNav } from "../hooks/useKeyboardGridNav";
import {
  useReturnAnchor,
  useScrollPersistence,
  type ReturnAnchorSignal,
} from "../hooks/useReturnAnchor";
import type { ShowUndoFn } from "../hooks/useUndoPill";
import { computeChapterProgressUi } from "../reader/readingSession";
import {
  formatShortcutLabel,
  isEditableElement,
  matchesContextMenuShortcut,
  matchesShortcut,
  useShortcuts,
} from "../shortcuts";
import {
  ConfirmDialog,
  ContextMenu,
  getCardContextMenuAnchor,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import { PersonalListPickerModal } from "./PersonalListPickerModal";

interface HistoryViewProps {
  onOpenReader: (chapterId: number, initialPage?: number) => void;
  onOpenWork: (workId: number) => void;
  onNotify: (msg: string) => void;
  onShowUndo: ShowUndoFn;
  refreshSignal: number;
  returnAnchor?: ReturnAnchorSignal | null;
  suspended?: boolean;
  onFocusRail?: () => void;
  enterFocusSignal?: number;
  clearFocusSignal?: number;
  onBackToLibrary?: () => void;
}

function formatTimeOfDay(ms: number): string {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDuration(ms: number): string {
  if (!ms || ms < 60_000) return ms >= 1000 ? "<1 分钟" : "0 分钟";
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = totalMin / 60;
  return `${hours >= 10 ? Math.round(hours) : hours.toFixed(1)} 小时`;
}

function dateGroupLabel(ms: number): string {
  const now = new Date();
  const target = new Date(ms);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const diffDays = Math.round((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (target.getFullYear() === now.getFullYear()) {
    return `${target.getMonth() + 1} 月 ${target.getDate()} 日`;
  }
  return `${target.getFullYear()} 年 ${target.getMonth() + 1} 月 ${target.getDate()} 日`;
}

const HISTORY_GROUP_STORAGE_KEY = "mienna.history.groupBy";

function loadHistoryGroupMode(): HistoryGroupMode {
  try {
    return localStorage.getItem(HISTORY_GROUP_STORAGE_KEY) === "chapter"
      ? "chapter"
      : "work";
  } catch {
    return "work";
  }
}

interface HistoryCacheEntry {
  items: UnifiedHistoryEntry[];
  overview: ReadingOverview | null;
}

const historyCache: {
  sourceMode: LibrarySourceMode;
  byGroup: Partial<Record<HistoryGroupMode, HistoryCacheEntry>>;
} = {
  sourceMode: getLibrarySourceMode(),
  byGroup: {},
};

function readHistoryCache(groupMode: HistoryGroupMode): HistoryCacheEntry | null {
  const mode = getLibrarySourceMode();
  if (historyCache.sourceMode !== mode) {
    historyCache.sourceMode = mode;
    historyCache.byGroup = {};
    return null;
  }
  return historyCache.byGroup[groupMode] ?? null;
}

function writeHistoryCache(
  groupMode: HistoryGroupMode,
  entry: HistoryCacheEntry,
) {
  const mode = getLibrarySourceMode();
  if (historyCache.sourceMode !== mode) {
    historyCache.sourceMode = mode;
    historyCache.byGroup = {};
  }
  historyCache.byGroup[groupMode] = entry;
}

export function HistoryView({
  onOpenReader,
  onOpenWork,
  onNotify,
  onShowUndo,
  refreshSignal,
  returnAnchor = null,
  suspended = false,
  onFocusRail,
  enterFocusSignal = 0,
  clearFocusSignal = 0,
  onBackToLibrary,
}: HistoryViewProps) {
  const { shortcuts } = useShortcuts();
  const scrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [groupMode, setGroupMode] = useState<HistoryGroupMode>(
    loadHistoryGroupMode,
  );
  const initialCache = readHistoryCache(groupMode);
  const [items, setItems] = useState<UnifiedHistoryEntry[]>(
    initialCache?.items ?? [],
  );
  const [overview, setOverview] = useState<ReadingOverview | null>(
    initialCache?.overview ?? null,
  );
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [loading, setLoading] = useState(!initialCache);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [listPickerChapter, setListPickerChapter] = useState<{
    chapterId: number;
    title: string;
  } | null>(null);
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    entry: UnifiedHistoryEntry;
  } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedQuery(queryText.trim()),
      160,
    );
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const updateGroupMode = useCallback((next: HistoryGroupMode) => {
    setGroupMode(next);
    try {
      localStorage.setItem(HISTORY_GROUP_STORAGE_KEY, next);
    } catch {
      // 忽略
    }
  }, []);

  const load = useCallback(async () => {
    const cached = !debouncedQuery ? readHistoryCache(groupMode) : null;
    if (cached) {
      setItems(cached.items);
      setOverview(cached.overview);
      setLoading(false);
    } else {
      setLoading(true);
    }
    try {
      const res = await fetchUnifiedHistory({
        q: debouncedQuery || undefined,
        limit: 200,
        groupBy: groupMode,
      });
      if (!debouncedQuery) {
        writeHistoryCache(groupMode, {
          items: res.items,
          overview: res.overview,
        });
      }
      setItems(res.items);
      setOverview(res.overview);
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, groupMode]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const grouped = useMemo(() => {
    const result: Array<{ label: string; entries: UnifiedHistoryEntry[] }> = [];
    for (const entry of items) {
      const label = dateGroupLabel(entry.read_at);
      const last = result[result.length - 1];
      if (last && last.label === label) {
        last.entries.push(entry);
      } else {
        result.push({ label, entries: [entry] });
      }
    }
    return result;
  }, [items]);

  const flatEntries = useMemo(
    () => grouped.flatMap((g) => g.entries),
    [grouped],
  );
  const entryIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    flatEntries.forEach((e, i) => map.set(e.entry_key, i));
    return map;
  }, [flatEntries]);

  const hasOverlayOpen =
    confirmClearOpen || listPickerChapter !== null || menuState !== null;

  const kbNav = useKeyboardGridNav({
    containerRef: scrollRef,
    itemCount: flatEntries.length,
    shortcuts,
    disabled: suspended || hasOverlayOpen,
    layout: "list",
    resetKey: `${groupMode}-${debouncedQuery}`,
    onBoundaryLeft: onFocusRail,
    enterFocusSignal,
    clearFocusSignal,
    onConfirm: (idx) => {
      const entry = flatEntries[idx];
      if (!entry) return;
      if (entry.chapter) {
        onOpenReader(
          entry.chapter.id,
          entry.chapter.is_read ? 0 : entry.chapter.read_page,
        );
      } else {
        onNotify("该记录来自手机，本机暂无对应文件");
      }
    },
    onShiftConfirm: (idx) => {
      const entry = flatEntries[idx];
      if (!entry) return;
      const wid = entry.chapter?.work_id ?? entry.work_id;
      if (wid) {
        onOpenWork(wid);
      } else {
        onNotify("该记录来自手机，本机暂无对应作品");
      }
    },
  });

  const scrollScopeKey = `history:${getLibrarySourceMode()}:${groupMode}:${debouncedQuery}`;
  useScrollPersistence(scrollRef, scrollScopeKey, flatEntries.length > 0);

  const returnHighlight = useReturnAnchor({
    containerRef: scrollRef,
    signal: returnAnchor,
    ready: flatEntries.length > 0,
    resolveTarget: (sig) => {
      let matched: UnifiedHistoryEntry | undefined;
      if (sig.chapterId != null) {
        matched = flatEntries.find((e) => e.chapter?.id === sig.chapterId);
      }
      if (!matched && sig.workId != null) {
        matched = flatEntries.find(
          (e) => (e.chapter?.work_id ?? e.work_id) === sig.workId,
        );
      }
      if (!matched) return null;
      return {
        highlightKey: matched.entry_key,
        selector: `[data-history-key="${CSS.escape(matched.entry_key)}"]`,
        navIndex: entryIndexMap.get(matched.entry_key),
      };
    },
    onSyncKbFocus: (idx) => kbNav.setFocusedIndex(idx),
  });

  // 历史页快捷键：Ctrl+F 搜索、Q/E 切换「按作品/按篇目」、Tab/Esc 逐层关闭或退回藏库
  useEffect(() => {
    if (suspended) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) {
        if (
          e.key === "Escape" &&
          document.activeElement === searchInputRef.current
        ) {
          e.preventDefault();
          searchInputRef.current?.blur();
        }
        return;
      }
      if (e.key === "Escape" || matchesShortcut(e, shortcuts.goBack)) {
        if (menuState) {
          e.preventDefault();
          setMenuState(null);
          return;
        }
        if (listPickerChapter) {
          e.preventDefault();
          setListPickerChapter(null);
          return;
        }
        if (confirmClearOpen) {
          e.preventDefault();
          setConfirmClearOpen(false);
          return;
        }
        if (onBackToLibrary) {
          e.preventDefault();
          onBackToLibrary();
          return;
        }
      }
      if (hasOverlayOpen) return;

      if (
        matchesContextMenuShortcut(e, shortcuts) &&
        kbNav.activeFocusIndex !== null
      ) {
        const entry = flatEntries[kbNav.activeFocusIndex];
        if (entry) {
          e.preventDefault();
          const anchor = getCardContextMenuAnchor(
            scrollRef.current,
            kbNav.activeFocusIndex,
          );
          setMenuState({ x: anchor.x, y: anchor.y, entry });
        }
        return;
      }

      if (matchesShortcut(e, shortcuts.focusSearch)) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (
        matchesShortcut(e, shortcuts.prevEpisode) ||
        matchesShortcut(e, shortcuts.nextEpisode)
      ) {
        e.preventDefault();
        updateGroupMode(groupMode === "work" ? "chapter" : "work");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    suspended,
    hasOverlayOpen,
    menuState,
    listPickerChapter,
    confirmClearOpen,
    groupMode,
    shortcuts,
    kbNav.activeFocusIndex,
    flatEntries,
    updateGroupMode,
    onBackToLibrary,
  ]);

  const handleHideEntry = async (entry: UnifiedHistoryEntry) => {
    const hideWorkAll =
      groupMode === "work" && entry.chapter && entry.work_id !== undefined;
    const payload = hideWorkAll
      ? {
          work_ids: [entry.work_id!],
          ledger_keys: entry.record_key ? [entry.record_key] : [],
        }
      : {
          chapter_ids: entry.chapter ? [entry.chapter.id] : [],
          ledger_keys: entry.record_key ? [entry.record_key] : [],
        };
    try {
      const res = await hideHistoryEntries(payload);
      void load();
      const hiddenCount = res.hidden || 1;
      const undoChapterIds =
        res.chapter_ids && res.chapter_ids.length > 0
          ? res.chapter_ids
          : entry.chapter
            ? [entry.chapter.id]
            : [];
      const undoLedgerKeys = entry.record_key ? [entry.record_key] : [];
      onShowUndo(`已移除 ${hiddenCount} 条阅读历史`, async () => {
        await unhideHistoryEntries({
          chapter_ids: undoChapterIds,
          ledger_keys: undoLedgerKeys,
        });
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "移除历史失败");
    }
  };

  const buildMenuEntries = (entry: UnifiedHistoryEntry): ContextMenuEntry[] => {
    const ch = entry.chapter;
    if (!ch) {
      return [
        {
          type: "item",
          id: "hide",
          label: "从历史移除",
          icon: Trash2,
          danger: true,
          onSelect: () => void handleHideEntry(entry),
        },
      ];
    }

    return [
      {
        type: "item",
        id: "resume",
        label: "继续阅读",
        icon: Play,
        onSelect: () => onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page),
      },
      {
        type: "item",
        id: "work",
        label: "打开所属作品",
        icon: BookOpen,
        onSelect: () => onOpenWork(ch.work_id),
      },
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "good_doujin",
        label: ch.is_good_doujin ? "移出珍藏" : "标为珍藏",
        icon: Heart,
        iconClassName: ch.is_good_doujin ? "text-good-doujin" : undefined,
        onSelect: () => {
          const prevGood = ch.is_good_doujin;
          void setChapterGoodDoujin(ch.id, !prevGood)
            .then(() => {
              void load();
              onShowUndo(prevGood ? "已移出珍藏" : "已加入珍藏", async () => {
                await restoreChaptersSnapshot([
                  { chapter_id: ch.id, is_good_doujin: prevGood },
                ]);
              });
            })
            .catch(() => {});
        },
      },
      {
        type: "item",
        id: "flag",
        label: ch.is_flagged ? "取消标记" : "添加标记",
        icon: Flag,
        iconClassName: ch.is_flagged ? "text-flag" : undefined,
        onSelect: () => {
          void setChapterFlag(ch.id, !ch.is_flagged)
            .then(() => void load())
            .catch(() => {});
        },
      },
      {
        type: "item",
        id: "personal_list",
        label: "个人清单…",
        icon: ListPlus,
        onSelect: () =>
          setListPickerChapter({ chapterId: ch.id, title: ch.display_title }),
      },
      {
        type: "item",
        id: "read",
        label: ch.is_read ? "标为未读" : "标为已读",
        icon: ch.is_read ? Circle : CheckCircle2,
        onSelect: () => {
          const prevSnap = {
            chapter_id: ch.id,
            restore_read_state: true,
            is_read: ch.is_read,
            read_page: ch.read_page,
            marked_read_at: ch.marked_read_at,
            last_read_at: ch.last_read_at,
          };
          const nextRead = !ch.is_read;
          const targetPage = nextRead ? Math.max(0, ch.page_count - 1) : 0;
          void updateChapterProgress(ch.id, targetPage, { isRead: nextRead })
            .then(() => {
              void load();
              onShowUndo(
                nextRead ? "已标为已读" : "已标为未读",
                async () => {
                  await restoreChaptersSnapshot([prevSnap]);
                },
              );
            })
            .catch(() => {});
        },
      },
      { type: "divider", id: "d2" },
      {
        type: "item",
        id: "hide",
        label: "从历史移除",
        icon: Trash2,
        danger: true,
        onSelect: () => void handleHideEntry(entry),
      },
    ];
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-outline-variant/60 bg-surface-container-lowest/70 px-6 py-3">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="text-base font-semibold text-on-surface">阅读历史</h1>
          {overview && (
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-on-surface-variant">
              <span>{overview.read_work_count} 作品</span>
              <span className="opacity-40">·</span>
              <span>{overview.completed_work_count} 看完</span>
              <span className="opacity-40">·</span>
              <span>{overview.read_chapter_count} 篇</span>
              {overview.total_read_duration_ms >= 60_000 && (
                <>
                  <span className="opacity-40">·</span>
                  <span>{formatDuration(overview.total_read_duration_ms)}</span>
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <div
            className="flex h-8 items-center rounded-full bg-surface-container-high p-0.5 text-[11px]"
            title="切换历史聚合方式（默认按作品对齐手机端）"
          >
            <button
              type="button"
              onClick={() => updateGroupMode("work")}
              className={`h-7 cursor-pointer rounded-full px-2.5 font-medium transition-colors ${
                groupMode === "work"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              按作品
            </button>
            <button
              type="button"
              onClick={() => updateGroupMode("chapter")}
              className={`h-7 cursor-pointer rounded-full px-2.5 font-medium transition-colors ${
                groupMode === "chapter"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              按篇目
            </button>
          </div>

          <div className="relative w-56 max-w-full">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" />
            <input
              ref={searchInputRef}
              type="text"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder={`搜索历史 (${formatShortcutLabel(shortcuts.focusSearch)})`}
              className="h-8 w-full rounded-full bg-surface-container-high pr-7 pl-8 text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:outline-none"
            />
            {queryText && (
              <button
                type="button"
                onClick={() => setQueryText("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {items.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmClearOpen(true)}
              title="清空历史列表（保留永久阅读统计）"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant transition-colors hover:bg-error-container hover:text-on-error-container"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-6">
        {!loading && items.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-on-surface-variant">
            <Clock className="h-7 w-7 opacity-40" />
            <span className="text-xs">暂无阅读记录</span>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-4xl flex-col gap-5">
            {grouped.map((group) => (
              <section key={group.label} className="flex flex-col gap-2">
                <h2 className="px-1 text-xs font-medium text-on-surface-variant">
                  {group.label}
                </h2>
                <div className="flex shrink-0 flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-low">
                  {group.entries.map((entry) => {
                    const ch = entry.chapter;
                    const navIdx = entryIndexMap.get(entry.entry_key) ?? -1;
                    const isKbFocused =
                      navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
                    const returnSeq =
                      returnHighlight?.key === entry.entry_key
                        ? returnHighlight.seq
                        : null;
                    const prog = ch
                      ? computeChapterProgressUi(
                          ch.read_page,
                          ch.page_count,
                          ch.is_read,
                          Boolean(ch.last_read_at),
                        )
                      : null;

                    return (
                      <div
                        key={entry.entry_key}
                        data-history-key={entry.entry_key}
                        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
                        onClick={() => {
                          if (ch) {
                            onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMenuState({
                            x: e.clientX,
                            y: e.clientY,
                            entry,
                          });
                        }}
                        className={`group relative flex shrink-0 items-center gap-4 px-4 py-3 transition-colors ${
                          isKbFocused
                            ? "bg-surface-container-high ring-2 ring-inset ring-primary/80"
                            : ""
                        } ${
                          ch
                            ? "cursor-pointer hover:bg-surface-container-high"
                            : "cursor-default hover:bg-surface-container/70"
                        }`}
                      >
                        {returnSeq !== null && (
                          <span
                            key={`ret-${returnSeq}`}
                            aria-hidden="true"
                            className="animate-return-pulse pointer-events-none absolute inset-0 z-20 rounded"
                          />
                        )}
                        {ch ? (
                          <CoverImage
                            src={chapterCoverUrl(ch.id, ch.cover_version)}
                            alt={entry.chapter_title}
                            className={`h-16 w-11 shrink-0 rounded-md ${
                              ch.is_read ? "opacity-60" : ""
                            }`}
                          />
                        ) : (
                          <div className="flex h-16 w-11 shrink-0 items-center justify-center rounded-md bg-surface-container-high text-on-surface-variant">
                            <Smartphone className="h-4 w-4 opacity-75" />
                          </div>
                        )}

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`truncate text-sm font-medium ${
                                entry.is_read
                                  ? "text-on-surface-variant"
                                  : "text-on-surface"
                              }`}
                            >
                              {entry.chapter_title}
                            </span>
                            {!ch && (
                              <span className="shrink-0 rounded bg-surface-container-highest px-1.5 py-0.5 text-[10px] text-on-surface-variant">
                                来自手机
                              </span>
                            )}
                            {ch?.is_good_doujin && (
                              <Heart
                                className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                                fill="currentColor"
                              />
                            )}
                            {ch?.is_flagged && (
                              <Flag
                                className="h-3.5 w-3.5 shrink-0 text-flag"
                                fill="currentColor"
                              />
                            )}
                          </div>

                          {entry.work_title &&
                            entry.work_title !== entry.chapter_title && (
                              <div className="mt-0.5 truncate text-xs text-on-surface-variant">
                                {entry.work_title}
                              </div>
                            )}

                          <div className="mt-1 flex items-center gap-3 text-[11px] text-on-surface-variant">
                            {prog ? (
                              <span className="font-mono">
                                {prog.readPages} / {prog.totalPages} 页
                              </span>
                            ) : ch ? (
                              <span>第 {ch.read_page + 1} 页</span>
                            ) : null}
                            {entry.is_read && (
                              <span className="text-tertiary">已读</span>
                            )}
                            {entry.read_duration_ms >= 60_000 && (
                              <span className="font-mono opacity-80">
                                {formatDuration(entry.read_duration_ms)}
                              </span>
                            )}
                          </div>

                          {prog && prog.percent > 0 && (
                            <div className="mt-1.5 h-1 max-w-xs overflow-hidden rounded-full bg-surface-container-highest">
                              <div
                                className={`h-full ${
                                  entry.is_read ? "bg-tertiary" : "bg-primary"
                                }`}
                                style={{ width: `${prog.percent}%` }}
                              />
                            </div>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono text-xs text-on-surface-variant">
                            {formatTimeOfDay(entry.read_at)}
                          </span>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleHideEntry(entry);
                            }}
                            title="从历史移除"
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant/60 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-container-highest hover:text-error"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>

      {confirmClearOpen && (
        <ConfirmDialog
          title="清空阅读历史？"
          description="仅从历史列表中隐藏记录，不会影响已读状态与永久阅读统计。"
          confirmLabel="清空"
          danger
          onConfirm={() => {
            setConfirmClearOpen(false);
            void clearAllHistory()
              .then(() => void load())
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "清空失败"),
              );
          }}
          onCancel={() => setConfirmClearOpen(false)}
        />
      )}

      {listPickerChapter && (
        <PersonalListPickerModal
          target={{
            kind: "chapter",
            chapterId: listPickerChapter.chapterId,
            title: listPickerChapter.title,
          }}
          onSaved={() => {
            setListPickerChapter(null);
            void load();
          }}
          onClose={() => setListPickerChapter(null)}
        />
      )}

      {menuState && (
        <ContextMenu
          x={menuState.x}
          y={menuState.y}
          header={menuState.entry.chapter_title}
          entries={buildMenuEntries(menuState.entry)}
          onClose={() => setMenuState(null)}
        />
      )}
    </div>
  );
}
