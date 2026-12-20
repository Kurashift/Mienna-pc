import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  BookmarkPlus,
  CheckCircle2,
  Circle,
  Clock,
  Cloud,
  Dices,
  Edit3,
  Flag,
  FolderOpen,
  FolderPlus,
  Heart,
  LayoutGrid,
  List,
  Play,
  Plus,
  RefreshCw,
  Rows3,
  Search,
  Shuffle,
  Tags,
  Trash2,
  X,
} from "lucide-react";
import {
  createCollection,
  deleteCollection,
  fetchCollections,
  fetchPersonalLists,
  fetchWorks,
  patchWork,
  revealInExplorer,
  setWorkReadState,
  trashWork,
  updateCollection,
  workCoverUrl,
  type CollectionItem,
  type FilterCounts,
  type LibraryRootItem,
  type MarkFilterMode,
  type PersonalListSummary,
  type RandomPickRequest,
  type ReadStatusFilter,
  type SortDirection,
  type TagItem,
  type WorkSort,
  type WorkSummary,
} from "../api/client";
import { CategoryPickerModal } from "./CategoryPickerModal";
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import {
  formatShortcutLabel,
  matchesShortcut,
  useShortcuts,
} from "../shortcuts";

type ShelfDisplayMode = "compact" | "comfortable" | "list";

export interface ShelfFilterState {
  queryText: string;
  statusFilter: ReadStatusFilter;
  markMode: MarkFilterMode;
  selectedRootId: number | undefined;
  selectedCategoryId: number | undefined;
  selectedPersonalListId: number | undefined;
  sort: WorkSort;
  sortDir: SortDirection;
}

export interface SyncIndicatorState {
  status: "off" | "active" | "syncing" | "pending" | "error";
  label: string;
}

interface LibraryViewProps {
  roots: LibraryRootItem[];
  scanning: boolean;
  filter: ShelfFilterState;
  onChangeFilter: (
    updater: (prev: ShelfFilterState) => ShelfFilterState,
  ) => void;
  syncIndicator: SyncIndicatorState;
  onOpenSyncSettings: () => void;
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
  filter,
  onChangeFilter,
  syncIndicator,
  onOpenSyncSettings,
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
  const [debouncedQuery, setDebouncedQuery] = useState(
    filter.queryText.trim(),
  );

  const {
    queryText,
    statusFilter,
    markMode,
    selectedRootId,
    selectedCategoryId,
    selectedPersonalListId,
    sort,
    sortDir,
  } = filter;

  const setQueryText = useCallback(
    (next: string) =>
      onChangeFilter((prev) => ({ ...prev, queryText: next })),
    [onChangeFilter],
  );
  const setStatusFilter = useCallback(
    (next: ReadStatusFilter) =>
      onChangeFilter((prev) => ({ ...prev, statusFilter: next })),
    [onChangeFilter],
  );
  const setMarkMode = useCallback(
    (updater: (m: MarkFilterMode) => MarkFilterMode) =>
      onChangeFilter((prev) => ({
        ...prev,
        markMode: updater(prev.markMode),
      })),
    [onChangeFilter],
  );
  const setSelectedRootId = useCallback(
    (next: number | undefined) =>
      onChangeFilter((prev) => ({ ...prev, selectedRootId: next })),
    [onChangeFilter],
  );
  const setSelectedCategoryId = useCallback(
    (next: number | undefined) =>
      onChangeFilter((prev) => ({ ...prev, selectedCategoryId: next })),
    [onChangeFilter],
  );
  const setSelectedPersonalListId = useCallback(
    (next: number | undefined) =>
      onChangeFilter((prev) => ({ ...prev, selectedPersonalListId: next })),
    [onChangeFilter],
  );
  const setSortDir = useCallback(
    (updater: (d: SortDirection) => SortDirection) =>
      onChangeFilter((prev) => ({ ...prev, sortDir: updater(prev.sortDir) })),
    [onChangeFilter],
  );

  const [categories, setCategories] = useState<CollectionItem[]>([]);
  const [personalLists, setPersonalLists] = useState<PersonalListSummary[]>([]);
  const [works, setWorks] = useState<WorkSummary[]>([]);
  const [counts, setCounts] = useState<FilterCounts>(EMPTY_COUNTS);
  const [latestOpenedWorkId, setLatestOpenedWorkId] = useState<number | null>(
    null,
  );
  const [loading, setLoading] = useState(false);

  // 作者右键菜单、分类 Tab 右键菜单、弹窗
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    work: WorkSummary;
  } | null>(null);
  const [categoryMenu, setCategoryMenu] = useState<{
    x: number;
    y: number;
    category: CollectionItem;
  } | null>(null);
  const [categoryPickerWork, setCategoryPickerWork] =
    useState<WorkSummary | null>(null);
  const [personalListPickerWork, setPersonalListPickerWork] =
    useState<WorkSummary | null>(null);
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [renamingCategory, setRenamingCategory] =
    useState<CollectionItem | null>(null);
  const [translatingWork, setTranslatingWork] = useState<WorkSummary | null>(
    null,
  );
  const [trashingWork, setTrashingWork] = useState<WorkSummary | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const { shortcuts } = useShortcuts();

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
    const meta = SORT_OPTIONS.find((o) => o.id === nextSort);
    onChangeFilter((prev) => ({
      ...prev,
      sort: nextSort,
      sortDir: meta?.defaultDir ?? "desc",
    }));
  };

  const loadCategories = useCallback(async () => {
    try {
      const [list, pls] = await Promise.all([
        fetchCollections(),
        fetchPersonalLists().catch(() => [] as PersonalListSummary[]),
      ]);
      setCategories(list);
      setPersonalLists(pls);
      onChangeFilter((curr) => {
        const nextCat =
          curr.selectedCategoryId !== undefined &&
          !list.some((c) => c.id === curr.selectedCategoryId)
            ? undefined
            : curr.selectedCategoryId;
        const nextPl =
          curr.selectedPersonalListId !== undefined &&
          !pls.some((p) => p.id === curr.selectedPersonalListId)
            ? undefined
            : curr.selectedPersonalListId;
        if (
          nextCat === curr.selectedCategoryId &&
          nextPl === curr.selectedPersonalListId
        ) {
          return curr;
        }
        return {
          ...curr,
          selectedCategoryId: nextCat,
          selectedPersonalListId: nextPl,
        };
      });
    } catch {
      // 忽略
    }
  }, [onChangeFilter]);

  useEffect(() => {
    void loadCategories();
  }, [loadCategories, refreshSignal]);

  const currentFilteredRandomScope = useCallback(
    (anchorWorkId?: number): RandomPickRequest => ({
      pool: "filtered",
      q: debouncedQuery || undefined,
      status: statusFilter,
      mark_mode: markMode,
      root_id: selectedRootId,
      collection_id: selectedCategoryId,
      personal_list_id: selectedPersonalListId,
      tag_id: activeTagFilter?.id,
      ...(anchorWorkId !== undefined ? { anchor_work_id: anchorWorkId } : {}),
    }),
    [
      debouncedQuery,
      statusFilter,
      markMode,
      selectedRootId,
      selectedCategoryId,
      selectedPersonalListId,
      activeTagFilter,
    ],
  );

  const currentGoodDoujinRandomScope = useCallback(
    (): RandomPickRequest => ({
      pool: "good_doujin",
      root_id: selectedRootId,
    }),
    [selectedRootId],
  );

  // 书架快捷键（与设置中的自定义绑定实时同步）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        document.activeElement?.tagName === "INPUT" ||
        document.activeElement?.tagName === "TEXTAREA" ||
        document.activeElement?.tagName === "SELECT"
      ) {
        return;
      }
      if (matchesShortcut(e, shortcuts.focusSearch)) {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (matchesShortcut(e, shortcuts.randomFiltered)) {
        e.preventDefault();
        onRandomPick(currentFilteredRandomScope());
      } else if (matchesShortcut(e, shortcuts.randomGoodDoujin)) {
        e.preventDefault();
        onRandomPick(currentGoodDoujinRandomScope());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    shortcuts,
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
        collection_id: selectedCategoryId,
        personal_list_id: selectedPersonalListId,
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
    selectedCategoryId,
    selectedPersonalListId,
    activeTagFilter,
    sort,
    sortDir,
  ]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshSignal]);

  // 尊重「书架 → 作者 → 具体短篇」层级：点击作者封面始终进入该作者目录页
  const handleCardClick = (work: WorkSummary) => {
    onOpenWork(work.id, markMode !== "none" ? markMode : undefined);
  };

  // 严格遵循 Mihon 逻辑：书架表面是作者层，不包含条目级的「好本子/标记」与多余的「隐藏书」
  const buildWorkContextMenu = (work: WorkSummary): ContextMenuEntry[] => {
    const isFinished = work.read_status === "finished";
    const rootPath = rootPathMap.get(work.root_id);

    return [
      {
        type: "item",
        id: "detail",
        label: "打开作者目录",
        icon: BookOpen,
        onSelect: () =>
          onOpenWork(work.id, markMode !== "none" ? markMode : undefined),
      },
      {
        type: "item",
        id: "play",
        label: work.last_opened_at ? "继续阅读" : "直接开看",
        icon: Play,
        onSelect: () =>
          onOpenReader(
            work.resume_chapter_id,
            undefined,
            currentFilteredRandomScope(work.id),
          ),
      },
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "categories",
        label: "设置分类…",
        icon: Tags,
        onSelect: () => setCategoryPickerWork(work),
      },
      {
        type: "item",
        id: "personal_lists",
        label: "加入个人清单…",
        icon: BookmarkPlus,
        onSelect: () => setPersonalListPickerWork(work),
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
        label: "编辑显示名",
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

  const buildCategoryContextMenu = (
    cat: CollectionItem,
  ): ContextMenuEntry[] => [
    {
      type: "item",
      id: "rename",
      label: "重命名分类",
      icon: Edit3,
      onSelect: () => setRenamingCategory(cat),
    },
    {
      type: "item",
      id: "delete",
      label: "删除分类（不动作品与文件）",
      icon: Trash2,
      danger: true,
      onSelect: () => {
        void deleteCollection(cat.id)
          .then(() => {
            if (selectedCategoryId === cat.id) setSelectedCategoryId(undefined);
            void loadCategories();
            void loadData();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "删除分类失败"),
          );
      },
    },
  ];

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
      {/* Mihon 风格清爽顶栏 */}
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
                placeholder={`搜索作者、篇目、标签 (${formatShortcutLabel(shortcuts.focusSearch)})`}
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

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => onRandomPick(currentFilteredRandomScope())}
              title={`按当前分类与筛选池随机开看 (${formatShortcutLabel(shortcuts.randomFiltered)})`}
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
            >
              <Shuffle className="h-3.5 w-3.5" />
              随机
            </button>

            <button
              type="button"
              onClick={() => onRandomPick(currentGoodDoujinRandomScope())}
              title={`好本子随机池 (${formatShortcutLabel(shortcuts.randomGoodDoujin)})`}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-good-doujin transition-colors hover:bg-surface-container-highest"
            >
              <Dices className="h-4 w-4" />
            </button>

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

            {syncIndicator.status !== "off" && (
              <button
                type="button"
                onClick={onOpenSyncSettings}
                title={syncIndicator.label}
                aria-label={syncIndicator.label}
                className="relative flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
              >
                {syncIndicator.status === "syncing" ? (
                  <>
                    <span className="absolute inset-0 animate-ping rounded-full bg-primary/25" />
                    <RefreshCw className="relative h-3.5 w-3.5 animate-spin text-primary" />
                  </>
                ) : syncIndicator.status === "error" ? (
                  <>
                    <Cloud className="h-3.5 w-3.5 text-error" />
                    <span className="absolute top-1 right-1 flex h-2 w-2 items-center justify-center">
                      <span className="relative h-1.5 w-1.5 rounded-full bg-error" />
                    </span>
                  </>
                ) : syncIndicator.status === "pending" ? (
                  <>
                    <Cloud className="h-3.5 w-3.5 text-on-surface-variant" />
                    <span className="absolute top-1 right-1 flex h-2 w-2 items-center justify-center">
                      <span className="relative h-1.5 w-1.5 rounded-full bg-secondary" />
                    </span>
                  </>
                ) : (
                  <>
                    <Cloud className="h-3.5 w-3.5 text-on-surface-variant" />
                    <span className="absolute top-1 right-1 flex h-2 w-2 items-center justify-center">
                      <span className="absolute h-2.5 w-2.5 animate-ping rounded-full bg-tertiary/65" />
                      <span className="relative h-1.5 w-1.5 rounded-full bg-tertiary" />
                    </span>
                  </>
                )}
              </button>
            )}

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

        {/* Mihon 自定义书架分类 Tab 条（对作者进行自由分组，右键分类可重命名/删除） */}
        <div className="flex items-center gap-1 overflow-x-auto border-t border-outline-variant/30 px-5 pt-1.5">
          <button
            type="button"
            onClick={() => setSelectedCategoryId(undefined)}
            className={`relative shrink-0 cursor-pointer px-3 pb-2 text-xs font-medium transition-colors ${
              selectedCategoryId === undefined
                ? "text-primary"
                : "text-on-surface-variant hover:text-on-surface"
            }`}
          >
            全部
            {selectedCategoryId === undefined && (
              <span className="absolute right-2 bottom-0 left-2 h-0.5 rounded-full bg-primary" />
            )}
          </button>

          {categories.map((cat) => {
            const active = selectedCategoryId === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() =>
                  setSelectedCategoryId(active ? undefined : cat.id)
                }
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCategoryMenu({ x: e.clientX, y: e.clientY, category: cat });
                }}
                title="右键重命名或删除此分类"
                className={`relative flex shrink-0 cursor-pointer items-center gap-1.5 px-3 pb-2 text-xs font-medium transition-colors ${
                  active
                    ? "text-primary"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <span>{cat.name}</span>
                <span className="font-mono text-[10px] opacity-70">
                  {cat.work_count}
                </span>
                {active && (
                  <span className="absolute right-2 bottom-0 left-2 h-0.5 rounded-full bg-primary" />
                )}
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => setCreatingCategory(true)}
            title="新建自定义书架分类"
            className="mb-1.5 ml-1 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Mihon LocalSourceControlBar：状态筛选 + 条目好本/标记筛出作者 + 排序 + 总数 */}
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

            <div className="flex items-center gap-0.5 rounded-full bg-surface-container p-0.5">
              <button
                type="button"
                onClick={() =>
                  setMarkMode((m) =>
                    m === "good_doujin" ? "none" : "good_doujin",
                  )
                }
                title="筛出含「好本子」篇目的作者"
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
                <span className="font-mono text-[11px] opacity-85">
                  {counts.good_doujin}
                </span>
              </button>

              <button
                type="button"
                onClick={() =>
                  setMarkMode((m) => (m === "flagged" ? "none" : "flagged"))
                }
                title="筛出含「标记」篇目的作者"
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
                <span className="font-mono text-[11px] opacity-85">
                  {counts.flagged}
                </span>
              </button>
            </div>

            {personalLists.length > 0 && (
              <select
                value={selectedPersonalListId ?? ""}
                onChange={(e) =>
                  setSelectedPersonalListId(
                    e.target.value ? Number(e.target.value) : undefined,
                  )
                }
                title="按个人清单筛选书架"
                className={`h-7 cursor-pointer rounded-full px-3 text-xs transition-colors focus:outline-none ${
                  selectedPersonalListId !== undefined
                    ? "bg-secondary-container font-medium text-on-secondary-container"
                    : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <option
                  value=""
                  className="bg-surface-container-high text-on-surface"
                >
                  全部清单
                </option>
                {personalLists.map((pl) => (
                  <option
                    key={pl.id}
                    value={pl.id}
                    className="bg-surface-container-high text-on-surface"
                  >
                    {pl.name} ({pl.item_count})
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex items-center gap-2">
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
                title={sortDir === "desc" ? "降序" : "升序"}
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
              {activeTotal}
            </span>
          </div>
        </div>
      </header>

      {/* 主画廊内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {works.length === 0 && !loading ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            当前分类与筛选下没有匹配作者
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

                    {/* 左上角仅在名下有好本子/标记篇目时静默提示 */}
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
                          currentFilteredRandomScope(work.id),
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

      {/* 作者卡片右键菜单 */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          header={contextMenu.work.display_title}
          entries={buildWorkContextMenu(contextMenu.work)}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* 分类 Tab 右键菜单 */}
      {categoryMenu && (
        <ContextMenu
          x={categoryMenu.x}
          y={categoryMenu.y}
          header={categoryMenu.category.name}
          entries={buildCategoryContextMenu(categoryMenu.category)}
          onClose={() => setCategoryMenu(null)}
        />
      )}

      {/* Mihon 同款作者分类勾选弹窗 */}
      {categoryPickerWork && (
        <CategoryPickerModal
          workId={categoryPickerWork.id}
          workTitle={categoryPickerWork.display_title}
          onSaved={() => {
            setCategoryPickerWork(null);
            void loadCategories();
            void loadData();
          }}
          onClose={() => setCategoryPickerWork(null)}
        />
      )}

      {/* 作者级个人清单勾选弹窗 */}
      {personalListPickerWork && (
        <PersonalListPickerModal
          target={{
            kind: "work",
            workId: personalListPickerWork.id,
            title: personalListPickerWork.display_title,
          }}
          onSaved={() => {
            setPersonalListPickerWork(null);
            void loadCategories();
            void loadData();
          }}
          onClose={() => setPersonalListPickerWork(null)}
        />
      )}

      {/* 新建分类弹窗 */}
      {creatingCategory && (
        <PromptDialog
          title="新建书架分类"
          placeholder="例如：最爱画师、碧蓝档案、纯爱"
          initialValue=""
          confirmLabel="创建"
          onSubmit={(val) => {
            const name = val.trim();
            setCreatingCategory(false);
            if (!name) return;
            void createCollection(name)
              .then((created) => {
                void loadCategories();
                setSelectedCategoryId(created.id);
              })
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "新建分类失败"),
              );
          }}
          onCancel={() => setCreatingCategory(false)}
        />
      )}

      {/* 重命名分类弹窗 */}
      {renamingCategory && (
        <PromptDialog
          title="重命名分类"
          initialValue={renamingCategory.name}
          confirmLabel="保存"
          onSubmit={(val) => {
            const target = renamingCategory;
            setRenamingCategory(null);
            if (!val.trim()) return;
            void updateCollection(target.id, { name: val.trim() })
              .then(() => void loadCategories())
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "重命名失败"),
              );
          }}
          onCancel={() => setRenamingCategory(null)}
        />
      )}

      {/* 编辑作者显示名弹窗 */}
      {translatingWork && (
        <PromptDialog
          title="编辑显示名"
          placeholder="输入中文显示名（留空则回退原目录名）"
          initialValue={translatingWork.translated_title ?? ""}
          hint={`原名：${translatingWork.original_title}（不动原始磁盘文件夹名）`}
          onSubmit={(val) => {
            const target = translatingWork;
            setTranslatingWork(null);
            void patchWork(target.id, { translated_title: val })
              .then(() => void loadData())
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "保存失败"),
              );
          }}
          onCancel={() => setTranslatingWork(null)}
        />
      )}

      {/* 移入回收站二次确认弹窗 */}
      {trashingWork && (
        <ConfirmDialog
          title="确认移入系统回收站？"
          description="该目录对应的本地文件将被移入 Windows 回收站（可从回收站还原），并从书库移除。"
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
                void loadCategories();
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
