import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowDownAZ,
  ArrowUp,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  Edit3,
  Flag,
  FolderOpen,
  FolderPlus,
  FolderSync,
  Hash,
  Heart,
  History,
  Laptop,
  LayoutGrid,
  List,
  ListPlus,
  Play,
  Plus,
  Rows3,
  Search,
  Smartphone,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import {
  batchWorks,
  createCollection,
  deleteCollection,
  fetchCollections,
  fetchPersonalLists,
  fetchWorkDetail,
  fetchWorks,
  getLibrarySourceMode,
  restoreChaptersSnapshot,
  revealInExplorer,
  setWorkReadState,
  trashWork,
  updateCollection,
  workCoverUrl,
  type ChapterSnapshotEntry,
  type CollectionItem,
  type FilterCounts,
  type LibraryRootItem,
  type LibrarySourceMode,
  type MarkFilterMode,
  type PersonalListSummary,
  type RandomPickRequest,
  type ReadStatusFilter,
  type SortDirection,
  type TagItem,
  type WorkSort,
  type WorkSummary,
} from "../api/client";
import { useGridDensity } from "../hooks/useGridDensity";
import { useKeyboardGridNav } from "../hooks/useKeyboardGridNav";
import {
  useReturnAnchor,
  useScrollPersistence,
  type ReturnAnchorSignal,
} from "../hooks/useReturnAnchor";
import type { ShowUndoFn } from "../hooks/useUndoPill";
import {
  dateAxisFullLabel,
  dateBucketLabel,
  datesAvailableFor,
  followSortOnFilterChange,
  getRememberedSortDir,
  isDateSort,
  normalizeDateSort,
  saveRememberedSortDir,
  sortShortLabel,
  workDateValueForSort,
  type DateSortKey,
} from "../utils/localDateAxis";
import { CategoryPickerModal } from "./CategoryPickerModal";
import {
  ConfirmDialog,
  ContextMenu,
  getCardContextMenuAnchor,
  PromptDialog,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import {
  MarqueeOverlay,
  SELECTED_CHECK_BADGE_CLASS,
  SELECTED_COVER_TINT_CLASS,
  SELECTED_GRID_CARD_CLASS,
  SELECTED_LIST_ROW_CLASS,
  UNSELECTED_CHECK_BADGE_CLASS,
  useMarqueeSelection,
} from "./MarqueeSelection";
import { DiceHeartIcon, DiceIcon } from "./MihonIcons";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import { SelectionActionBar } from "./SelectionActionBar";
import { getPersonalListColor, getPersonalListIcon } from "./personalListTheme";
import {
  formatShortcutLabel,
  isEditableElement,
  matchesContextMenuShortcut,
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

interface LibraryViewProps {
  roots: LibraryRootItem[];
  scanning: boolean;
  filter: ShelfFilterState;
  onChangeFilter: (
    updater: (prev: ShelfFilterState) => ShelfFilterState,
  ) => void;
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
  onShowUndo: ShowUndoFn;
  onLibraryChanged: () => void;
  refreshSignal: number;
  locateWorkSignal?: { workId: number | null; token: number } | null;
  returnAnchor?: ReturnAnchorSignal | null;
  suspended?: boolean;
  sourceMode?: LibrarySourceMode;
  phoneOnline?: boolean;
  phoneDeviceName?: string;
  onSwitchSourceMode?: (mode: LibrarySourceMode) => void;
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

function DateAxisGlyph({
  axis,
  className = "h-3.5 w-3.5",
}: {
  axis: DateSortKey;
  className?: string;
}) {
  switch (axis) {
    case "updated":
      return <Calendar className={className} />;
    case "last_opened":
      return <History className={className} />;
    case "finished_at":
      return <Check className={className} />;
    case "flagged_at":
      return <Flag className={className} />;
    case "good_doujin_at":
      return <Heart className={className} />;
  }
}

function SortKeyGlyph({
  sort,
  className = "h-3.5 w-3.5",
}: {
  sort: WorkSort;
  className?: string;
}) {
  if (sort === "title") return <ArrowDownAZ className={className} />;
  if (sort === "chapters") return <Hash className={className} />;
  return <DateAxisGlyph axis={normalizeDateSort(sort)} className={className} />;
}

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

interface WorksCacheEntry {
  items: WorkSummary[];
  counts: FilterCounts;
  loadedSort: WorkSort;
  latestOpenedWorkId: number | null;
}

const libraryViewCache: {
  sourceMode: LibrarySourceMode;
  categories: CollectionItem[] | null;
  personalLists: PersonalListSummary[] | null;
  worksByKey: Map<string, WorksCacheEntry>;
} = {
  sourceMode: getLibrarySourceMode(),
  categories: null,
  personalLists: null,
  worksByKey: new Map(),
};

function worksListEqual(a: WorkSummary[], b: WorkSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.display_title !== y.display_title ||
      x.original_title !== y.original_title ||
      x.cover_version !== y.cover_version ||
      x.chapter_count !== y.chapter_count ||
      x.read_chapter_count !== y.read_chapter_count ||
      x.unread_count !== y.unread_count ||
      x.read_status !== y.read_status ||
      x.good_doujin_count !== y.good_doujin_count ||
      x.flagged_count !== y.flagged_count ||
      x.last_read_at !== y.last_read_at ||
      x.last_opened_at !== y.last_opened_at ||
      x.finished_at !== y.finished_at ||
      x.date_added !== y.date_added ||
      x.updated_at !== y.updated_at ||
      x.resume_chapter_id !== y.resume_chapter_id ||
      x.matched_chapter_title !== y.matched_chapter_title ||
      x.favorite !== y.favorite ||
      x.rating !== y.rating
    ) {
      return false;
    }
  }
  return true;
}

function countsEqual(a: FilterCounts, b: FilterCounts): boolean {
  return (
    a.all === b.all &&
    a.remaining === b.remaining &&
    a.in_progress === b.in_progress &&
    a.finished === b.finished &&
    a.good_doujin === b.good_doujin &&
    a.flagged === b.flagged &&
    a.favorite === b.favorite
  );
}

function ensureLibraryCacheMode() {
  const mode = getLibrarySourceMode();
  if (libraryViewCache.sourceMode !== mode) {
    libraryViewCache.sourceMode = mode;
    libraryViewCache.categories = null;
    libraryViewCache.personalLists = null;
    libraryViewCache.worksByKey.clear();
  }
  return libraryViewCache;
}

function buildWorksCacheKey(params: {
  q?: string;
  status: ReadStatusFilter;
  markMode: MarkFilterMode;
  rootId?: number;
  categoryId?: number;
  personalListId?: number;
  tagId?: number;
  sort: WorkSort;
  sortDir: SortDirection;
}): string {
  return JSON.stringify([
    params.q ?? "",
    params.status,
    params.markMode,
    params.rootId ?? null,
    params.categoryId ?? null,
    params.personalListId ?? null,
    params.tagId ?? null,
    params.sort,
    params.sortDir,
  ]);
}

export function LibraryView({
  roots,
  scanning,
  filter,
  onChangeFilter,
  onScanAll,
  onOpenAddRoot,
  onOpenWork,
  onOpenReader,
  onRandomPick,
  activeTagFilter,
  onClearTagFilter,
  onNotify,
  onShowUndo,
  onLibraryChanged,
  refreshSignal,
  locateWorkSignal = null,
  returnAnchor = null,
  suspended = false,
  sourceMode = "local",
  phoneOnline = false,
  phoneDeviceName = "",
  onSwitchSourceMode,
}: LibraryViewProps) {
  const { shortcuts } = useShortcuts();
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
      onChangeFilter((prev) => {
        const available = datesAvailableFor(
          next,
          prev.markMode,
          prev.selectedPersonalListId,
        );
        const followed = followSortOnFilterChange(prev.sort, available);
        return {
          ...prev,
          statusFilter: next,
          sort: followed,
          sortDir:
            followed !== prev.sort
              ? getRememberedSortDir(followed)
              : prev.sortDir,
        };
      }),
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
  const applyMarkSelection = useCallback(
    (nextMark: MarkFilterMode, nextPersonalListId: number | undefined) =>
      onChangeFilter((prev) => {
        const available = datesAvailableFor(
          prev.statusFilter,
          nextMark,
          nextPersonalListId,
        );
        const followed = followSortOnFilterChange(prev.sort, available);
        return {
          ...prev,
          markMode: nextMark,
          selectedPersonalListId: nextPersonalListId,
          sort: followed,
          sortDir:
            followed !== prev.sort
              ? getRememberedSortDir(followed)
              : prev.sortDir,
        };
      }),
    [onChangeFilter],
  );
  const toggleSortDirection = useCallback(() => {
    onChangeFilter((prev) => {
      const nextDir: SortDirection = prev.sortDir === "desc" ? "asc" : "desc";
      saveRememberedSortDir(prev.sort, nextDir);
      return { ...prev, sortDir: nextDir };
    });
  }, [onChangeFilter]);

  const [openMenu, setOpenMenu] = useState<
    null | "root" | "status" | "personal_list" | "sort" | "view"
  >(null);
  const [sortMenuSubpage, setSortMenuSubpage] = useState<"root" | "dates">(
    "root",
  );
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const statusMenuRef = useRef<HTMLDivElement>(null);
  const plMenuRef = useRef<HTMLDivElement>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const viewMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (openMenu === "root" && rootMenuRef.current?.contains(target)) ||
        (openMenu === "status" && statusMenuRef.current?.contains(target)) ||
        (openMenu === "personal_list" && plMenuRef.current?.contains(target)) ||
        (openMenu === "sort" && sortMenuRef.current?.contains(target)) ||
        (openMenu === "view" && viewMenuRef.current?.contains(target))
      ) {
        return;
      }
      setOpenMenu(null);
      setSortMenuSubpage("root");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || matchesShortcut(e, shortcuts.goBack)) {
        e.preventDefault();
        e.stopPropagation();
        setOpenMenu(null);
        setSortMenuSubpage("root");
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [openMenu, shortcuts.goBack]);

  const initialCache = ensureLibraryCacheMode();
  const initialWorksKey = buildWorksCacheKey({
    q: debouncedQuery || undefined,
    status: statusFilter,
    markMode,
    rootId: selectedRootId,
    categoryId: selectedCategoryId,
    personalListId: selectedPersonalListId,
    tagId: activeTagFilter?.id,
    sort,
    sortDir,
  });
  const initialWorksEntry = initialCache.worksByKey.get(initialWorksKey);

  const [categories, setCategories] = useState<CollectionItem[]>(
    initialCache.categories ?? [],
  );
  const [personalLists, setPersonalLists] = useState<PersonalListSummary[]>(
    initialCache.personalLists ?? [],
  );
  const [works, setWorks] = useState<WorkSummary[]>(
    initialWorksEntry?.items ?? [],
  );
  const [loadedSort, setLoadedSort] = useState<WorkSort>(
    initialWorksEntry?.loadedSort ?? sort,
  );
  const [counts, setCounts] = useState<FilterCounts>(
    initialWorksEntry?.counts ?? EMPTY_COUNTS,
  );
  const [latestOpenedWorkId, setLatestOpenedWorkId] = useState<number | null>(
    initialWorksEntry?.latestOpenedWorkId ?? null,
  );
  const [locateHighlight, setLocateHighlight] = useState<{
    workId: number;
    seq: number;
  } | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const lastHandledLocateTokenRef = useRef<number>(0);
  const lastLocatedRef = useRef<{ workId: number; at: number } | null>(null);
  const locateSeqRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onScrollTop = () => {
      galleryScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    };
    window.addEventListener("mienna:library-scroll-top", onScrollTop);
    return () =>
      window.removeEventListener("mienna:library-scroll-top", onScrollTop);
  }, []);

  useEffect(() => {
    if (!locateWorkSignal) return;
    if (locateWorkSignal.token === lastHandledLocateTokenRef.current) return;
    lastHandledLocateTokenRef.current = locateWorkSignal.token;

    const preferredId =
      locateWorkSignal.workId !== null &&
      works.some((w) => w.id === locateWorkSignal.workId)
        ? locateWorkSignal.workId
        : latestOpenedWorkId !== null &&
            works.some((w) => w.id === latestOpenedWorkId)
          ? latestOpenedWorkId
          : null;

    if (preferredId === null) {
      onNotify(
        locateWorkSignal.workId !== null || latestOpenedWorkId !== null
          ? "上次访问的作品不在当前筛选中"
          : "暂无最近访问的作品",
      );
      return;
    }

    const container = galleryScrollRef.current;
    const targetEl = container?.querySelector<HTMLElement>(
      `[data-selectable-id="${preferredId}"]`,
    );
    let didSmoothScroll = false;

    if (container && targetEl) {
      const cRect = container.getBoundingClientRect();
      const tRect = targetEl.getBoundingClientRect();
      const visibleTop = Math.max(cRect.top, tRect.top);
      const visibleBottom = Math.min(cRect.bottom, tRect.bottom);
      const inView =
        tRect.height > 0 && Math.max(0, visibleBottom - visibleTop) >= tRect.height * 0.5;

      // 两段式联动：第 1 下定位高亮，若目标已在视口内且刚定位过（5 秒内），第 2 下直接打开该作品
      const prevLoc = lastLocatedRef.current;
      if (
        inView &&
        prevLoc &&
        prevLoc.workId === preferredId &&
        Date.now() - prevLoc.at <= 5000
      ) {
        lastLocatedRef.current = null;
        setLocateHighlight(null);
        onOpenWork(preferredId, markMode !== "none" ? markMode : undefined);
        return;
      }

      const targetCenterInContent =
        tRect.top - cRect.top + container.scrollTop + tRect.height / 2;
      const maxScrollTop = Math.max(
        0,
        container.scrollHeight - container.clientHeight,
      );
      const desiredTop = Math.max(
        0,
        Math.min(maxScrollTop, targetCenterInContent - container.clientHeight / 2),
      );
      const absDelta = Math.abs(desiredTop - container.scrollTop);

      if (absDelta > 2) {
        const reducedMotion =
          typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!reducedMotion && absDelta <= container.clientHeight) {
          didSmoothScroll = true;
          container.scrollTo({ top: desiredTop, behavior: "smooth" });
        } else {
          // 跨度超过一屏直接瞬时落位居中，杜绝长距离滚动残影与卡顿
          container.scrollTop = desiredTop;
        }
      }
    }

    lastLocatedRef.current = { workId: preferredId, at: Date.now() };
    const nextSeq = ++locateSeqRef.current;
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    const triggerHighlight = () => {
      setLocateHighlight({ workId: preferredId, seq: nextSeq });
      highlightTimerRef.current = window.setTimeout(() => {
        setLocateHighlight((curr) => (curr?.seq === nextSeq ? null : curr));
        highlightTimerRef.current = null;
      }, 950);
    };
    if (didSmoothScroll) {
      highlightTimerRef.current = window.setTimeout(triggerHighlight, 140);
    } else {
      triggerHighlight();
    }
  }, [locateWorkSignal, works, latestOpenedWorkId, markMode, onNotify, onOpenWork]);
  const [loading, setLoading] = useState(false);
  const fetchSeqRef = useRef(0);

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
  const [trashingWork, setTrashingWork] = useState<WorkSummary | null>(null);
  const [batchCategoryWorkIds, setBatchCategoryWorkIds] = useState<
    number[] | null
  >(null);
  const [batchListWorkIds, setBatchListWorkIds] = useState<number[] | null>(
    null,
  );
  const [batchTrashingWorkIds, setBatchTrashingWorkIds] = useState<
    number[] | null
  >(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const galleryScrollRef = useRef<HTMLDivElement>(null);

  const orderedWorkIds = useMemo(() => works.map((w) => w.id), [works]);
  const parseNumericId = useCallback((raw: string) => {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }, []);

  const { gridStyle, densityToast } = useGridDensity({
    scope: "library",
    containerRef: galleryScrollRef,
    defaultWidth: 164,
    disabled: displayMode === "list",
  });

  const marquee = useMarqueeSelection<number>({
    containerRef: galleryScrollRef,
    orderedIds: orderedWorkIds,
    parseId: parseNumericId,
  });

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
    const dir = getRememberedSortDir(nextSort);
    onChangeFilter((prev) => ({
      ...prev,
      sort: nextSort,
      sortDir: dir,
    }));
    setOpenMenu(null);
    setSortMenuSubpage("root");
  };

  const availableDateAxes = useMemo(
    () => datesAvailableFor(statusFilter, markMode, selectedPersonalListId),
    [statusFilter, markMode, selectedPersonalListId],
  );

  const activePersonalList = useMemo(
    () =>
      selectedPersonalListId !== undefined
        ? (personalLists.find((p) => p.id === selectedPersonalListId) ?? null)
        : null,
    [personalLists, selectedPersonalListId],
  );

  const groupedByDate = useMemo(() => {
    if (!isDateSort(loadedSort)) return null;
    const groups: Array<{ label: string; items: WorkSummary[] }> = [];
    for (const w of works) {
      const ts = workDateValueForSort(w, loadedSort);
      const label = dateBucketLabel(ts);
      const last = groups[groups.length - 1];
      if (last && last.label === label) {
        last.items.push(w);
      } else {
        groups.push({ label, items: [w] });
      }
    }
    return groups;
  }, [works, loadedSort]);

  const loadCategories = useCallback(async () => {
    try {
      const [list, pls] = await Promise.all([
        fetchCollections(),
        fetchPersonalLists().catch(() => [] as PersonalListSummary[]),
      ]);
      const c = ensureLibraryCacheMode();
      c.categories = list;
      c.personalLists = pls;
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

  const hasModalOpen = Boolean(
    suspended ||
      openMenu ||
      contextMenu ||
      categoryMenu ||
      categoryPickerWork ||
      personalListPickerWork ||
      creatingCategory ||
      renamingCategory ||
      trashingWork ||
      batchCategoryWorkIds ||
      batchListWorkIds ||
      batchTrashingWorkIds,
  );

  // 展平可见顺序，保证日期分组视图也能跨组丝滑键盘游走
  const navOrderedWorks = useMemo(
    () => (groupedByDate ? groupedByDate.flatMap((sec) => sec.items) : works),
    [groupedByDate, works],
  );
  const navIndexMap = useMemo(() => {
    const map = new Map<number, number>();
    navOrderedWorks.forEach((w, i) => map.set(w.id, i));
    return map;
  }, [navOrderedWorks]);

  const kbNav = useKeyboardGridNav({
    containerRef: galleryScrollRef,
    itemCount: navOrderedWorks.length,
    shortcuts,
    disabled: suspended || hasModalOpen || marquee.selectionMode,
    layout: displayMode === "list" ? "list" : "grid",
    resetKey: `${selectedRootId ?? "all"}-${selectedCategoryId ?? "all"}-${selectedPersonalListId ?? "all"}-${statusFilter}-${markMode}-${debouncedQuery}-${displayMode}`,
    onConfirm: (idx) => {
      const work = navOrderedWorks[idx];
      if (work) {
        onOpenWork(work.id, markMode !== "none" ? markMode : undefined);
      }
    },
  });

  const scrollScopeKey = `library:${sourceMode}:${initialWorksKey}`;
  useScrollPersistence(galleryScrollRef, scrollScopeKey, works.length > 0);

  useReturnAnchor({
    tab: "library",
    containerRef: galleryScrollRef,
    signal: returnAnchor,
    ready: works.length > 0,
    resolveTarget: (sig) => {
      if (sig.workId === null) return null;
      if (!works.some((w) => w.id === sig.workId)) return null;
      return {
        selector: `[data-selectable-id="${sig.workId}"]`,
        navIndex: navIndexMap.get(sig.workId),
      };
    },
    onSyncKbFocus: (idx) => kbNav.setFocusedIndex(idx),
  });

  // 书架快捷键（与设置中的自定义绑定实时同步；阅读器/弹窗覆盖时自动暂停）
  useEffect(() => {
    if (suspended) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) {
        // 输入搜索词时按 Escape 可直接退出输入框，继续用单手键盘选本
        if (e.key === "Escape" && document.activeElement === searchInputRef.current) {
          e.preventDefault();
          searchInputRef.current?.blur();
        }
        return;
      }
      if (e.key === "Escape" || matchesShortcut(e, shortcuts.goBack)) {
        e.preventDefault();
        if (openMenu) {
          setOpenMenu(null);
          setSortMenuSubpage("root");
          return;
        }
        if (marquee.selectionMode) {
          marquee.clearSelection();
          return;
        }
        if (kbNav.keyboardActive) {
          kbNav.setKeyboardActive(false);
          return;
        }
        if (queryText) {
          setQueryText("");
          return;
        }
        // 已在藏库主库终点，安全吞掉不乱跳也不回滚
        return;
      }
      if (hasModalOpen) return;
      if (
        matchesContextMenuShortcut(e, shortcuts) &&
        kbNav.activeFocusIndex !== null
      ) {
        const work = navOrderedWorks[kbNav.activeFocusIndex];
        if (work) {
          e.preventDefault();
          const anchor = getCardContextMenuAnchor(
            galleryScrollRef.current,
            kbNav.activeFocusIndex,
          );
          setContextMenu({ x: anchor.x, y: anchor.y, work });
        }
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
    suspended,
    hasModalOpen,
    openMenu,
    shortcuts,
    marquee,
    kbNav,
    navOrderedWorks,
    queryText,
    setQueryText,
    onRandomPick,
    currentFilteredRandomScope,
    currentGoodDoujinRandomScope,
  ]);

  const loadData = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    if (roots.length === 0) {
      setWorks([]);
      setLoadedSort(sort);
      setCounts(EMPTY_COUNTS);
      setLatestOpenedWorkId(null);
      return;
    }

    const c = ensureLibraryCacheMode();
    const cacheKey = buildWorksCacheKey({
      q: debouncedQuery || undefined,
      status: statusFilter,
      markMode,
      rootId: selectedRootId,
      categoryId: selectedCategoryId,
      personalListId: selectedPersonalListId,
      tagId: activeTagFilter?.id,
      sort,
      sortDir,
    });
    const cached = c.worksByKey.get(cacheKey);
    if (cached) {
      setWorks((prev) =>
        worksListEqual(prev, cached.items) ? prev : cached.items,
      );
      setLoadedSort(cached.loadedSort);
      setCounts((prev) =>
        countsEqual(prev, cached.counts) ? prev : cached.counts,
      );
      setLatestOpenedWorkId(cached.latestOpenedWorkId);
      setLoading(false);
    } else {
      setLoading(true);
    }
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
      if (seq !== fetchSeqRef.current) return;
      c.worksByKey.set(cacheKey, {
        items: res.items,
        counts: res.counts,
        loadedSort: sort,
        latestOpenedWorkId: res.latest_opened_work_id,
      });
      setWorks((prev) => (worksListEqual(prev, res.items) ? prev : res.items));
      setLoadedSort(sort);
      setCounts((prev) => (countsEqual(prev, res.counts) ? prev : res.counts));
      setLatestOpenedWorkId(res.latest_opened_work_id);
    } finally {
      if (seq === fetchSeqRef.current) {
        setLoading(false);
      }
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
        label: work.last_opened_at ? "继续阅读" : "开始阅读",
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
        label: "书架分类…",
        icon: Tag,
        onSelect: () => setCategoryPickerWork(work),
      },
      {
        type: "item",
        id: "personal_lists",
        label: "个人清单…",
        icon: ListPlus,
        onSelect: () => setPersonalListPickerWork(work),
      },
      {
        type: "item",
        id: "read_state",
        label: isFinished ? "全部标为未读" : "全部标为已读",
        icon: isFinished ? Circle : CheckCircle2,
        onSelect: () => {
          const nextRead = !isFinished;
          void (async () => {
            try {
              const detailBefore = await fetchWorkDetail(work.id).catch(
                () => null,
              );
              const snaps: ChapterSnapshotEntry[] = (
                detailBefore?.chapters ?? []
              ).map((c) => ({
                chapter_id: c.id,
                restore_read_state: true,
                is_read: c.is_read,
                read_page: c.read_page,
                marked_read_at: c.marked_read_at,
                last_read_at: c.last_read_at,
              }));
              await setWorkReadState(work.id, nextRead);
              void loadData();
              if (snaps.length > 0) {
                onShowUndo(
                  nextRead
                    ? `已将「${work.display_title}」全部标为已读`
                    : `已将「${work.display_title}」全部标为未读`,
                  async () => {
                    await restoreChaptersSnapshot(snaps);
                  },
                );
              }
            } catch (err) {
              onNotify(err instanceof Error ? err.message : "操作失败");
            }
          })();
        },
      },
      { type: "divider", id: "d2" },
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
      label: "重命名书架分类",
      icon: Edit3,
      onSelect: () => setRenamingCategory(cat),
    },
    {
      type: "item",
      id: "delete",
      label: "删除书架分类（不动作品与文件）",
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
            藏库还没有作品
          </p>
          <p className="mt-1 text-xs text-on-surface-variant">
            选择存放漫画或 Mihon Local 资源的目录即可秒建索引
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenAddRoot}
          className="flex cursor-pointer items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-medium text-on-primary transition-opacity hover:opacity-90"
        >
          <FolderPlus className="h-4 w-4" />
          添加藏库目录
        </button>
      </div>
    );
  }

  const activeStatusTab =
    STATUS_TABS.find((t) => t.id === statusFilter) ?? STATUS_TABS[0];
  const activeTotal = counts[statusFilter];
  const ActiveViewIcon =
    displayMode === "list"
      ? List
      : displayMode === "comfortable"
        ? Rows3
        : LayoutGrid;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 清爽单行主顶栏：左侧收束搜索/状态/标记/排序，右侧保留随机与视图/刷新 */}
      <header className="flex shrink-0 flex-col border-b border-outline-variant/50 bg-surface-container-lowest/85">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            {/* 书库来源胶囊：仅手机在线或处于手机库模式时出现 */}
            {(sourceMode === "remote" || phoneOnline) && onSwitchSourceMode && (
              <div
                className="flex h-8 shrink-0 items-center rounded-full bg-surface-container-high p-0.5 text-xs font-medium"
                role="group"
                aria-label="书库来源"
              >
                <button
                  type="button"
                  onClick={() =>
                    sourceMode !== "local" && onSwitchSourceMode("local")
                  }
                  title="切换到电脑本机书库"
                  className={`flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 transition-colors ${
                    sourceMode === "local"
                      ? "bg-secondary-container text-on-secondary-container"
                      : "text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  <Laptop className="h-3.5 w-3.5 shrink-0" />
                  <span>本机</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    sourceMode !== "remote" && onSwitchSourceMode("remote")
                  }
                  title={`切换到手机书库（${phoneDeviceName || "Mihon"}）`}
                  className={`flex h-7 max-w-32 cursor-pointer items-center gap-1 rounded-full px-2.5 transition-colors ${
                    sourceMode === "remote"
                      ? "bg-primary text-on-primary"
                      : "text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  <Smartphone className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{phoneDeviceName || "手机"}</span>
                </button>
              </div>
            )}

            {/* 搜索框 */}
            <div className="relative w-56 max-w-full xl:w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" />
              <input
                ref={searchInputRef}
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" || e.key === "Tab") {
                    e.preventDefault();
                    e.stopPropagation();
                    e.currentTarget.blur();
                  } else if (e.key === "Enter" || e.key === "ArrowDown") {
                    e.preventDefault();
                    e.stopPropagation();
                    e.currentTarget.blur();
                    kbNav.activateFirstVisible();
                  }
                }}
                placeholder={`搜索作者、篇目 (${formatShortcutLabel(shortcuts.focusSearch)})`}
                className="h-8 w-full rounded-full bg-surface-container-high pr-7 pl-8 text-xs text-on-surface transition-shadow placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:ring-2 focus:ring-primary/70 focus:outline-none"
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

            {/* 根目录下拉（仅多根目录时出现） */}
            {roots.length > 1 && (
              <div ref={rootMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() =>
                    setOpenMenu((m) => (m === "root" ? null : "root"))
                  }
                  className={`flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                    selectedRootId !== undefined
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                  }`}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span className="max-w-24 truncate">
                    {roots.find((r) => r.id === selectedRootId)?.name ??
                      "全部目录"}
                  </span>
                  <ChevronDown className="h-3 w-3 opacity-70" />
                </button>
                {openMenu === "root" && (
                  <div className="absolute top-10 left-0 z-40 w-max min-w-[132px] max-w-64 overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedRootId(undefined);
                        setOpenMenu(null);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                        selectedRootId === undefined
                          ? "bg-secondary-container font-medium text-on-secondary-container"
                          : "text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <span>全部根目录</span>
                      <Check
                        className={`h-3.5 w-3.5 shrink-0 ${
                          selectedRootId === undefined ? "" : "invisible"
                        }`}
                      />
                    </button>
                    {roots.map((r) => {
                      const active = selectedRootId === r.id;
                      return (
                        <button
                          key={r.id}
                          type="button"
                          onClick={() => {
                            setSelectedRootId(r.id);
                            setOpenMenu(null);
                          }}
                          className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                            active
                              ? "bg-secondary-container font-medium text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <span className="truncate">{r.name}</span>
                          <Check
                            className={`h-3.5 w-3.5 shrink-0 ${
                              active ? "" : "invisible"
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 阅读状态下拉胶囊（收起 4 项平铺按钮，对齐 Mihon 紧凑筛选条） */}
            <div ref={statusMenuRef} className="relative">
              <button
                type="button"
                onClick={() =>
                  setOpenMenu((m) => (m === "status" ? null : "status"))
                }
                title="按阅读状态筛选"
                className={`flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                  statusFilter !== "all"
                    ? "bg-secondary-container text-on-secondary-container"
                    : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                }`}
              >
                <span>{activeStatusTab.label}</span>
                <span className="font-mono text-[11px] opacity-75">
                  {activeTotal}
                </span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>

              {openMenu === "status" && (
                <div className="absolute top-10 left-0 z-40 w-max min-w-[128px] overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                  {STATUS_TABS.map((tab) => {
                    const active = statusFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => {
                          setStatusFilter(tab.id);
                          setOpenMenu(null);
                        }}
                        className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                          active
                            ? "bg-secondary-container font-medium text-on-secondary-container"
                            : "text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <span>{tab.label}</span>
                        <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums opacity-80">
                          <span className="min-w-[3ch] text-right">
                            {counts[tab.id]}
                          </span>
                          <Check
                            className={`h-3.5 w-3.5 shrink-0 ${
                              active ? "" : "invisible"
                            }`}
                          />
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 合并的「好本子 / 个人清单」标记簇 */}
            <div className="flex h-8 items-center gap-0.5 rounded-full bg-surface-container-high p-0.5">
              <button
                type="button"
                onClick={() =>
                  applyMarkSelection(
                    markMode === "good_doujin" ? "none" : "good_doujin",
                    undefined,
                  )
                }
                title="筛出含「珍藏」篇目的作品"
                className={`flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors ${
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

              <div className="h-3.5 w-px bg-outline-variant/50" />

              <div ref={plMenuRef} className="relative">
                {(() => {
                  const isFlagLegacy =
                    markMode === "flagged" && !activePersonalList;
                  const ActivePlIcon = activePersonalList
                    ? getPersonalListIcon(activePersonalList.icon_key)
                    : isFlagLegacy
                      ? Flag
                      : List;
                  const activePlColor = activePersonalList
                    ? getPersonalListColor(activePersonalList.color_key)
                    : null;
                  const isListActive = Boolean(activePersonalList) || isFlagLegacy;
                  return (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenMenu((m) =>
                          m === "personal_list" ? null : "personal_list",
                        )
                      }
                      title="按个人清单筛选藏库"
                      className={`flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors ${
                        isListActive
                          ? "bg-surface-container-highest text-on-surface"
                          : "text-on-surface-variant hover:text-on-surface"
                      }`}
                    >
                      <ActivePlIcon
                        className={`h-3.5 w-3.5 ${
                          activePlColor
                            ? activePlColor.textClass
                            : isFlagLegacy
                              ? "text-flag"
                              : ""
                        }`}
                        fill={isFlagLegacy ? "currentColor" : "none"}
                      />
                      <span className="max-w-20 truncate">
                        {activePersonalList
                          ? activePersonalList.name
                          : isFlagLegacy
                            ? "标记清单"
                            : "清单"}
                      </span>
                      <ChevronDown className="h-3 w-3 opacity-70" />
                    </button>
                  );
                })()}

                {openMenu === "personal_list" && (
                  <div className="absolute top-9 left-0 z-40 w-max min-w-[160px] max-w-64 overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                    <button
                      type="button"
                      onClick={() => {
                        applyMarkSelection("none", undefined);
                        setOpenMenu(null);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                        markMode !== "flagged" &&
                        selectedPersonalListId === undefined
                          ? "bg-secondary-container font-medium text-on-secondary-container"
                          : "text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <List
                          className={`h-3.5 w-3.5 shrink-0 ${
                            markMode !== "flagged" &&
                            selectedPersonalListId === undefined
                              ? "text-on-secondary-container"
                              : "text-on-surface-variant"
                          }`}
                        />
                        <span>不限清单</span>
                      </span>
                      <Check
                        className={`h-3.5 w-3.5 shrink-0 ${
                          markMode !== "flagged" &&
                          selectedPersonalListId === undefined
                            ? ""
                            : "invisible"
                        }`}
                      />
                    </button>

                    {personalLists.length > 0 && (
                      <div className="my-1 h-px bg-outline-variant/40" />
                    )}

                    {personalLists.map((pl) => {
                      const active = selectedPersonalListId === pl.id;
                      const Icon = getPersonalListIcon(pl.icon_key);
                      const color = getPersonalListColor(pl.color_key);
                      return (
                        <button
                          key={pl.id}
                          type="button"
                          onClick={() => {
                            applyMarkSelection(
                              "none",
                              active ? undefined : pl.id,
                            );
                            setOpenMenu(null);
                          }}
                          className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                            active
                              ? "bg-secondary-container font-medium text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Icon
                              className={`h-3.5 w-3.5 shrink-0 ${color.textClass}`}
                            />
                            <span className="truncate">{pl.name}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums opacity-75">
                            <span className="min-w-[2ch] text-right">
                              {pl.item_count}
                            </span>
                            <Check
                              className={`h-3.5 w-3.5 shrink-0 ${
                                active ? "" : "invisible"
                              }`}
                            />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Mihon 同款 Split Sort Pill（左侧 2 级排序菜单 | 右侧升降序切换） */}
            <div ref={sortMenuRef} className="relative">
              <div className="flex h-8 items-center rounded-full bg-surface-container-high">
                <button
                  type="button"
                  onClick={() => {
                    setSortMenuSubpage("root");
                    setOpenMenu((m) => (m === "sort" ? null : "sort"));
                  }}
                  title="选择排序依据"
                  className="flex h-full cursor-pointer items-center gap-1.5 rounded-l-full pr-2 pl-3 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
                >
                  <SortKeyGlyph sort={sort} className="h-3.5 w-3.5" />
                  <span>{sortShortLabel(sort)}</span>
                </button>
                <div className="h-3.5 w-px bg-outline-variant/60" />
                <button
                  type="button"
                  onClick={toggleSortDirection}
                  title={
                    sortDir === "desc"
                      ? "当前降序，点击切为升序"
                      : "当前升序，点击切为降序"
                  }
                  className="flex h-full w-7 cursor-pointer items-center justify-center rounded-r-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                >
                  {sortDir === "desc" ? (
                    <ArrowDown className="h-3.5 w-3.5" />
                  ) : (
                    <ArrowUp className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>

              {openMenu === "sort" && (
                <div className="absolute top-10 left-0 z-40 w-max min-w-[126px] overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                  {sortMenuSubpage === "root" ? (
                    <>
                      <button
                        type="button"
                        onClick={() => handleSelectSort("title")}
                        className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                          sort === "title"
                            ? "bg-secondary-container font-medium text-on-secondary-container"
                            : "text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <ArrowDownAZ className="h-3.5 w-3.5 shrink-0" />
                          标题
                        </span>
                        <Check
                          className={`h-3.5 w-3.5 shrink-0 ${
                            sort === "title" ? "" : "invisible"
                          }`}
                        />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleSelectSort("chapters")}
                        className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                          sort === "chapters"
                            ? "bg-secondary-container font-medium text-on-secondary-container"
                            : "text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <Hash className="h-3.5 w-3.5 shrink-0" />
                          篇数
                        </span>
                        <Check
                          className={`h-3.5 w-3.5 shrink-0 ${
                            sort === "chapters" ? "" : "invisible"
                          }`}
                        />
                      </button>

                      {availableDateAxes.length <= 1 ? (
                        <button
                          type="button"
                          onClick={() => handleSelectSort("updated")}
                          className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                            isDateSort(sort)
                              ? "bg-secondary-container font-medium text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <Calendar className="h-3.5 w-3.5 shrink-0" />
                            导入日期
                          </span>
                          <Check
                            className={`h-3.5 w-3.5 shrink-0 ${
                              isDateSort(sort) ? "" : "invisible"
                            }`}
                          />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setSortMenuSubpage("dates")}
                          className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                            isDateSort(sort)
                              ? "bg-secondary-container font-medium text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <Calendar className="h-3.5 w-3.5 shrink-0" />
                            日期
                            {isDateSort(sort) && (
                              <span className="text-[10px] opacity-75">
                                · {dateAxisFullLabel(normalizeDateSort(sort))}
                              </span>
                            )}
                          </span>
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-70" />
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setSortMenuSubpage("root")}
                        className="flex w-full cursor-pointer items-center gap-1.5 whitespace-nowrap border-b border-outline-variant/40 px-3 py-1.5 text-left text-xs font-medium text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        <ChevronLeft className="h-3.5 w-3.5 shrink-0" />
                        <span>按日期排序</span>
                      </button>
                      {availableDateAxes.map((axis) => {
                        const active =
                          isDateSort(sort) && normalizeDateSort(sort) === axis;
                        return (
                          <button
                            key={axis}
                            type="button"
                            onClick={() => handleSelectSort(axis)}
                            className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                              active
                                ? "bg-secondary-container font-medium text-on-secondary-container"
                                : "text-on-surface hover:bg-surface-container-highest"
                            }`}
                          >
                            <span className="flex items-center gap-2">
                              <DateAxisGlyph axis={axis} />
                              {dateAxisFullLabel(axis)}
                            </span>
                            <Check
                              className={`h-3.5 w-3.5 shrink-0 ${
                                active ? "" : "invisible"
                              }`}
                            />
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              )}
            </div>

            {activeTagFilter && (
              <button
                type="button"
                onClick={onClearTagFilter}
                className="flex h-7 cursor-pointer items-center gap-1 rounded-full bg-primary-container px-2.5 text-xs font-medium text-on-primary-container"
              >
                <span>
                  {activeTagFilter.namespace}:{activeTagFilter.name}
                </span>
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          {/* 右侧：随机分组胶囊 | 视图布局下拉 + 扫描本地藏库 */}
          <div className="flex shrink-0 items-center gap-1.5">
            {/* 合并的随机 Split Pill（左：按当前筛选随机 | 右：珍藏随机） */}
            <div className="flex h-8 items-center rounded-full bg-primary text-on-primary">
              <button
                type="button"
                onClick={() => onRandomPick(currentFilteredRandomScope())}
                title={`按当前筛选随机打开 (${formatShortcutLabel(shortcuts.randomFiltered)})`}
                className="flex h-full cursor-pointer items-center gap-1.5 rounded-l-full pr-2.5 pl-3.5 text-xs font-medium transition-colors hover:bg-on-primary/10"
              >
                <DiceIcon className="h-4 w-4" />
                <span>随机</span>
              </button>
              <div className="h-3.5 w-px bg-on-primary/25" />
              <button
                type="button"
                onClick={() => onRandomPick(currentGoodDoujinRandomScope())}
                title={`从「珍藏」随机打开 (${formatShortcutLabel(shortcuts.randomGoodDoujin)})`}
                aria-label="从珍藏随机打开"
                className="flex h-full cursor-pointer items-center justify-center rounded-r-full pr-3 pl-2.5 transition-colors hover:bg-on-primary/10"
              >
                <DiceHeartIcon className="h-[17px] w-[17px]" />
              </button>
            </div>

            <div className="mx-0.5 h-4 w-px bg-outline-variant/50" />

            {/* 视图布局下拉胶囊（带下拉箭头提示菜单） */}
            <div ref={viewMenuRef} className="relative">
              <button
                type="button"
                onClick={() =>
                  setOpenMenu((m) => (m === "view" ? null : "view"))
                }
                title={`视图布局：${
                  displayMode === "compact"
                    ? "紧凑网格"
                    : displayMode === "comfortable"
                      ? "舒适网格"
                      : "列表模式"
                }（点击切换）`}
                aria-label="切换视图布局"
                className={`flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 transition-colors ${
                  openMenu === "view"
                    ? "bg-secondary-container text-on-secondary-container"
                    : "bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                }`}
              >
                <ActiveViewIcon className="h-3.5 w-3.5" />
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>
              {openMenu === "view" && (
                <div className="absolute top-10 right-0 z-40 w-max min-w-[126px] overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                  {(
                    [
                      { id: "compact", icon: LayoutGrid, label: "紧凑网格" },
                      { id: "comfortable", icon: Rows3, label: "舒适网格" },
                      { id: "list", icon: List, label: "列表模式" },
                    ] as const
                  ).map(({ id, icon: Icon, label }) => {
                    const active = displayMode === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          updateDisplayMode(id);
                          setOpenMenu(null);
                        }}
                        className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                          active
                            ? "bg-secondary-container font-medium text-on-secondary-container"
                            : "text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <Icon className="h-3.5 w-3.5 shrink-0" />
                          {label}
                        </span>
                        <Check
                          className={`h-3.5 w-3.5 shrink-0 ${
                            active ? "" : "invisible"
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onScanAll}
              disabled={scanning}
              title={
                scanning
                  ? "正在扫描本地藏库…"
                  : "扫描本地藏库（检查新增或变动文件）"
              }
              aria-label="扫描本地藏库"
              className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-70 ${
                scanning
                  ? "bg-primary-container/60 text-primary"
                  : "bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              }`}
            >
              <FolderSync
                className={`h-3.5 w-3.5 ${scanning ? "animate-pulse" : ""}`}
              />
            </button>
          </div>
        </div>

        {/* 仅当已建立自定义书架分类时才按需展示分类 Tab 条，避免无分类时白占一整行 */}
        {categories.length > 0 && (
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
                    setCategoryMenu({
                      x: e.clientX,
                      y: e.clientY,
                      category: cat,
                    });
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
        )}
      </header>

      {/* 主画廊内容区（支持空白区拉框多选 + Ctrl+滚轮实时缩放列宽） */}
      <div
        ref={galleryScrollRef}
        onPointerDown={marquee.onContainerPointerDown}
        className="min-h-0 flex-1 overflow-y-auto p-4"
      >
        {works.length === 0 && !loading ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            没有匹配的作品
          </div>
        ) : (
          (() => {
            const renderWorkList = (items: WorkSummary[]) => (
              <div className="flex w-full shrink-0 flex-col divide-y divide-outline-variant/35 overflow-hidden rounded-xl border border-outline-variant/45 bg-surface-container-low">
                {items.map((work, idx) => {
                  const isLatestOpened = work.id === latestOpenedWorkId;
                  const locatedSeq =
                    locateHighlight?.workId === work.id
                      ? locateHighlight.seq
                      : null;
                  const isFinished = work.read_status === "finished";
                  const isSelected = marquee.selectedIds.has(work.id);
                  const navIdx = navIndexMap.get(work.id) ?? idx;
                  const isKbFocused = kbNav.activeFocusIndex === navIdx;
                  const pct =
                    work.chapter_count > 0
                      ? Math.round(
                          (work.read_chapter_count / work.chapter_count) * 100,
                        )
                      : 0;
                  return (
                    <div
                      key={work.id}
                      data-selectable-card="true"
                      data-selectable-id={work.id}
                      data-kb-nav-index={navIdx}
                      onClick={(e) => {
                        if (marquee.handleItemClick(e, work.id)) return;
                        handleCardClick(work);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setContextMenu({ x: e.clientX, y: e.clientY, work });
                      }}
                      className={`group relative flex min-h-[68px] shrink-0 cursor-pointer items-center gap-3.5 px-4 py-2 transition-colors select-none ${
                        isSelected
                          ? SELECTED_LIST_ROW_CLASS
                          : isKbFocused
                            ? "bg-secondary-container/50 ring-2 ring-inset ring-primary/85"
                            : "hover:bg-surface-container-high"
                      }`}
                    >
                      {locatedSeq !== null && (
                        <span
                          key={locatedSeq}
                          aria-hidden="true"
                          className="animate-locate-focus pointer-events-none absolute inset-0 z-20 rounded"
                        />
                      )}
                      {marquee.selectionMode && (
                        <span
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                            isSelected
                              ? SELECTED_CHECK_BADGE_CLASS
                              : "border-outline-variant"
                          }`}
                        >
                          {isSelected && (
                            <Check className="h-2.5 w-2.5" strokeWidth={3} />
                          )}
                        </span>
                      )}
                      <CoverImage
                        src={workCoverUrl(work.id, work.cover_version)}
                        alt={work.display_title}
                        eager={idx < 24}
                        className="h-14 w-10 shrink-0 rounded-md"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span
                            className={`truncate text-sm font-medium ${
                              isFinished
                                ? "text-on-surface-variant"
                                : "text-on-surface"
                            }`}
                          >
                            {work.display_title}
                          </span>
                          {work.good_doujin_count > 0 && (
                            <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[11px] text-good-doujin">
                              <Heart className="h-3 w-3" fill="currentColor" />
                              {work.good_doujin_count}
                            </span>
                          )}
                          {work.flagged_count > 0 && (
                            <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[11px] text-flag">
                              <Flag className="h-3 w-3" fill="currentColor" />
                              {work.flagged_count}
                            </span>
                          )}
                          {isLatestOpened && (
                            <span
                              title="最近打开"
                              className="inline-flex shrink-0 items-center text-primary"
                            >
                              <Clock className="h-3.5 w-3.5" />
                            </span>
                          )}
                        </div>
                        {work.is_single_chapter &&
                          work.display_title !== work.original_title && (
                            <div className="mt-0.5 truncate text-[11px] text-on-surface-variant/75">
                              {work.original_title}
                            </div>
                          )}
                        {work.matched_chapter_title && (
                          <div className="mt-0.5 truncate text-[11px] text-primary">
                            命中篇目：{work.matched_chapter_title}
                          </div>
                        )}
                      </div>

                      {/* 桌面宽屏进度条 + 篇目数 + 悬停直开按钮 */}
                      <div className="flex shrink-0 items-center gap-3">
                        <div className="hidden w-24 items-center sm:flex">
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-container-highest">
                            <div
                              className={`h-full rounded-full ${
                                isFinished ? "bg-tertiary" : "bg-primary"
                              }`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>

                        <span
                          className={`min-w-[54px] rounded-md px-2 py-0.5 text-center font-mono text-xs ${
                            isFinished
                              ? "bg-tertiary/15 text-tertiary"
                              : "bg-surface-container-highest text-on-surface-variant"
                          }`}
                        >
                          {work.read_chapter_count}/{work.chapter_count}
                        </span>

                        {!marquee.selectionMode && (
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
                            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant opacity-0 transition-all group-hover:opacity-100 hover:bg-primary hover:text-on-primary"
                          >
                            <Play
                              className="h-3.5 w-3.5 translate-x-[0.5px]"
                              fill="currentColor"
                            />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            );

            const renderWorkGrid = (items: WorkSummary[]) => (
              <div className="grid shrink-0 gap-3" style={gridStyle}>
                {items.map((work, idx) => {
                  const isLatestOpened = work.id === latestOpenedWorkId;
                  const locatedSeq =
                    locateHighlight?.workId === work.id
                      ? locateHighlight.seq
                      : null;
                  const isFinished = work.read_status === "finished";
                  const isSelected = marquee.selectedIds.has(work.id);
                  const navIdx = navIndexMap.get(work.id) ?? idx;
                  const isKbFocused = kbNav.activeFocusIndex === navIdx;
                  return (
                    <article
                      key={work.id}
                      data-selectable-card="true"
                      data-selectable-id={work.id}
                      data-kb-nav-index={navIdx}
                      onClick={(e) => {
                        if (marquee.handleItemClick(e, work.id)) return;
                        handleCardClick(work);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setContextMenu({ x: e.clientX, y: e.clientY, work });
                      }}
                      className={`group relative flex cursor-pointer flex-col rounded transition-transform duration-200 select-none ${
                        isSelected
                          ? SELECTED_GRID_CARD_CLASS
                          : isKbFocused
                            ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
                            : ""
                      } ${locatedSeq !== null ? "z-10 scale-[1.018]" : ""}`}
                    >
                      {locatedSeq !== null && (
                        <span
                          key={locatedSeq}
                          aria-hidden="true"
                          className="animate-locate-focus pointer-events-none absolute -inset-1 z-20 rounded-md"
                        />
                      )}
                      <div
                        data-cover-anchor="true"
                        className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container"
                      >
                        <CoverImage
                          src={workCoverUrl(work.id, work.cover_version)}
                          alt={work.display_title}
                          eager={idx < 36}
                          className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                        {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}

                        {/* 多选勾选角标 */}
                        {marquee.selectionMode && (
                          <div
                            className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                              isSelected
                                ? SELECTED_CHECK_BADGE_CLASS
                                : UNSELECTED_CHECK_BADGE_CLASS
                            }`}
                          >
                            {isSelected && (
                              <Check className="h-3 w-3" strokeWidth={3} />
                            )}
                          </div>
                        )}

                        {/* 左上角仅在名下有好本子/标记篇目时静默提示 */}
                        {!marquee.selectionMode &&
                          (work.good_doujin_count > 0 ||
                            work.flagged_count > 0) && (
                            <div className="absolute top-1 left-1 flex items-center gap-1 rounded bg-cover-badge-bg px-1.5 py-0.5">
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

                        {/* 右上角 Mihon 同款紧贴边角深半透明「已读/总篇」角标 */}
                        <div
                          className={`absolute top-0 right-0 rounded-none rounded-bl bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[11px] font-medium ${
                            isFinished ? "text-tertiary" : "text-cover-badge-fg"
                          }`}
                        >
                          {work.read_chapter_count}/{work.chapter_count}
                        </div>

                        {/* 搜索命中篇目提示角标（主标题未直接命中时） */}
                        {work.matched_chapter_title && (
                          <div
                            title={`命中篇目：${work.matched_chapter_title}`}
                            className={`pointer-events-none absolute inset-x-1.5 flex items-center gap-1 rounded bg-cover-badge-bg px-1.5 py-0.5 text-[10px] text-primary ${
                              displayMode === "compact"
                                ? "bottom-11"
                                : "bottom-1.5"
                            }`}
                          >
                            <Search className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">
                              {work.matched_chapter_title}
                            </span>
                          </div>
                        )}

                        {/* 右下角：最近打开时钟角标 + 悬停继续阅读按钮 */}
                        {isLatestOpened && (
                          <div
                            title="最近打开"
                            className={`absolute right-1.5 bottom-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-cover-badge-bg text-cover-badge-fg transition-opacity ${
                              marquee.selectionMode
                                ? ""
                                : "group-hover:opacity-0"
                            }`}
                          >
                            <Clock className="h-3.5 w-3.5" />
                          </div>
                        )}

                        {!marquee.selectionMode && (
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
                        )}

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
            );

            if (groupedByDate) {
              return (
                <div className="flex flex-col gap-5">
                  {groupedByDate.map((sec) => (
                    <section key={sec.label} className="flex flex-col gap-2.5">
                      <div className="flex items-center gap-2 px-0.5">
                        <h2 className="text-xs font-medium text-on-surface-variant">
                          {sec.label}
                        </h2>
                        <span className="font-mono text-[11px] text-on-surface-variant/60">
                          {sec.items.length}
                        </span>
                      </div>
                      {displayMode === "list"
                        ? renderWorkList(sec.items)
                        : renderWorkGrid(sec.items)}
                    </section>
                  ))}
                </div>
              );
            }

            return displayMode === "list"
              ? renderWorkList(works)
              : renderWorkGrid(works);
          })()
        )}
      </div>

      {/* 框选矩形遮罩 */}
      <MarqueeOverlay overlayRef={marquee.overlayRef} />

      {/* Ctrl+滚轮 密度缩放轻提示 */}
      {densityToast && (
        <div className="pointer-events-none fixed right-6 bottom-6 z-50 rounded-full bg-surface-container-highest/95 px-3.5 py-1.5 font-mono text-xs text-on-surface shadow-lg">
          {densityToast}
        </div>
      )}

      {/* 本库多选悬浮批量操作条 */}
      {marquee.selectionMode && (
        <SelectionActionBar
          selectedCount={marquee.selectedCount}
          unitLabel="部"
          onSelectAll={marquee.selectAll}
          onInvertSelection={marquee.invertSelection}
          onClear={marquee.clearSelection}
          actions={[
            {
              id: "category",
              label: "书架分类",
              icon: <Tag className="h-3.5 w-3.5" />,
              onClick: () =>
                setBatchCategoryWorkIds(Array.from(marquee.selectedIds)),
            },
            {
              id: "personal_list",
              label: "个人清单",
              icon: <ListPlus className="h-3.5 w-3.5" />,
              onClick: () =>
                setBatchListWorkIds(Array.from(marquee.selectedIds)),
            },
          ]}
          menus={[
            {
              id: "read_state",
              label: "阅读状态",
              icon: <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />,
              options: [
                {
                  id: "mark_read",
                  label: "全部标为已读",
                  icon: <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />,
                  onClick: () => {
                    const ids = Array.from(marquee.selectedIds);
                    void (async () => {
                      try {
                        const details = await Promise.all(
                          ids.map((wid) =>
                            fetchWorkDetail(wid).catch(() => null),
                          ),
                        );
                        const snaps: ChapterSnapshotEntry[] = details.flatMap(
                          (d) =>
                            (d?.chapters ?? []).map((c) => ({
                              chapter_id: c.id,
                              restore_read_state: true,
                              is_read: c.is_read,
                              read_page: c.read_page,
                              marked_read_at: c.marked_read_at,
                              last_read_at: c.last_read_at,
                            })),
                        );
                        await batchWorks({
                          work_ids: ids,
                          action: "set_read_state",
                          is_read: true,
                        });
                        marquee.clearSelection();
                        void loadData();
                        if (snaps.length > 0) {
                          onShowUndo(
                            `已将 ${ids.length} 部全部标为已读`,
                            async () => {
                              await restoreChaptersSnapshot(snaps);
                            },
                          );
                        } else {
                          onNotify(`已将 ${ids.length} 部全部标为已读`);
                        }
                      } catch {
                        // ignore
                      }
                    })();
                  },
                },
                {
                  id: "mark_unread",
                  label: "全部标为未读",
                  icon: <Circle className="h-3.5 w-3.5" />,
                  onClick: () => {
                    const ids = Array.from(marquee.selectedIds);
                    void (async () => {
                      try {
                        const details = await Promise.all(
                          ids.map((wid) =>
                            fetchWorkDetail(wid).catch(() => null),
                          ),
                        );
                        const snaps: ChapterSnapshotEntry[] = details.flatMap(
                          (d) =>
                            (d?.chapters ?? []).map((c) => ({
                              chapter_id: c.id,
                              restore_read_state: true,
                              is_read: c.is_read,
                              read_page: c.read_page,
                              marked_read_at: c.marked_read_at,
                              last_read_at: c.last_read_at,
                            })),
                        );
                        await batchWorks({
                          work_ids: ids,
                          action: "set_read_state",
                          is_read: false,
                        });
                        marquee.clearSelection();
                        void loadData();
                        if (snaps.length > 0) {
                          onShowUndo(
                            `已将 ${ids.length} 部全部标为未读`,
                            async () => {
                              await restoreChaptersSnapshot(snaps);
                            },
                          );
                        } else {
                          onNotify(`已将 ${ids.length} 部全部标为未读`);
                        }
                      } catch {
                        // ignore
                      }
                    })();
                  },
                },
              ],
            },
          ]}
          dangerAction={{
            label: "回收站",
            icon: <Trash2 className="h-3.5 w-3.5" />,
            onClick: () =>
              setBatchTrashingWorkIds(Array.from(marquee.selectedIds)),
          }}
        />
      )}

      {/* 批量设置分类弹窗 */}
      {batchCategoryWorkIds && batchCategoryWorkIds.length > 0 && (
        <CategoryPickerModal
          workIds={batchCategoryWorkIds}
          workTitle={`已选 ${batchCategoryWorkIds.length} 部作品（将追加到所选分类）`}
          onSaved={() => {
            setBatchCategoryWorkIds(null);
            marquee.clearSelection();
            void loadCategories();
            void loadData();
          }}
          onClose={() => setBatchCategoryWorkIds(null)}
        />
      )}

      {/* 批量加入清单弹窗 */}
      {batchListWorkIds && batchListWorkIds.length > 0 && (
        <PersonalListPickerModal
          target={{
            kind: "batch_works",
            workIds: batchListWorkIds,
            title: `已选 ${batchListWorkIds.length} 部作品`,
          }}
          onSaved={() => {
            setBatchListWorkIds(null);
            marquee.clearSelection();
            void loadCategories();
            void loadData();
          }}
          onClose={() => setBatchListWorkIds(null)}
        />
      )}

      {/* 批量移入回收站确认弹窗 */}
      {batchTrashingWorkIds && batchTrashingWorkIds.length > 0 && (
        <ConfirmDialog
          title={`确认将已选 ${batchTrashingWorkIds.length} 部作品移入回收站？`}
          description="所选作品对应的本地目录与文件将移入 Windows 系统回收站（可从回收站还原），并从书库移除。"
          detail={`共 ${batchTrashingWorkIds.length} 部作品`}
          confirmLabel="移入回收站"
          danger
          onConfirm={() => {
            const ids = batchTrashingWorkIds;
            setBatchTrashingWorkIds(null);
            void batchWorks({ work_ids: ids, action: "trash" })
              .then((res) => {
                marquee.clearSelection();
                onNotify(`已将 ${res.affected} 部作品移入系统回收站`);
                onLibraryChanged();
                void loadCategories();
                void loadData();
              })
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "移入回收站失败"),
              );
          }}
          onCancel={() => setBatchTrashingWorkIds(null)}
        />
      )}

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
          title="重命名书架分类"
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
