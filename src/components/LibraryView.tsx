import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  CheckCircle2,
  Circle,
  Clock,
  Dices,
  Edit3,
  EyeOff,
  Flag,
  FolderOpen,
  FolderPlus,
  Heart,
  LayoutGrid,
  List,
  Play,
  RefreshCw,
  Rows3,
  Search,
  Shuffle,
  Trash2,
  X,
} from "lucide-react";
import {
  fetchWorks,
  patchWork,
  revealInExplorer,
  setWorkFlag,
  setWorkGoodDoujin,
  setWorkHidden,
  setWorkReadState,
  trashWork,
  workCoverUrl,
  type FilterCounts,
  type LibraryRootItem,
  type MarkFilterMode,
  type RandomPickRequest,
  type ReadStatusFilter,
  type SortDirection,
  type TagItem,
  type WorkSort,
  type WorkSummary,
} from "../api/client";
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";

type ShelfDisplayMode = "compact" | "comfortable" | "list";

interface LibraryViewProps {
  roots: LibraryRootItem[];
  scanning: boolean;
  onScanAll: () => void;
  onOpenAddRoot: () => void;
  onOpenWork: (workId: number, markFilter?: MarkFilterMode) => void;
  onOpenReader: (
    chapterId: number,
    initialPage?: number,
    randomScope?: RandomPickRequest,
  ) => void;
  onRandomPick: (scope: RandomPickRequest) => void;
  activeTagFilter: TagItem | null;
  onClearTagFilter: () => void;
  onNotify: (msg: string) => void;
  onLibraryChanged: () => void;
  refreshSignal: number;
}

const DISPLAY_MODE_KEY = "mienna.shelf.displayMode";

const EMPTY_COUNTS: FilterCounts = {
  all: 0,
  remaining: 0,
  in_progress: 0,
  finished: 0,
  good_doujin: 0,
  flagged: 0,
  favorite: 0,
};

const STATUS_TABS: Array<{ id: ReadStatusFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "remaining", label: "剩余" },
  { id: "in_progress", label: "在看" },
  { id: "finished", label: "看完" },
];

const SORT_OPTIONS: Array<{
  id: WorkSort;
  label: string;
  defaultDir: SortDirection;
}> = [
  { id: "last_opened", label: "最近打开", defaultDir: "desc" },
  { id: "last_read", label: "最近在看", defaultDir: "desc" },
  { id: "updated", label: "导入/更新", defaultDir: "desc" },
  { id: "title", label: "标题", defaultDir: "asc" },
  { id: "chapters", label: "篇数", defaultDir: "desc" },
  { id: "finished_at", label: "看完时间", defaultDir: "desc" },
  { id: "good_doujin_at", label: "好本时间", defaultDir: "desc" },
  { id: "flagged_at", label: "标记时间", defaultDir: "desc" },
];

function loadDisplayMode(): ShelfDisplayMode {
  try {
    const raw = localStorage.getItem(DISPLAY_MODE_KEY);
    if (raw === "compact" || raw === "comfortable" || raw === "list") {
      return raw;
    }
  } catch {
    // 忽略
  }
  return "compact";
}

function joinWinPath(rootPath: string, relPath: string): string {
  const cleanRoot = rootPath.replace(/[\\/]+$/, "");
  const cleanRel = relPath.replace(/\//g, "\\");
  return `${cleanRoot}\\${cleanRel}`;
}

export function LibraryView({
  roots,
  scanning,
  onScanAll,
  onOpenAddRoot,
  onOpenWork,
  onOpenReader,
  onRandomPick,
  activeTagFilter,
  onClearTagFilter,
  onNotify,
  onLibraryChanged,
  refreshSignal,
}: LibraryViewProps) {
  const [displayMode, setDisplayMode] =
    useState<ShelfDisplayMode>(loadDisplayMode);
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ReadStatusFilter>("all");
  const [markMode, setMarkMode] = useState<MarkFilterMode>("none");
  const [selectedRootId, setSelectedRootId] = useState<number | undefined>(
    undefined,
  );
  const [sort, setSort] = useState<WorkSort>("title");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");

  const [works, setWorks] = useState<WorkSummary[]>([]);
  const [counts, setCounts] = useState<FilterCounts>(EMPTY_COUNTS);
  const [latestOpenedWorkId, setLatestOpenedWorkId] = useState<number | null>(
    null,
  );
  const [loading, setLoading] = useState(false);

  // 右键菜单、译名弹窗、移入回收站确认弹窗
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    work: WorkSummary;
  } | null>(null);
  const [translatingWork, setTranslatingWork] = useState<WorkSummary | null>(
    null,
  );
  const [trashingWork, setTrashingWork] = useState<WorkSummary | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);

  const rootPathMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const r of roots) map.set(r.id, r.path);
    return map;
  }, [roots]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryText.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const updateDisplayMode = (next: ShelfDisplayMode) => {
    setDisplayMode(next);
    try {
      localStorage.setItem(DISPLAY_MODE_KEY, next);
    } catch {
      // 忽略
    }
  };

  const handleSelectSort = (nextSort: WorkSort) => {
    setSort(nextSort);
    const meta = SORT_OPTIONS.find((o) => o.id === nextSort);
    setSortDir(meta?.defaultDir ?? "desc");
  };

  const currentFilteredRandomScope = useCallback(
    (): RandomPickRequest => ({
      pool: "filtered",
      q: debouncedQuery || undefined,
      status: statusFilter,
      mark_mode: markMode,
      root_id: selectedRootId,
      tag_id: activeTagFilter?.id,
    }),
    [debouncedQuery, statusFilter, markMode, selectedRootId, activeTagFilter],
  );

  const currentGoodDoujinRandomScope = useCallback(
    (): RandomPickRequest => ({
      pool: "good_doujin",
      root_id: selectedRootId,
    }),
    [selectedRootId],
  );

  // 书架快捷键：/ 聚焦搜索，R 普通池随机，G 好本子池随机
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        document.activeElement?.tagName === "INPUT" ||
        document.activeElement?.tagName === "TEXTAREA" ||
        document.activeElement?.tagName === "SELECT"
      ) {
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === "r" || e.key === "R") {
        e.preventDefault();
        onRandomPick(currentFilteredRandomScope());
      } else if (e.key === "g" || e.key === "G") {
        e.preventDefault();
        onRandomPick(currentGoodDoujinRandomScope());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    onRandomPick,
    currentFilteredRandomScope,
    currentGoodDoujinRandomScope,
  ]);

  const loadData = useCallback(async () => {
    if (roots.length === 0) {
      setWorks([]);
      setCounts(EMPTY_COUNTS);
      setLatestOpenedWorkId(null);
      return;
    }

    setLoading(true);
    try {
      const res = await fetchWorks({
        q: debouncedQuery || undefined,
        status: statusFilter,
        mark_mode: markMode,
        root_id: selectedRootId,
        tag_id: activeTagFilter?.id,
        sort,
        sort_dir: sortDir,
        limit: 2000,
      });
      setWorks(res.items);
      setCounts(res.counts);
      setLatestOpenedWorkId(res.latest_opened_work_id);
    } finally {
      setLoading(false);
    }
  }, [
    roots.length,
    debouncedQuery,
    statusFilter,
    markMode,
    selectedRootId,
    activeTagFilter,
    sort,
    sortDir,
  ]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshSignal]);

  const handleCardClick = (work: WorkSummary) => {
    if (markMode !== "none" || !work.is_single_chapter) {
      onOpenWork(work.id, markMode !== "none" ? markMode : undefined);
    } else {
      onOpenReader(
        work.resume_chapter_id,
        undefined,
        currentFilteredRandomScope(),
      );
    }
  };

  const buildWorkContextMenu = (work: WorkSummary): ContextMenuEntry[] => {
    const isFinished = work.read_status === "finished";
    const hasGoodDoujin = work.good_doujin_count > 0;
    const hasFlagged = work.flagged_count > 0;
    const rootPath = rootPathMap.get(work.root_id);

    return [
      {
        type: "item",
        id: "play",
        label: work.last_opened_at ? "继续阅读" : "开始阅读",
        icon: Play,
        onSelect: () =>
          onOpenReader(
            work.resume_chapter_id,
            undefined,
            currentFilteredRandomScope(),
          ),
      },
      {
        type: "item",
        id: "detail",
        label: "打开作品详情",
        icon: BookOpen,
        onSelect: () =>
          onOpenWork(work.id, markMode !== "none" ? markMode : undefined),
      },
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "good_doujin",
        label: hasGoodDoujin ? "移出好本子" : "标为好本子",
        icon: Heart,
        iconClassName: hasGoodDoujin ? "text-good-doujin" : undefined,
        onSelect: () => {
          void setWorkGoodDoujin(work.id, !hasGoodDoujin)
            .then(() => {
              onNotify(hasGoodDoujin ? "已移出好本子" : "已加入好本子");
              void loadData();
            })
            .catch((err) =>
              onNotify(err instanceof Error ? err.message : "操作失败"),
            );
        },
      },
      {
        type: "item",
        id: "flag",
        label: hasFlagged ? "取消标记" : "添加标记",
        icon: Flag,
        iconClassName: hasFlagged ? "text-flag" : undefined,
        onSelect: () => {
          void setWorkFlag(work.id, !hasFlagged)
            .then(() => void loadData())
            .catch((err) =>
              onNotify(err instanceof Error ? err.message : "操作失败"),
            );
        },
      },
      {
        type: "item",
        id: "read_state",
        label: isFinished ? "全部标为未读" : "全部标为已读",
        icon: isFinished ? Circle : CheckCircle2,
        onSelect: () => {
          void setWorkReadState(work.id, !isFinished)
            .then(() => void loadData())
            .catch((err) =>
              onNotify(err instanceof Error ? err.message : "操作失败"),
            );
        },
      },
      { type: "divider", id: "d2" },
      {
        type: "item",
        id: "translate",
        label: "编辑中文译名",
        icon: Edit3,
        onSelect: () => setTranslatingWork(work),
      },
      {
        type: "item",
        id: "reveal",
        label: "在资源管理器中显示",
        icon: FolderOpen,
        disabled: !rootPath,
        onSelect: () => {
          if (rootPath) {
            void revealInExplorer(joinWinPath(rootPath, work.rel_path)).catch(
              (err) =>
                onNotify(err instanceof Error ? err.message : "无法打开目录"),
            );
          }
        },
      },
      {
        type: "item",
        id: "hide",
        label: "从书架隐藏（不动本地文件）",
        icon: EyeOff,
        onSelect: () => {
          void setWorkHidden(work.id, true)
            .then(() => {
              onNotify("已从书架隐藏，可在设置中随时恢复");
              onLibraryChanged();
              void loadData();
            })
            .catch((err) =>
              onNotify(err instanceof Error ? err.message : "隐藏失败"),
            );
        },
      },
      { type: "divider", id: "d3" },
      {
        type: "item",
        id: "trash",
        label: "移入回收站…",
        icon: Trash2,
        danger: true,
        onSelect: () => setTrashingWork(work),
      },
    ];
  };

  if (roots.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
        <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-surface-container-high text-primary">
          <FolderPlus className="h-8 w-8" strokeWidth={1.6} />
        </div>
        <div className="text-center">
          <p className="text-base font-medium text-on-surface">
            还没有本地书库目录
          </p>
          <p className="mt-1 text-xs text-on-surface-variant">
            选择存放漫画或 Mihon Local 本子的目录即可秒建索引
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenAddRoot}
          className="flex cursor-pointer items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-medium text-on-primary transition-opacity hover:opacity-90"
        >
          <FolderPlus className="h-4 w-4" />
          添加书库目录
        </button>
      </div>
    );
  }

  const activeTotal =
    statusFilter === "all"
      ? counts.all
      : statusFilter === "remaining"
        ? counts.remaining
        : statusFilter === "in_progress"
          ? counts.in_progress
          : counts.finished;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Mihon 风格双层清爽顶栏 */}
      <header className="flex shrink-0 flex-col border-b border-outline-variant/50 bg-surface-container-lowest/80">
        {/* 第一行：搜索 + 双随机 + 视图布局 + 扫描 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-5 py-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="relative w-72 max-w-full">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
              <input
                ref={searchInputRef}
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                placeholder="搜索作品、篇目、作者、标签 (/)"
                className="h-9 w-full rounded-full bg-surface-container-high pr-8 pl-9 text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:outline-none"
              />
              {queryText && (
                <button
                  type="button"
                  onClick={() => setQueryText("")}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-on-surface-variant hover:text-on-surface"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {activeTagFilter && (
              <button
                type="button"
                onClick={onClearTagFilter}
                className="flex cursor-pointer items-center gap-1 rounded-full bg-primary-container px-2.5 py-1 text-xs font-medium text-on-primary-container"
              >
                <span>
                  {activeTagFilter.namespace}:{activeTagFilter.name}
                </span>
                <X className="h-3 w-3" />
              </button>
            )}

            {roots.length > 1 && (
              <select
                value={selectedRootId ?? ""}
                onChange={(e) =>
                  setSelectedRootId(
                    e.target.value ? Number(e.target.value) : undefined,
                  )
                }
                className="h-8 rounded-full bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
              >
                <option value="">全部根目录</option>
                {roots.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Mihon 双随机池入口：普通筛选池 (R) + 好本子池 (G) */}
            <button
              type="button"
              onClick={() => onRandomPick(currentFilteredRandomScope())}
              title="按当前筛选池随机开看 (R)"
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
            >
              <Shuffle className="h-3.5 w-3.5" />
              随机
            </button>

            <button
              type="button"
              onClick={() => onRandomPick(currentGoodDoujinRandomScope())}
              title="从「好本子」随机池开看 (G)"
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 text-xs font-medium text-good-doujin transition-colors hover:bg-surface-container-highest"
            >
              <Dices className="h-3.5 w-3.5" />
              好本随机
            </button>

            {/* Mihon 三态封面布局切换 */}
            <div className="flex items-center rounded-full bg-surface-container p-0.5">
              {(
                [
                  { id: "compact", icon: LayoutGrid, title: "紧凑网格" },
                  { id: "comfortable", icon: Rows3, title: "舒适网格" },
                  { id: "list", icon: List, title: "列表模式" },
                ] as const
              ).map(({ id, icon: Icon, title }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => updateDisplayMode(id)}
                  title={title}
                  className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors ${
                    displayMode === id
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={onScanAll}
              disabled={scanning}
              title="重新扫描书库"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>

        {/* 第二行：复刻 Mihon LocalSourceControlBar（全部/剩余/在看/看完 + 好本子/标记 + 排序 + 共 N 部） */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-container-low/80 px-5 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-0.5 rounded-full bg-surface-container p-0.5">
              {STATUS_TABS.map((tab) => {
                const active = statusFilter === tab.id;
                const count = counts[tab.id];
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStatusFilter(tab.id)}
                    className={`flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "bg-secondary-container text-on-secondary-container"
                        : "text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span className="font-mono text-[11px] opacity-75">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 分段标记切换：❤️ 好本子 | 🚩 标记 */}
            <div className="flex items-center gap-0.5 rounded-full bg-surface-container p-0.5">
              <button
                type="button"
                onClick={() =>
                  setMarkMode((m) =>
                    m === "good_doujin" ? "none" : "good_doujin",
                  )
                }
                title="仅看已标「好本子」的作品"
                className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                  markMode === "good_doujin"
                    ? "bg-surface-container-highest text-good-doujin"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <Heart
                  className="h-3.5 w-3.5"
                  fill={markMode === "good_doujin" ? "currentColor" : "none"}
                />
                <span>好本子</span>
                <span className="font-mono text-[11px] opacity-80">
                  {counts.good_doujin}
                </span>
              </button>

              <button
                type="button"
                onClick={() =>
                  setMarkMode((m) => (m === "flagged" ? "none" : "flagged"))
                }
                title="仅看已加「标记」的作品"
                className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                  markMode === "flagged"
                    ? "bg-surface-container-highest text-flag"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <Flag
                  className="h-3.5 w-3.5"
                  fill={markMode === "flagged" ? "currentColor" : "none"}
                />
                <span>标记</span>
                <span className="font-mono text-[11px] opacity-80">
                  {counts.flagged}
                </span>
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* 排序轴 + 升/降序切换 */}
            <div className="flex items-center rounded-full bg-surface-container-high pr-1">
              <select
                value={sort}
                onChange={(e) => handleSelectSort(e.target.value as WorkSort)}
                className="h-7 cursor-pointer rounded-full bg-transparent pr-1 pl-3 text-xs text-on-surface focus:outline-none"
              >
                {SORT_OPTIONS.map((opt) => (
                  <option
                    key={opt.id}
                    value={opt.id}
                    className="bg-surface-container-high text-on-surface"
                  >
                    {opt.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() =>
                  setSortDir((d) => (d === "desc" ? "asc" : "desc"))
                }
                title={sortDir === "desc" ? "当前降序，点击切升序" : "当前升序，点击切降序"}
                className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                {sortDir === "desc" ? (
                  <ArrowDown className="h-3 w-3" />
                ) : (
                  <ArrowUp className="h-3 w-3" />
                )}
              </button>
            </div>

            <span className="font-mono text-xs text-on-surface-variant">
              共 {activeTotal} 部
            </span>
          </div>
        </div>
      </header>

      {/* 主画廊内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {works.length === 0 && !loading ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            当前筛选下没有匹配作品
          </div>
        ) : displayMode === "list" ? (
          <div className="mx-auto flex max-w-5xl flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-xl border border-outline-variant/50 bg-surface-container-low">
            {works.map((work) => {
              const isLatestOpened = work.id === latestOpenedWorkId;
              return (
                <div
                  key={work.id}
                  onClick={() => handleCardClick(work)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({ x: e.clientX, y: e.clientY, work });
                  }}
                  className="group flex h-16 cursor-pointer items-center gap-3.5 px-3.5 transition-colors hover:bg-surface-container-high"
                >
                  <CoverImage
                    src={workCoverUrl(work.id, work.cover_version)}
                    alt={work.display_title}
                    className="h-12 w-8 shrink-0 rounded"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`truncate text-sm font-medium ${
                          work.read_status === "finished"
                            ? "text-on-surface-variant"
                            : "text-on-surface"
                        }`}
                      >
                        {work.display_title}
                      </span>
                      {work.good_doujin_count > 0 && (
                        <Heart
                          className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                          fill="currentColor"
                        />
                      )}
                      {work.flagged_count > 0 && (
                        <Flag
                          className="h-3.5 w-3.5 shrink-0 text-flag"
                          fill="currentColor"
                        />
                      )}
                      {isLatestOpened && (
                        <Clock className="h-3.5 w-3.5 shrink-0 text-primary" />
                      )}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded px-2 py-0.5 font-mono text-xs ${
                      work.read_status === "finished"
                        ? "bg-tertiary/15 text-tertiary"
                        : "bg-surface-container-highest text-on-surface-variant"
                    }`}
                  >
                    {work.read_chapter_count}/{work.chapter_count}
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(164px,1fr))] gap-3">
            {works.map((work) => {
              const isLatestOpened = work.id === latestOpenedWorkId;
              const isFinished = work.read_status === "finished";
              return (
                <article
                  key={work.id}
                  onClick={() => handleCardClick(work)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({ x: e.clientX, y: e.clientY, work });
                  }}
                  className="group relative flex cursor-pointer flex-col"
                >
                  <div className="relative aspect-[2/3] w-full overflow-hidden rounded-md bg-surface-container">
                    <CoverImage
                      src={workCoverUrl(work.id, work.cover_version)}
                      alt={work.display_title}
                      className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
                    />

                    {/* 左上角极简标记徽标（仅当存在好本子/标记时显示） */}
                    {(work.good_doujin_count > 0 || work.flagged_count > 0) && (
                      <div className="absolute top-1.5 left-1.5 flex items-center gap-1 rounded bg-cover-badge-bg px-1.5 py-0.5">
                        {work.good_doujin_count > 0 && (
                          <Heart
                            className="h-3 w-3 text-good-doujin"
                            fill="currentColor"
                          />
                        )}
                        {work.flagged_count > 0 && (
                          <Flag
                            className="h-3 w-3 text-flag"
                            fill="currentColor"
                          />
                        )}
                      </div>
                    )}

                    {/* 右上角 Mihon 同款深半透明「已读/总篇」角标 */}
                    <div
                      className={`absolute top-1.5 right-1.5 rounded bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[11px] font-medium ${
                        isFinished ? "text-tertiary" : "text-cover-badge-fg"
                      }`}
                    >
                      {work.read_chapter_count}/{work.chapter_count}
                    </div>

                    {/* 右下角：最近打开时钟角标 + 悬停继续阅读按钮 */}
                    {isLatestOpened && (
                      <div
                        title="最近打开"
                        className="absolute right-1.5 bottom-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-cover-badge-bg text-cover-badge-fg transition-opacity group-hover:opacity-0"
                      >
                        <Clock className="h-3.5 w-3.5" />
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenReader(
                          work.resume_chapter_id,
                          undefined,
                          currentFilteredRandomScope(),
                        );
                      }}
                      title="继续阅读"
                      className="absolute right-1.5 bottom-1.5 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-primary text-on-primary opacity-0 shadow-md transition-opacity group-hover:opacity-100"
                    >
                      <Play
                        className="h-3.5 w-3.5 translate-x-[1px]"
                        fill="currentColor"
                      />
                    </button>

                    {/* 紧凑网格：Mihon 底部渐变叠标题 */}
                    {displayMode === "compact" && (
                      <div className="mihon-cover-scrim pointer-events-none absolute inset-x-0 bottom-0 px-2 pt-8 pb-2">
                        <h3
                          className="line-clamp-2 text-xs leading-snug font-medium text-cover-badge-fg"
                          title={work.display_title}
                        >
                          {work.display_title}
                        </h3>
                      </div>
                    )}
                  </div>

                  {/* 舒适网格：标题位于封面下方 */}
                  {displayMode === "comfortable" && (
                    <h3
                      className="mt-1.5 line-clamp-2 px-0.5 text-xs leading-snug font-medium text-on-surface"
                      title={work.display_title}
                    >
                      {work.display_title}
                    </h3>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* 书架作品右键上下文菜单 */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          header={contextMenu.work.display_title}
          entries={buildWorkContextMenu(contextMenu.work)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* 右键快速编辑中文译名弹窗 */}
      {translatingWork && (
        <PromptDialog
          title="编辑中文译名"
          placeholder="输入中文译名（留空则回退原始目录/文件名）"
          initialValue={translatingWork.translated_title ?? ""}
          hint={`原名：${translatingWork.original_title}（绝不修改原始磁盘文件名）`}
          onSubmit={(val) => {
            const target = translatingWork;
            setTranslatingWork(null);
            void patchWork(target.id, { translated_title: val })
              .then(() => {
                onNotify("已更新显示译名");
                void loadData();
              })
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "保存失败"),
              );
          }}
          onCancel={() => setTranslatingWork(null)}
        />
      )}

      {/* 移入系统回收站二次确认弹窗 */}
      {trashingWork && (
        <ConfirmDialog
          title="确认移入系统回收站？"
          description="该作品对应的本地文件/目录将被移入 Windows 回收站（可从系统回收站还原），同时从书库索引中移除。"
          detail={
            rootPathMap.get(trashingWork.root_id)
              ? joinWinPath(
                  rootPathMap.get(trashingWork.root_id)!,
                  trashingWork.rel_path,
                )
              : trashingWork.rel_path
          }
          confirmLabel="移入回收站"
          danger
          onConfirm={() => {
            const target = trashingWork;
            setTrashingWork(null);
            void trashWork(target.id)
              .then(() => {
                onNotify(`已将「${target.display_title}」移入系统回收站`);
                onLibraryChanged();
                void loadData();
              })
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "移入回收站失败"),
              );
          }}
          onCancel={() => setTrashingWork(null)}
        />
      )}
    </div>
  );
}
