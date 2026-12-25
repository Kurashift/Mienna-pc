import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import {
  ArrowDownAZ,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Edit3,
  Folder,
  FolderInput,
  FolderOpen,
  Heart,
  Layers,
  LayoutGrid,
  List,
  ListPlus,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  batchChapters,
  chapterCoverUrl,
  createPersonalList,
  deletePersonalList,
  deletePersonalListItem,
  fetchGoodDoujins,
  fetchPersonalListItems,
  fetchPersonalLists,
  fetchReadReview,
  folderCoverUrl,
  getLibrarySourceMode,
  movePersonalListItems,
  removePersonalListItems,
  reorderPersonalLists,
  restoreChaptersSnapshot,
  restorePersonalListItems,
  setChapterGoodDoujin,
  updateChapterProgress,
  updatePersonalList,
  updatePersonalListItemNote,
  workCoverUrl,
  type ChapterItem,
  type LibrarySourceMode,
  type PersonalListColorKey,
  type PersonalListEntry,
  type PersonalListIconKey,
  type PersonalListSummary,
  type RandomPickRequest,
} from "../api/client";
import { useGridDensity } from "../hooks/useGridDensity";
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
import { SelectionActionBar } from "./SelectionActionBar";
import { DiceHeartIcon } from "./MihonIcons";
import {
  PersonalListEditorModal,
  type PersonalListEditorDraft,
} from "./PersonalListEditorModal";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import {
  getPersonalListColor,
  getPersonalListIcon,
} from "./personalListTheme";

type ActiveTabMode =
  | { kind: "list"; listId: number }
  | { kind: "good_doujin" }
  | { kind: "read_review" };

type ListsViewMode = "grid" | "list";
type ListsSortMode = "recent" | "title" | "group_by_work";

interface PersonalListsViewProps {
  onOpenReader: (chapterId: number, initialPage?: number) => void;
  onOpenWork: (workId: number) => void;
  onRandomPick?: (scope: RandomPickRequest) => void;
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

interface ListEditorState {
  mode: "create" | "edit";
  listId?: number;
  name: string;
  colorKey: PersonalListColorKey;
  iconKey: PersonalListIconKey;
}

type CollapsedListNode =
  | { kind: "entry"; entry: PersonalListEntry }
  | {
      kind: "folder_group";
      key: string;
      folderId: number | null;
      folderRelPath: string;
      folderTitle: string;
      episodeTotal: number | null;
      workId: number;
      workTitle: string;
      entries: PersonalListEntry[];
    };

type CollapsedChapterNode =
  | { kind: "chapter"; chapter: ChapterItem }
  | {
      kind: "folder_group";
      key: string;
      folderId: number | null;
      folderRelPath: string;
      folderTitle: string;
      workId: number;
      workTitle: string;
      chapters: ChapterItem[];
    };

function collapseListEntries(items: PersonalListEntry[]): CollapsedListNode[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.chapter_id !== null && item.folder_rel_path) {
      counts.set(item.folder_rel_path, (counts.get(item.folder_rel_path) ?? 0) + 1);
    }
  }
  const grouped = new Map<string, PersonalListEntry[]>();
  const out: CollapsedListNode[] = [];
  for (const item of items) {
    const fRel = item.chapter_id !== null ? item.folder_rel_path ?? null : null;
    if (fRel && (counts.get(fRel) ?? 0) >= 2) {
      let bucket = grouped.get(fRel);
      if (!bucket) {
        bucket = [];
        grouped.set(fRel, bucket);
        out.push({
          kind: "folder_group",
          key: `fl:${fRel}`,
          folderId: item.folder_id ?? null,
          folderRelPath: fRel,
          folderTitle: item.folder_display_title ?? fRel,
          episodeTotal: item.folder_episode_total ?? null,
          workId: item.work_id,
          workTitle: item.work_title,
          entries: bucket,
        });
      }
      bucket.push(item);
    } else {
      out.push({ kind: "entry", entry: item });
    }
  }
  return out;
}

function collapseChapters(items: ChapterItem[]): CollapsedChapterNode[] {
  const counts = new Map<string, number>();
  for (const ch of items) {
    if (ch.folder_rel_path) {
      counts.set(ch.folder_rel_path, (counts.get(ch.folder_rel_path) ?? 0) + 1);
    }
  }
  const grouped = new Map<string, ChapterItem[]>();
  const out: CollapsedChapterNode[] = [];
  for (const ch of items) {
    const fRel = ch.folder_rel_path ?? null;
    if (fRel && (counts.get(fRel) ?? 0) >= 2) {
      let bucket = grouped.get(fRel);
      if (!bucket) {
        bucket = [];
        grouped.set(fRel, bucket);
        out.push({
          kind: "folder_group",
          key: `fc:${fRel}`,
          folderId: ch.folder_id ?? null,
          folderRelPath: fRel,
          folderTitle: ch.folder_display_title ?? fRel,
          workId: ch.work_id,
          workTitle: ch.work_title,
          chapters: bucket,
        });
      }
      bucket.push(ch);
    } else {
      out.push({ kind: "chapter", chapter: ch });
    }
  }
  return out;
}

const zhNaturalCollator = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});

function viewStorageKey(kind: ActiveTabMode["kind"]): string {
  return `mienna.lists.viewMode.${kind}`;
}

function sortStorageKey(kind: ActiveTabMode["kind"]): string {
  return `mienna.lists.sortMode.${kind}`;
}

function loadViewMode(kind: ActiveTabMode["kind"]): ListsViewMode {
  try {
    const raw = localStorage.getItem(viewStorageKey(kind));
    if (raw === "grid" || raw === "list") return raw;
  } catch {
    // ignore
  }
  // 好本子 / 已读完 / 自定义清单默认均采用高密度封面网格，充分释放大横屏视觉效率
  return "grid";
}

function loadSortMode(kind: ActiveTabMode["kind"]): ListsSortMode {
  try {
    const raw = localStorage.getItem(sortStorageKey(kind));
    if (raw === "recent" || raw === "title" || raw === "group_by_work") {
      return raw;
    }
  } catch {
    // ignore
  }
  return "recent";
}

function formatDateShort(ms: number | null): string {
  if (!ms || ms <= 0) return "";
  return new Date(ms).toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
  });
}

interface PersonalListsCache {
  sourceMode: LibrarySourceMode;
  lists: PersonalListSummary[] | null;
  activeTab: ActiveTabMode | null;
  listItemsByKey: Map<string, PersonalListEntry[]>;
  chapterItemsByKey: Map<string, ChapterItem[]>;
}

const personalListsCache: PersonalListsCache = {
  sourceMode: getLibrarySourceMode(),
  lists: null,
  activeTab: null,
  listItemsByKey: new Map(),
  chapterItemsByKey: new Map(),
};

function ensurePersonalListsCacheMode(): PersonalListsCache {
  const mode = getLibrarySourceMode();
  if (personalListsCache.sourceMode !== mode) {
    personalListsCache.sourceMode = mode;
    personalListsCache.lists = null;
    personalListsCache.activeTab = null;
    personalListsCache.listItemsByKey.clear();
    personalListsCache.chapterItemsByKey.clear();
  }
  return personalListsCache;
}

function personalListTabCacheKey(tab: ActiveTabMode): string {
  return tab.kind === "list" ? `list:${tab.listId}` : tab.kind;
}

export function PersonalListsView({
  onOpenReader,
  onOpenWork,
  onRandomPick,
  onNotify,
  onShowUndo,
  refreshSignal,
  returnAnchor = null,
  suspended = false,
  onFocusRail,
  enterFocusSignal = 0,
  clearFocusSignal = 0,
  onBackToLibrary,
}: PersonalListsViewProps) {
  const { shortcuts } = useShortcuts();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const cache = ensurePersonalListsCacheMode();
  const initialActiveTab: ActiveTabMode = (() => {
    const cachedTab = cache.activeTab;
    if (cachedTab) {
      if (
        cachedTab.kind !== "list" ||
        cache.lists?.some((l) => l.id === cachedTab.listId)
      ) {
        return cachedTab;
      }
    }
    if (cache.lists && cache.lists.length > 0) {
      return { kind: "list", listId: cache.lists[0].id };
    }
    return { kind: "good_doujin" };
  })();
  const initialReady = cache.lists !== null;
  const initialTabKey = personalListTabCacheKey(initialActiveTab);
  const initialListItems =
    initialActiveTab.kind === "list"
      ? cache.listItemsByKey.get(initialTabKey)
      : undefined;
  const initialChapterItems =
    initialActiveTab.kind !== "list"
      ? cache.chapterItemsByKey.get(initialTabKey)
      : undefined;
  const hasInitialContent =
    initialReady &&
    (initialActiveTab.kind === "list"
      ? initialListItems !== undefined
      : initialChapterItems !== undefined);

  const [lists, setLists] = useState<PersonalListSummary[]>(cache.lists ?? []);
  const [activeTab, setActiveTab] = useState<ActiveTabMode>(initialActiveTab);
  const [tabInitialized, setTabInitialized] = useState(initialReady);

  const [viewMode, setViewMode] = useState<ListsViewMode>(() =>
    loadViewMode(initialActiveTab.kind),
  );
  const [sortMode, setSortMode] = useState<ListsSortMode>(() =>
    loadSortMode(initialActiveTab.kind),
  );

  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [granularity, setGranularity] = useState<"all" | "work" | "chapter">(
    "all",
  );

  const [listItems, setListItems] = useState<PersonalListEntry[]>(
    initialListItems ?? [],
  );
  const [chapterItems, setChapterItems] = useState<ChapterItem[]>(
    initialChapterItems ?? [],
  );
  const [loading, setLoading] = useState(!hasInitialContent);

  const [editor, setEditor] = useState<ListEditorState | null>(null);
  const [deletingList, setDeletingList] = useState<PersonalListSummary | null>(
    null,
  );
  const [editingNoteItem, setEditingNoteItem] =
    useState<PersonalListEntry | null>(null);
  const [movingItemIds, setMovingItemIds] = useState<{
    sourceListId: number;
    itemIds: number[];
  } | null>(null);
  const [pickerTarget, setPickerTarget] = useState<
    | { kind: "work"; workId: number; title: string }
    | { kind: "chapter"; chapterId: number; title: string }
    | { kind: "batch_chapters"; chapterIds: number[]; title: string }
    | null
  >(null);
  const [entryMenu, setEntryMenu] = useState<{
    x: number;
    y: number;
    entry: PersonalListEntry;
  } | null>(null);
  const [listTabMenu, setListTabMenu] = useState<{
    x: number;
    y: number;
    list: PersonalListSummary;
  } | null>(null);
  const [openToolbarMenu, setOpenToolbarMenu] = useState<
    "granularity" | "sort" | null
  >(null);
  const [draggedListId, setDraggedListId] = useState<number | null>(null);
  const [dragOverListId, setDragOverListId] = useState<number | null>(null);
  const granularityMenuRef = useRef<HTMLDivElement>(null);
  const sortMenuRef = useRef<HTMLDivElement>(null);
  const [chapterMenu, setChapterMenu] = useState<{
    x: number;
    y: number;
    chapter: ChapterItem;
  } | null>(null);
  const [folderNodeMenu, setFolderNodeMenu] = useState<
    | {
        kind: "list_folder";
        x: number;
        y: number;
        node: Extract<CollapsedListNode, { kind: "folder_group" }>;
      }
    | {
        kind: "chapter_folder";
        x: number;
        y: number;
        node: Extract<CollapsedChapterNode, { kind: "folder_group" }>;
      }
    | null
  >(null);
  const [openedFolderModal, setOpenedFolderModal] = useState<
    | {
        kind: "list";
        folderTitle: string;
        workId: number;
        workTitle: string;
        episodeTotal: number | null;
        entries: PersonalListEntry[];
      }
    | {
        kind: "chapters";
        folderTitle: string;
        workId: number;
        workTitle: string;
        chapters: ChapterItem[];
      }
    | null
  >(null);

  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setViewMode(loadViewMode(activeTab.kind));
    setSortMode(loadSortMode(activeTab.kind));
    setOpenToolbarMenu(null);
  }, [activeTab.kind]);

  useEffect(() => {
    if (!openToolbarMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        granularityMenuRef.current?.contains(target) ||
        sortMenuRef.current?.contains(target)
      ) {
        return;
      }
      setOpenToolbarMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenToolbarMenu(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openToolbarMenu]);

  const updateViewMode = (next: ListsViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(viewStorageKey(activeTab.kind), next);
    } catch {
      // ignore
    }
  };

  const updateSortMode = (next: ListsSortMode) => {
    setSortMode(next);
    try {
      localStorage.setItem(sortStorageKey(activeTab.kind), next);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedQuery(queryText.trim()),
      160,
    );
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const listsSeqRef = useRef(0);
  const contentSeqRef = useRef(0);
  const activeTabRef = useRef<ActiveTabMode>(activeTab);
  activeTabRef.current = activeTab;
  const tabInitializedRef = useRef(initialReady);

  useEffect(() => {
    if (!tabInitialized) return;
    ensurePersonalListsCacheMode().activeTab = activeTab;
  }, [activeTab, tabInitialized]);

  const loadLists = useCallback(async () => {
    const seq = ++listsSeqRef.current;
    try {
      const data = await fetchPersonalLists();
      if (seq !== listsSeqRef.current) return;
      const c = ensurePersonalListsCacheMode();
      c.lists = data;
      setLists(data);
      const currentTab = activeTabRef.current;
      if (!tabInitializedRef.current) {
        tabInitializedRef.current = true;
        const nextTab: ActiveTabMode =
          data.length > 0
            ? { kind: "list", listId: data[0].id }
            : { kind: "good_doujin" };
        c.activeTab = nextTab;
        setActiveTab(nextTab);
        setTabInitialized(true);
      } else if (
        currentTab.kind === "list" &&
        !data.some((l) => l.id === currentTab.listId)
      ) {
        const nextTab: ActiveTabMode =
          data.length > 0
            ? { kind: "list", listId: data[0].id }
            : { kind: "good_doujin" };
        c.activeTab = nextTab;
        setActiveTab(nextTab);
      }
    } catch {
      if (seq !== listsSeqRef.current) return;
      if (!tabInitializedRef.current) {
        tabInitializedRef.current = true;
        setTabInitialized(true);
      }
    }
  }, []);

  useEffect(() => {
    void loadLists();
  }, [loadLists, refreshSignal]);

  const loadContent = useCallback(async () => {
    if (!tabInitialized) return;
    const seq = ++contentSeqRef.current;
    const c = ensurePersonalListsCacheMode();
    const key = personalListTabCacheKey(activeTab);
    const q = debouncedQuery || undefined;

    // 命中内存缓存时直接先呈旧数据并静默刷新，杜绝切回清单/切 Tab 时闪「加载中…」
    if (!q) {
      if (activeTab.kind === "list") {
        const cached = c.listItemsByKey.get(key);
        if (cached !== undefined) {
          setListItems(cached);
          setChapterItems([]);
          setLoading(false);
        } else {
          setLoading(true);
        }
      } else {
        const cached = c.chapterItemsByKey.get(key);
        if (cached !== undefined) {
          setChapterItems(cached);
          setListItems([]);
          setLoading(false);
        } else {
          setLoading(true);
        }
      }
    } else {
      setLoading(true);
    }

    try {
      if (activeTab.kind === "list") {
        const items = await fetchPersonalListItems({
          list_id: activeTab.listId,
          q,
          granularity: "all",
        });
        if (seq !== contentSeqRef.current) return;
        if (!q) c.listItemsByKey.set(key, items);
        setListItems(items);
        setChapterItems([]);
      } else if (activeTab.kind === "good_doujin") {
        const items = await fetchGoodDoujins(q);
        if (seq !== contentSeqRef.current) return;
        if (!q) c.chapterItemsByKey.set(key, items);
        setChapterItems(items);
        setListItems([]);
      } else {
        const items = await fetchReadReview(q, 300);
        if (seq !== contentSeqRef.current) return;
        if (!q) c.chapterItemsByKey.set(key, items);
        setChapterItems(items);
        setListItems([]);
      }
    } finally {
      if (seq === contentSeqRef.current) {
        setLoading(false);
      }
    }
  }, [activeTab, debouncedQuery, tabInitialized]);

  useEffect(() => {
    void loadContent();
  }, [loadContent, refreshSignal]);

  const granularityCounts = useMemo(() => {
    let work = 0;
    let chapter = 0;
    for (const item of listItems) {
      if (item.chapter_id === null) work += 1;
      else chapter += 1;
    }
    return { all: listItems.length, work, chapter };
  }, [listItems]);

  const visibleListItems = useMemo(() => {
    const filtered =
      granularity === "work"
        ? listItems.filter((item) => item.chapter_id === null)
        : granularity === "chapter"
          ? listItems.filter((item) => item.chapter_id !== null)
          : listItems;
    if (sortMode === "title") {
      return [...filtered].sort((a, b) =>
        zhNaturalCollator.compare(
          a.chapter_title ?? a.work_title,
          b.chapter_title ?? b.work_title,
        ),
      );
    }
    return filtered;
  }, [listItems, granularity, sortMode]);

  const sortedChapterItems = useMemo(() => {
    if (sortMode === "title") {
      return [...chapterItems].sort((a, b) =>
        zhNaturalCollator.compare(a.display_title, b.display_title),
      );
    }
    return chapterItems;
  }, [chapterItems, sortMode]);

  const collapsedVisibleListNodes = useMemo(
    () => collapseListEntries(visibleListItems),
    [visibleListItems],
  );

  const collapsedSortedChapterNodes = useMemo(
    () => collapseChapters(sortedChapterItems),
    [sortedChapterItems],
  );

  const groupedListItems = useMemo(() => {
    if (sortMode !== "group_by_work") return null;
    const map = new Map<
      number,
      { workId: number; workTitle: string; items: PersonalListEntry[] }
    >();
    for (const entry of visibleListItems) {
      const existing = map.get(entry.work_id);
      if (existing) existing.items.push(entry);
      else {
        map.set(entry.work_id, {
          workId: entry.work_id,
          workTitle: entry.work_title,
          items: [entry],
        });
      }
    }
    return Array.from(map.values())
      .sort((a, b) => zhNaturalCollator.compare(a.workTitle, b.workTitle))
      .map((g) => ({ ...g, nodes: collapseListEntries(g.items) }));
  }, [visibleListItems, sortMode]);

  const groupedChapterItems = useMemo(() => {
    if (sortMode !== "group_by_work") return null;
    const map = new Map<
      number,
      { workId: number; workTitle: string; items: ChapterItem[] }
    >();
    for (const ch of sortedChapterItems) {
      const existing = map.get(ch.work_id);
      if (existing) existing.items.push(ch);
      else {
        map.set(ch.work_id, {
          workId: ch.work_id,
          workTitle: ch.work_title,
          items: [ch],
        });
      }
    }
    return Array.from(map.values())
      .sort((a, b) => zhNaturalCollator.compare(a.workTitle, b.workTitle))
      .map((g) => ({ ...g, nodes: collapseChapters(g.items) }));
  }, [sortedChapterItems, sortMode]);

  const listNodeSelectKey = (node: CollapsedListNode) =>
    node.kind === "entry" ? `e:${node.entry.id}` : node.key;
  const chapterNodeSelectKey = (node: CollapsedChapterNode) =>
    node.kind === "chapter" ? `c:${node.chapter.id}` : node.key;

  const visibleListNodesFlat = useMemo(
    () =>
      groupedListItems
        ? groupedListItems.flatMap((g) => g.nodes)
        : collapsedVisibleListNodes,
    [groupedListItems, collapsedVisibleListNodes],
  );

  const visibleChapterNodesFlat = useMemo(
    () =>
      groupedChapterItems
        ? groupedChapterItems.flatMap((g) => g.nodes)
        : collapsedSortedChapterNodes,
    [groupedChapterItems, collapsedSortedChapterNodes],
  );

  const orderedSelectableIds = useMemo(() => {
    if (activeTab.kind === "list") {
      return visibleListNodesFlat.map(listNodeSelectKey);
    }
    return visibleChapterNodesFlat.map(chapterNodeSelectKey);
  }, [activeTab.kind, visibleListNodesFlat, visibleChapterNodesFlat]);

  const navIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    orderedSelectableIds.forEach((key, i) => map.set(key, i));
    return map;
  }, [orderedSelectableIds]);

  const parseStringKey = useCallback((raw: string) => raw || null, []);

  const { gridStyle, densityToast } = useGridDensity({
    scope: "lists",
    containerRef: scrollRef,
    defaultWidth: 158,
    disabled: viewMode !== "grid",
  });

  const marquee = useMarqueeSelection<string>({
    containerRef: scrollRef,
    orderedIds: orderedSelectableIds,
    parseId: parseStringKey,
  });

  const hasListOverlayOpen =
    editor !== null ||
    deletingList !== null ||
    editingNoteItem !== null ||
    movingItemIds !== null ||
    pickerTarget !== null ||
    entryMenu !== null ||
    listTabMenu !== null ||
    chapterMenu !== null ||
    folderNodeMenu !== null ||
    openedFolderModal !== null ||
    openToolbarMenu !== null;

  const kbNav = useKeyboardGridNav({
    containerRef: scrollRef,
    itemCount: orderedSelectableIds.length,
    shortcuts,
    disabled: suspended || hasListOverlayOpen || marquee.selectionMode,
    layout: viewMode === "list" ? "list" : "grid",
    resetKey: `${activeTab.kind}-${activeTab.kind === "list" ? activeTab.listId : ""}-${viewMode}-${sortMode}-${granularity}-${debouncedQuery}`,
    onBoundaryLeft: onFocusRail,
    enterFocusSignal,
    clearFocusSignal,
    onConfirm: (idx) => {
      if (activeTab.kind === "list") {
        const node = visibleListNodesFlat[idx];
        if (!node) return;
        if (node.kind === "entry") {
          const entry = node.entry;
          if (entry.chapter_id !== null) {
            onOpenReader(
              entry.chapter_id,
              entry.chapter_is_read ? 0 : (entry.chapter_read_page ?? 0),
            );
          } else {
            onOpenWork(entry.work_id);
          }
        } else {
          setOpenedFolderModal({
            kind: "list",
            folderTitle: node.folderTitle,
            workId: node.workId,
            workTitle: node.workTitle,
            episodeTotal: node.episodeTotal,
            entries: node.entries,
          });
        }
      } else {
        const node = visibleChapterNodesFlat[idx];
        if (!node) return;
        if (node.kind === "chapter") {
          const ch = node.chapter;
          onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page);
        } else {
          setOpenedFolderModal({
            kind: "chapters",
            folderTitle: node.folderTitle,
            workId: node.workId,
            workTitle: node.workTitle,
            chapters: node.chapters,
          });
        }
      }
    },
    onShiftConfirm: (idx) => {
      if (activeTab.kind === "list") {
        const node = visibleListNodesFlat[idx];
        if (!node) return;
        onOpenWork(node.kind === "entry" ? node.entry.work_id : node.workId);
      } else {
        const node = visibleChapterNodesFlat[idx];
        if (!node) return;
        onOpenWork(node.kind === "chapter" ? node.chapter.work_id : node.workId);
      }
    },
  });

  const scrollScopeKey = `lists:${getLibrarySourceMode()}:${personalListTabCacheKey(activeTab)}:${debouncedQuery}:${granularity}:${sortMode}:${viewMode}`;
  useScrollPersistence(scrollRef, scrollScopeKey, orderedSelectableIds.length > 0);

  const returnHighlight = useReturnAnchor({
    containerRef: scrollRef,
    signal: returnAnchor,
    ready: orderedSelectableIds.length > 0,
    resolveTarget: (sig) => {
      let matchedKey: string | null = null;
      if (activeTab.kind === "list") {
        if (sig.chapterId != null) {
          const hit = visibleListNodesFlat.find((n) =>
            n.kind === "entry"
              ? n.entry.chapter_id === sig.chapterId
              : n.entries.some((e) => e.chapter_id === sig.chapterId),
          );
          if (hit) matchedKey = listNodeSelectKey(hit);
        }
        if (!matchedKey && sig.workId != null) {
          const hit = visibleListNodesFlat.find((n) =>
            n.kind === "entry"
              ? n.entry.work_id === sig.workId
              : n.workId === sig.workId,
          );
          if (hit) matchedKey = listNodeSelectKey(hit);
        }
      } else {
        if (sig.chapterId != null) {
          const hit = visibleChapterNodesFlat.find((n) =>
            n.kind === "chapter"
              ? n.chapter.id === sig.chapterId
              : n.chapters.some((c) => c.id === sig.chapterId),
          );
          if (hit) matchedKey = chapterNodeSelectKey(hit);
        }
        if (!matchedKey && sig.workId != null) {
          const hit = visibleChapterNodesFlat.find((n) =>
            n.kind === "chapter"
              ? n.chapter.work_id === sig.workId
              : n.workId === sig.workId,
          );
          if (hit) matchedKey = chapterNodeSelectKey(hit);
        }
      }
      if (!matchedKey) return null;
      return {
        highlightKey: matchedKey,
        selector: `[data-selectable-id="${CSS.escape(matchedKey)}"]`,
        navIndex: navIndexByKey.get(matchedKey),
      };
    },
    onSyncKbFocus: (idx) => kbNav.setFocusedIndex(idx),
  });

  // 清单页快捷键：Ctrl+F 搜索、Q/E 循环切换顶部子清单标签、Z/X 随手随机、Tab/Esc 逐层关闭或退回藏库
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
        if (marquee.selectionMode) {
          e.preventDefault();
          marquee.clearSelection();
          return;
        }
        if (entryMenu || listTabMenu || chapterMenu || folderNodeMenu) {
          e.preventDefault();
          setEntryMenu(null);
          setListTabMenu(null);
          setChapterMenu(null);
          setFolderNodeMenu(null);
          return;
        }
        if (openToolbarMenu) {
          e.preventDefault();
          setOpenToolbarMenu(null);
          return;
        }
        if (openedFolderModal) {
          e.preventDefault();
          setOpenedFolderModal(null);
          return;
        }
        if (pickerTarget) {
          e.preventDefault();
          setPickerTarget(null);
          return;
        }
        if (movingItemIds) {
          e.preventDefault();
          setMovingItemIds(null);
          return;
        }
        if (editingNoteItem) {
          e.preventDefault();
          setEditingNoteItem(null);
          return;
        }
        if (deletingList) {
          e.preventDefault();
          setDeletingList(null);
          return;
        }
        if (editor) {
          e.preventDefault();
          setEditor(null);
          return;
        }
        if (onBackToLibrary) {
          e.preventDefault();
          onBackToLibrary();
          return;
        }
      }

      if (hasListOverlayOpen || marquee.selectionMode) return;

      if (
        matchesContextMenuShortcut(e, shortcuts) &&
        kbNav.activeFocusIndex !== null
      ) {
        const idx = kbNav.activeFocusIndex;
        const anchor = getCardContextMenuAnchor(scrollRef.current, idx);
        if (activeTab.kind === "list") {
          const node = visibleListNodesFlat[idx];
          if (node) {
            e.preventDefault();
            if (node.kind === "entry") {
              setEntryMenu({ x: anchor.x, y: anchor.y, entry: node.entry });
            } else {
              setFolderNodeMenu({
                kind: "list_folder",
                x: anchor.x,
                y: anchor.y,
                node,
              });
            }
          }
        } else {
          const node = visibleChapterNodesFlat[idx];
          if (node) {
            e.preventDefault();
            if (node.kind === "chapter") {
              setChapterMenu({
                x: anchor.x,
                y: anchor.y,
                chapter: node.chapter,
              });
            } else {
              setFolderNodeMenu({
                kind: "chapter_folder",
                x: anchor.x,
                y: anchor.y,
                node,
              });
            }
          }
        }
        return;
      }

      if (matchesShortcut(e, shortcuts.focusSearch)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      const isPrevTab = matchesShortcut(e, shortcuts.prevEpisode);
      const isNextTab = matchesShortcut(e, shortcuts.nextEpisode);
      if (isPrevTab || isNextTab) {
        e.preventDefault();
        const allTabs: ActiveTabMode[] = [
          ...lists.map((pl): ActiveTabMode => ({ kind: "list", listId: pl.id })),
          { kind: "good_doujin" },
          { kind: "read_review" },
        ];
        if (allTabs.length <= 1) return;
        const curIdx = allTabs.findIndex((t) =>
          t.kind === "list" && activeTab.kind === "list"
            ? t.listId === activeTab.listId
            : t.kind === activeTab.kind,
        );
        const base = curIdx >= 0 ? curIdx : 0;
        const nextIdx =
          (base + (isNextTab ? 1 : -1) + allTabs.length) % allTabs.length;
        setActiveTab(allTabs[nextIdx]);
        return;
      }

      if (onRandomPick && matchesShortcut(e, shortcuts.randomGoodDoujin)) {
        e.preventDefault();
        onRandomPick({ pool: "good_doujin" });
      } else if (onRandomPick && matchesShortcut(e, shortcuts.randomFiltered)) {
        e.preventDefault();
        if (activeTab.kind === "list") {
          onRandomPick({ pool: "filtered", personal_list_id: activeTab.listId });
        } else if (activeTab.kind === "good_doujin") {
          onRandomPick({ pool: "good_doujin" });
        } else {
          onRandomPick({ pool: "filtered" });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    suspended,
    hasListOverlayOpen,
    marquee,
    entryMenu,
    listTabMenu,
    chapterMenu,
    folderNodeMenu,
    openToolbarMenu,
    openedFolderModal,
    pickerTarget,
    movingItemIds,
    editingNoteItem,
    deletingList,
    editor,
    lists,
    activeTab,
    shortcuts,
    kbNav.activeFocusIndex,
    visibleListNodesFlat,
    visibleChapterNodesFlat,
    shortcuts.goBack,
    shortcuts.focusSearch,
    shortcuts.prevEpisode,
    shortcuts.nextEpisode,
    shortcuts.randomFiltered,
    shortcuts.randomGoodDoujin,
    onRandomPick,
    onBackToLibrary,
  ]);

  // 展开选中的折叠合集节点为全部命中条目/篇目 ID（保证批量操作对整组原子生效）
  const selectedExpandedIds = useMemo(() => {
    const out: number[] = [];
    const seen = new Set<number>();
    if (activeTab.kind === "list") {
      const nodeMap = new Map<string, CollapsedListNode>();
      for (const n of visibleListNodesFlat) {
        nodeMap.set(listNodeSelectKey(n), n);
      }
      for (const key of marquee.selectedIds) {
        const node = nodeMap.get(key);
        if (!node) continue;
        if (node.kind === "entry") {
          if (!seen.has(node.entry.id)) {
            seen.add(node.entry.id);
            out.push(node.entry.id);
          }
        } else {
          for (const e of node.entries) {
            if (!seen.has(e.id)) {
              seen.add(e.id);
              out.push(e.id);
            }
          }
        }
      }
      return out;
    }
    const nodeMap = new Map<string, CollapsedChapterNode>();
    for (const n of visibleChapterNodesFlat) {
      nodeMap.set(chapterNodeSelectKey(n), n);
    }
    for (const key of marquee.selectedIds) {
      const node = nodeMap.get(key);
      if (!node) continue;
      if (node.kind === "chapter") {
        if (!seen.has(node.chapter.id)) {
          seen.add(node.chapter.id);
          out.push(node.chapter.id);
        }
      } else {
        for (const c of node.chapters) {
          if (!seen.has(c.id)) {
            seen.add(c.id);
            out.push(c.id);
          }
        }
      }
    }
    return out;
  }, [
    activeTab.kind,
    marquee.selectedIds,
    visibleListNodesFlat,
    visibleChapterNodesFlat,
  ]);

  // 切换标签页时退出多选
  useEffect(() => {
    marquee.clearSelection();
  }, [activeTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const openEditListModal = useCallback((pl: PersonalListSummary) => {
    setEditor({
      mode: "edit",
      listId: pl.id,
      name: pl.name,
      colorKey: pl.color_key,
      iconKey: pl.icon_key,
    });
  }, []);

  const commitListReorder = useCallback(
    async (ordered: PersonalListSummary[]) => {
      setLists(ordered);
      try {
        await reorderPersonalLists(ordered.map((l) => l.id));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "保存清单排序失败");
        void loadLists();
      }
    },
    [loadLists, onNotify],
  );

  const moveListByOffset = useCallback(
    (listId: number, delta: -1 | 1) => {
      const idx = lists.findIndex((l) => l.id === listId);
      const targetIdx = idx + delta;
      if (idx < 0 || targetIdx < 0 || targetIdx >= lists.length) return;
      const next = [...lists];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      void commitListReorder(next);
    },
    [lists, commitListReorder],
  );

  const buildListTabMenu = (pl: PersonalListSummary): ContextMenuEntry[] => {
    const idx = lists.findIndex((l) => l.id === pl.id);
    return [
      {
        type: "item",
        id: "edit_list",
        label: "编辑名称与外观…",
        icon: Edit3,
        onSelect: () => openEditListModal(pl),
      },
      ...(lists.length > 1
        ? [
            { type: "divider" as const, id: "d_order" },
            {
              type: "item" as const,
              id: "move_left",
              label: "向左移动",
              icon: ArrowLeft,
              disabled: idx <= 0,
              onSelect: () => moveListByOffset(pl.id, -1),
            },
            {
              type: "item" as const,
              id: "move_right",
              label: "向右移动",
              icon: ArrowRight,
              disabled: idx < 0 || idx >= lists.length - 1,
              onSelect: () => moveListByOffset(pl.id, 1),
            },
          ]
        : []),
      ...(pl.slug !== "default_marks"
        ? [
            { type: "divider" as const, id: "d_del" },
            {
              type: "item" as const,
              id: "delete_list",
              label: "删除清单…",
              icon: Trash2,
              danger: true,
              onSelect: () => setDeletingList(pl),
            },
          ]
        : []),
    ];
  };

  const handleSaveEditor = async (draft: PersonalListEditorDraft) => {
    if (!editor || !draft.name.trim()) return;
    try {
      if (editor.mode === "create") {
        const created = await createPersonalList({
          name: draft.name.trim(),
          color_key: draft.colorKey,
          icon_key: draft.iconKey,
        });
        setEditor(null);
        await loadLists();
        setActiveTab({ kind: "list", listId: created.id });
      } else if (editor.listId !== undefined) {
        await updatePersonalList(editor.listId, {
          name: draft.name.trim(),
          color_key: draft.colorKey,
          icon_key: draft.iconKey,
        });
        setEditor(null);
        await loadLists();
        await loadContent();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存清单失败");
    }
  };

  const buildEntryMenu = (entry: PersonalListEntry): ContextMenuEntry[] => {
    const isChapter = entry.chapter_id !== null;
    return [
      {
        type: "item",
        id: "open",
        label: isChapter ? "打开阅读" : "打开作品详情",
        icon: isChapter ? Play : BookOpen,
        onSelect: () => {
          if (entry.chapter_id !== null) {
            onOpenReader(
              entry.chapter_id,
              entry.chapter_is_read ? 0 : (entry.chapter_read_page ?? 0),
            );
          } else {
            onOpenWork(entry.work_id);
          }
        },
      },
      ...(isChapter
        ? [
            {
              type: "item" as const,
              id: "work",
              label: "打开所属作品",
              icon: BookOpen,
              onSelect: () => onOpenWork(entry.work_id),
            },
          ]
        : []),
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "note",
        label: entry.note ? "编辑备注" : "添加备注",
        icon: Edit3,
        onSelect: () => setEditingNoteItem(entry),
      },
      {
        type: "item",
        id: "move",
        label: "移至其他清单…",
        icon: FolderInput,
        disabled: lists.length <= 1,
        onSelect: () =>
          setMovingItemIds({
            sourceListId: entry.list_id,
            itemIds: [entry.id],
          }),
      },
      {
        type: "item",
        id: "remove",
        label: "从当前清单移出",
        icon: Trash2,
        danger: true,
        onSelect: () => {
          const removedId = entry.id;
          void deletePersonalListItem(removedId)
            .then(() => {
              void loadLists();
              void loadContent();
              onShowUndo("已从清单移出 1 项", async () => {
                await restorePersonalListItems([removedId]);
              });
            })
            .catch(() => {});
        },
      },
    ];
  };

  const buildChapterMenu = (ch: ChapterItem): ContextMenuEntry[] => [
    {
      type: "item",
      id: "read",
      label: "打开阅读",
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
      id: "lists",
      label: "个人清单…",
      icon: ListPlus,
      onSelect: () =>
        setPickerTarget({
          kind: "chapter",
          chapterId: ch.id,
          title: ch.display_title,
        }),
    },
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
            void loadContent();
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
      id: "read_toggle",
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
            void loadContent();
            onShowUndo(nextRead ? "已标为已读" : "已标为未读", async () => {
              await restoreChaptersSnapshot([prevSnap]);
            });
          })
          .catch(() => {});
      },
    },
  ];

  const buildListFolderMenu = (
    node: Extract<CollapsedListNode, { kind: "folder_group" }>,
  ): ContextMenuEntry[] => {
    const itemIds = node.entries.map((e) => e.id);
    const sourceListId = node.entries[0]?.list_id ?? 0;
    return [
      {
        type: "item",
        id: "open_work",
        label: "打开所属作者",
        icon: BookOpen,
        onSelect: () => onOpenWork(node.workId),
      },
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "move_all",
        label: "移至其他清单…",
        icon: FolderInput,
        disabled: lists.length <= 1 || itemIds.length === 0,
        onSelect: () =>
          setMovingItemIds({
            sourceListId,
            itemIds,
          }),
      },
      {
        type: "item",
        id: "remove_all",
        label: `从当前清单移出（${itemIds.length} 话）`,
        icon: Trash2,
        danger: true,
        onSelect: () => {
          void removePersonalListItems(itemIds)
            .then(() => {
              void loadLists();
              void loadContent();
              onShowUndo(`已从清单移出 ${itemIds.length} 话`, async () => {
                await restorePersonalListItems(itemIds);
              });
            })
            .catch(() => {});
        },
      },
    ];
  };

  const buildChapterFolderMenu = (
    node: Extract<CollapsedChapterNode, { kind: "folder_group" }>,
  ): ContextMenuEntry[] => {
    const chapterIds = node.chapters.map((c) => c.id);
    const allGood = node.chapters.every((c) => c.is_good_doujin);
    const allRead = node.chapters.every((c) => c.is_read);
    return [
      {
        type: "item",
        id: "open_work",
        label: "打开所属作者",
        icon: BookOpen,
        onSelect: () => onOpenWork(node.workId),
      },
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "lists_all",
        label: "个人清单…",
        icon: ListPlus,
        onSelect: () =>
          setPickerTarget({
            kind: "batch_chapters",
            chapterIds,
            title: `${node.folderTitle}（${chapterIds.length} 话）`,
          }),
      },
      {
        type: "item",
        id: "good_all",
        label: allGood ? "整组移出珍藏" : "整组标为珍藏",
        icon: Heart,
        iconClassName: allGood ? "text-good-doujin" : undefined,
        onSelect: () => {
          const snaps = node.chapters.map((c) => ({
            chapter_id: c.id,
            is_good_doujin: c.is_good_doujin,
          }));
          void batchChapters({
            chapter_ids: chapterIds,
            action: "set_good_doujin",
            active: !allGood,
          })
            .then(() => {
              void loadContent();
              onShowUndo(
                allGood
                  ? `已将 ${chapterIds.length} 话移出珍藏`
                  : `已将 ${chapterIds.length} 话加入珍藏`,
                async () => {
                  await restoreChaptersSnapshot(snaps);
                },
              );
            })
            .catch(() => {});
        },
      },
      {
        type: "item",
        id: "read_all",
        label: allRead ? "整组标为未读" : "整组标为已读",
        icon: allRead ? Circle : CheckCircle2,
        onSelect: () => {
          const snaps = node.chapters.map((c) => ({
            chapter_id: c.id,
            restore_read_state: true,
            is_read: c.is_read,
            read_page: c.read_page,
            marked_read_at: c.marked_read_at,
            last_read_at: c.last_read_at,
          }));
          void batchChapters({
            chapter_ids: chapterIds,
            action: "set_read_state",
            is_read: !allRead,
          })
            .then(() => {
              void loadContent();
              onShowUndo(
                allRead
                  ? `已将 ${chapterIds.length} 话标为未读`
                  : `已将 ${chapterIds.length} 话标为已读`,
                async () => {
                  await restoreChaptersSnapshot(snaps);
                },
              );
            })
            .catch(() => {});
        },
      },
    ];
  };

  const renderEntryCard = (entry: PersonalListEntry) => {
    const isChapter = entry.chapter_id !== null;
    const coverSrc = isChapter
      ? chapterCoverUrl(
          entry.chapter_id!,
          entry.chapter_updated_at ?? undefined,
        )
      : workCoverUrl(entry.work_id, entry.work_cover_version);
    const title = isChapter
      ? entry.folder_display_title
        ? `${entry.folder_display_title} · ${entry.chapter_title ?? entry.work_title}`
        : (entry.chapter_title ?? entry.work_title)
      : entry.work_title;
    const selKey = `e:${entry.id}`;
    const navIdx = navIndexByKey.get(selKey) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(selKey);
    const prog =
      isChapter && entry.chapter_page_count
        ? computeChapterProgressUi(
            entry.chapter_read_page ?? 0,
            entry.chapter_page_count,
            Boolean(entry.chapter_is_read),
            false,
          )
        : null;

    return (
      <article
        key={entry.id}
        data-selectable-card="true"
        data-selectable-id={selKey}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, selKey)) return;
          if (entry.chapter_id !== null) {
            onOpenReader(
              entry.chapter_id,
              entry.chapter_is_read ? 0 : (entry.chapter_read_page ?? 0),
            );
          } else {
            onOpenWork(entry.work_id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setEntryMenu({ x: e.clientX, y: e.clientY, entry });
        }}
        className={`group relative flex cursor-pointer flex-col rounded transition-shadow select-none ${
          isSelected
            ? SELECTED_GRID_CARD_CLASS
            : isKbFocused
              ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
              : ""
        }`}
      >
        {returnHighlight?.key === selKey && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute -inset-1 z-20 rounded-md"
          />
        )}
        <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
          <CoverImage
            src={coverSrc}
            alt={title}
            className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.03] ${
              entry.chapter_is_read ? "opacity-65" : ""
            }`}
          />

          {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}
          {marquee.selectionMode && (
            <div
              className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border ${
                isSelected
                  ? SELECTED_CHECK_BADGE_CLASS
                  : UNSELECTED_CHECK_BADGE_CLASS
              }`}
            >
              {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
            </div>
          )}

          {prog && (
            <div className="absolute top-0 right-0 rounded-bl bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] text-cover-badge-fg">
              {prog.readPages > 0
                ? `${prog.readPages}/${prog.totalPages}`
                : `${prog.totalPages}P`}
            </div>
          )}

          {prog && prog.percent > 0 && (
            <div className="absolute right-0 bottom-0 left-0 h-1 bg-cover-badge-bg">
              <div
                className={`h-full ${
                  entry.chapter_is_read ? "bg-tertiary" : "bg-primary"
                }`}
                style={{ width: `${prog.percent}%` }}
              />
            </div>
          )}
        </div>

        <h3
          title={title}
          className="mt-1.5 line-clamp-2 min-h-[30px] px-0.5 text-[11px] leading-[15px] font-medium text-on-surface"
        >
          {title}
        </h3>
        {!isChapter ? (
          <div className="mt-0.5 truncate px-0.5 text-[10px] text-on-surface-variant">
            合集 · {formatDateShort(entry.added_at)}
          </div>
        ) : (
          entry.work_title !== title && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenWork(entry.work_id);
              }}
              title={`进入作品：${entry.work_title}`}
              className="mt-0.5 cursor-pointer truncate px-0.5 text-left text-[10px] text-on-surface-variant hover:text-primary"
            >
              {entry.work_title}
            </button>
          )
        )}
        {entry.note && (
          <div
            title={entry.note}
            className="mt-0.5 truncate px-0.5 text-[10px] text-primary/90"
          >
            {entry.note}
          </div>
        )}
      </article>
    );
  };

  const renderEntryRow = (entry: PersonalListEntry) => {
    const isChapter = entry.chapter_id !== null;
    const coverSrc = isChapter
      ? chapterCoverUrl(
          entry.chapter_id!,
          entry.chapter_updated_at ?? undefined,
        )
      : workCoverUrl(entry.work_id, entry.work_cover_version);
    const title = isChapter
      ? entry.folder_display_title
        ? `${entry.folder_display_title} · ${entry.chapter_title ?? entry.work_title}`
        : (entry.chapter_title ?? entry.work_title)
      : entry.work_title;
    const selKey = `e:${entry.id}`;
    const navIdx = navIndexByKey.get(selKey) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(selKey);

    return (
      <div
        key={entry.id}
        data-selectable-card="true"
        data-selectable-id={selKey}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, selKey)) return;
          if (entry.chapter_id !== null) {
            onOpenReader(
              entry.chapter_id,
              entry.chapter_is_read ? 0 : (entry.chapter_read_page ?? 0),
            );
          } else {
            onOpenWork(entry.work_id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setEntryMenu({ x: e.clientX, y: e.clientY, entry });
        }}
        className={`group relative flex shrink-0 cursor-pointer items-center gap-4 px-4 py-3 transition-colors select-none ${
          isSelected
            ? SELECTED_LIST_ROW_CLASS
            : isKbFocused
              ? "bg-surface-container-high ring-2 ring-inset ring-primary/80"
              : "hover:bg-surface-container-high"
        }`}
      >
        {returnHighlight?.key === selKey && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute inset-0 z-20 rounded"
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
            {isSelected && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
          </span>
        )}
        <CoverImage
          src={coverSrc}
          alt={title}
          className="h-16 w-11 shrink-0 rounded-md"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-on-surface">
              {title}
            </span>
            <span className="shrink-0 rounded bg-surface-container-highest px-1.5 py-0.5 text-[10px] text-on-surface-variant">
              {isChapter ? "篇目" : "作品"}
            </span>
          </div>
          {isChapter && entry.work_title !== title && (
            <div className="mt-0.5 truncate text-xs text-on-surface-variant">
              {entry.work_title}
            </div>
          )}
          {entry.note && (
            <div className="mt-1 truncate text-xs text-primary/90">
              {entry.note}
            </div>
          )}
        </div>
        <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
          {formatDateShort(entry.added_at)}
        </span>
      </div>
    );
  };

  const renderChapterCard = (ch: ChapterItem) => {
    const prog = computeChapterProgressUi(
      ch.read_page,
      ch.page_count,
      ch.is_read,
      Boolean(ch.last_read_at),
    );
    const ts =
      activeTab.kind === "good_doujin"
        ? ch.good_doujin_at
        : (ch.marked_read_at ?? ch.last_read_at);
    const selKey = `c:${ch.id}`;
    const navIdx = navIndexByKey.get(selKey) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(selKey);

    return (
      <article
        key={ch.id}
        data-selectable-card="true"
        data-selectable-id={selKey}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, selKey)) return;
          onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setChapterMenu({ x: e.clientX, y: e.clientY, chapter: ch });
        }}
        className={`group relative flex cursor-pointer flex-col rounded transition-shadow select-none ${
          isSelected
            ? SELECTED_GRID_CARD_CLASS
            : isKbFocused
              ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
              : ""
        }`}
      >
        {returnHighlight?.key === selKey && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute -inset-1 z-20 rounded-md"
          />
        )}
        <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
          <CoverImage
            src={chapterCoverUrl(ch.id, ch.cover_version)}
            alt={ch.display_title}
            className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.03] ${
              ch.is_read && activeTab.kind === "good_doujin" ? "opacity-75" : ""
            }`}
          />

          {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}
          {marquee.selectionMode ? (
            <div
              className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border ${
                isSelected
                  ? SELECTED_CHECK_BADGE_CLASS
                  : UNSELECTED_CHECK_BADGE_CLASS
              }`}
            >
              {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
            </div>
          ) : (
            (ch.is_good_doujin || ch.is_read) && (
              <div className="absolute top-1 left-1 flex items-center gap-1 rounded bg-cover-badge-bg px-1.5 py-0.5">
                {ch.is_read && (
                  <CheckCircle2 className="h-3 w-3 text-tertiary" />
                )}
                {ch.is_good_doujin && (
                  <Heart
                    className="h-3 w-3 text-good-doujin"
                    fill="currentColor"
                  />
                )}
              </div>
            )
          )}

          {prog && (
            <div className="absolute top-0 right-0 rounded-bl bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] text-cover-badge-fg">
              {prog.readPages > 0 && !ch.is_read
                ? `${prog.readPages}/${prog.totalPages}`
                : `${prog.totalPages}P`}
            </div>
          )}

          {ts && ts > 0 && (
            <div className="absolute right-1 bottom-1.5 rounded bg-cover-badge-bg/85 px-1 py-0.5 font-mono text-[9px] text-cover-badge-fg/85">
              {formatDateShort(ts)}
            </div>
          )}

          {prog && prog.percent > 0 && (
            <div className="absolute right-0 bottom-0 left-0 h-1 bg-cover-badge-bg">
              <div
                className={`h-full ${
                  ch.is_read ? "bg-tertiary" : "bg-primary"
                }`}
                style={{ width: `${prog.percent}%` }}
              />
            </div>
          )}
        </div>

        <h3
          title={ch.display_title}
          className="mt-1.5 line-clamp-2 min-h-[30px] px-0.5 text-[11px] leading-[15px] font-medium text-on-surface"
        >
          {ch.display_title}
        </h3>
        {ch.work_title !== ch.display_title && sortMode !== "group_by_work" && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenWork(ch.work_id);
            }}
            title={`进入作品：${ch.work_title}`}
            className="mt-0.5 truncate px-0.5 text-left text-[10px] text-on-surface-variant hover:text-primary cursor-pointer"
          >
            {ch.work_title}
          </button>
        )}
      </article>
    );
  };

  const renderChapterRow = (ch: ChapterItem) => {
    const prog = computeChapterProgressUi(
      ch.read_page,
      ch.page_count,
      ch.is_read,
      Boolean(ch.last_read_at),
    );
    const ts =
      activeTab.kind === "good_doujin"
        ? ch.good_doujin_at
        : (ch.marked_read_at ?? ch.last_read_at);
    const selKey = `c:${ch.id}`;
    const navIdx = navIndexByKey.get(selKey) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(selKey);

    return (
      <div
        key={ch.id}
        data-selectable-card="true"
        data-selectable-id={selKey}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, selKey)) return;
          onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setChapterMenu({ x: e.clientX, y: e.clientY, chapter: ch });
        }}
        className={`relative flex shrink-0 cursor-pointer items-center gap-4 px-4 py-3 transition-colors select-none ${
          isSelected
            ? SELECTED_LIST_ROW_CLASS
            : isKbFocused
              ? "bg-surface-container-high ring-2 ring-inset ring-primary/80"
              : "hover:bg-surface-container-high"
        }`}
      >
        {returnHighlight?.key === selKey && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute inset-0 z-20 rounded"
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
            {isSelected && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
          </span>
        )}
        <CoverImage
          src={chapterCoverUrl(ch.id, ch.cover_version)}
          alt={ch.display_title}
          className="h-16 w-11 shrink-0 rounded-md"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium text-on-surface">
              {ch.display_title}
            </span>
            {ch.is_good_doujin && (
              <Heart
                className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                fill="currentColor"
              />
            )}
            {ch.is_read && (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-tertiary" />
            )}
          </div>
          {ch.work_title !== ch.display_title && (
            <div className="mt-0.5 truncate text-xs text-on-surface-variant">
              {ch.work_title}
            </div>
          )}
          {prog && (
            <div className="mt-1 font-mono text-[11px] text-on-surface-variant">
              {prog.readPages} / {prog.totalPages} 页
            </div>
          )}
        </div>
        <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
          {formatDateShort(ts)}
        </span>
      </div>
    );
  };

  const renderListNodeCard = (node: CollapsedListNode) => {
    if (node.kind === "entry") return renderEntryCard(node.entry);
    const first = node.entries[0];
    const coverSrc = node.folderId
      ? folderCoverUrl(node.folderId)
      : first?.chapter_id
        ? chapterCoverUrl(first.chapter_id, first.chapter_updated_at ?? undefined)
        : workCoverUrl(node.workId);
    const countLabel =
      node.episodeTotal && node.episodeTotal > 0
        ? `${node.entries.length}/${node.episodeTotal} 话`
        : `${node.entries.length} 话`;
    const navIdx = navIndexByKey.get(node.key) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(node.key);
    return (
      <article
        key={node.key}
        data-selectable-card="true"
        data-selectable-id={node.key}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, node.key)) return;
          setOpenedFolderModal({
            kind: "list",
            folderTitle: node.folderTitle,
            workId: node.workId,
            workTitle: node.workTitle,
            episodeTotal: node.episodeTotal,
            entries: node.entries,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setFolderNodeMenu({
            kind: "list_folder",
            x: e.clientX,
            y: e.clientY,
            node,
          });
        }}
        className={`group relative flex cursor-pointer flex-col rounded transition-shadow select-none ${
          isSelected
            ? SELECTED_GRID_CARD_CLASS
            : isKbFocused
              ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
              : ""
        }`}
      >
        {returnHighlight?.key === node.key && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute -inset-1 z-20 rounded-md"
          />
        )}
        <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
          <CoverImage
            src={coverSrc}
            alt={node.folderTitle}
            className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
          />
          {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}
          {marquee.selectionMode && (
            <div
              className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border ${
                isSelected
                  ? SELECTED_CHECK_BADGE_CLASS
                  : UNSELECTED_CHECK_BADGE_CLASS
              }`}
            >
              {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
            </div>
          )}
        </div>
        <h3
          title={node.folderTitle}
          className="mt-1.5 line-clamp-2 min-h-[30px] px-0.5 text-[11px] leading-[15px] font-medium text-on-surface"
        >
          {node.folderTitle}
        </h3>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenWork(node.workId);
          }}
          className="mt-0.5 cursor-pointer truncate px-0.5 text-left text-[10px] text-on-surface-variant hover:text-primary"
        >
          {node.workTitle} · {countLabel}
        </button>
      </article>
    );
  };

  const renderListNodeRow = (node: CollapsedListNode) => {
    if (node.kind === "entry") return renderEntryRow(node.entry);
    const first = node.entries[0];
    const coverSrc = node.folderId
      ? folderCoverUrl(node.folderId)
      : first?.chapter_id
        ? chapterCoverUrl(first.chapter_id, first.chapter_updated_at ?? undefined)
        : workCoverUrl(node.workId);
    const badgeLabel =
      node.episodeTotal && node.episodeTotal > 0
        ? `${node.entries.length}/${node.episodeTotal} 话`
        : `${node.entries.length} 话`;
    const navIdx = navIndexByKey.get(node.key) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(node.key);
    return (
      <div
        key={node.key}
        data-selectable-card="true"
        data-selectable-id={node.key}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, node.key)) return;
          setOpenedFolderModal({
            kind: "list",
            folderTitle: node.folderTitle,
            workId: node.workId,
            workTitle: node.workTitle,
            episodeTotal: node.episodeTotal,
            entries: node.entries,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setFolderNodeMenu({
            kind: "list_folder",
            x: e.clientX,
            y: e.clientY,
            node,
          });
        }}
        className={`group relative flex shrink-0 cursor-pointer items-center gap-4 px-4 py-3 transition-colors select-none ${
          isSelected
            ? SELECTED_LIST_ROW_CLASS
            : isKbFocused
              ? "bg-surface-container-high ring-2 ring-inset ring-primary/80"
              : "hover:bg-surface-container-high"
        }`}
      >
        {returnHighlight?.key === node.key && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute inset-0 z-20 rounded"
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
            {isSelected && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
          </span>
        )}
        <CoverImage
          src={coverSrc}
          alt={node.folderTitle}
          className="h-16 w-11 shrink-0 rounded-md"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
            <span className="truncate text-sm font-medium text-on-surface">
              {node.folderTitle}
            </span>
            <span className="shrink-0 rounded bg-secondary-container px-1.5 py-0.5 font-mono text-[10px] font-medium text-on-secondary-container">
              {badgeLabel}
            </span>
          </div>
          <div className="mt-0.5 truncate text-xs text-on-surface-variant">
            {node.workTitle}
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-on-surface-variant" />
      </div>
    );
  };

  const renderChapterNodeCard = (node: CollapsedChapterNode) => {
    if (node.kind === "chapter") return renderChapterCard(node.chapter);
    const first = node.chapters[0];
    const coverSrc = node.folderId
      ? folderCoverUrl(node.folderId)
      : chapterCoverUrl(first.id, first.cover_version);
    const navIdx = navIndexByKey.get(node.key) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(node.key);
    return (
      <article
        key={node.key}
        data-selectable-card="true"
        data-selectable-id={node.key}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, node.key)) return;
          setOpenedFolderModal({
            kind: "chapters",
            folderTitle: node.folderTitle,
            workId: node.workId,
            workTitle: node.workTitle,
            chapters: node.chapters,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setFolderNodeMenu({
            kind: "chapter_folder",
            x: e.clientX,
            y: e.clientY,
            node,
          });
        }}
        className={`group relative flex cursor-pointer flex-col rounded transition-shadow select-none ${
          isSelected
            ? SELECTED_GRID_CARD_CLASS
            : isKbFocused
              ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
              : ""
        }`}
      >
        {returnHighlight?.key === node.key && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute -inset-1 z-20 rounded-md"
          />
        )}
        <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
          <CoverImage
            src={coverSrc}
            alt={node.folderTitle}
            className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
          />
          {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}
          {marquee.selectionMode && (
            <div
              className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border ${
                isSelected
                  ? SELECTED_CHECK_BADGE_CLASS
                  : UNSELECTED_CHECK_BADGE_CLASS
              }`}
            >
              {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
            </div>
          )}
        </div>
        <h3
          title={node.folderTitle}
          className="mt-1.5 line-clamp-2 min-h-[30px] px-0.5 text-[11px] leading-[15px] font-medium text-on-surface"
        >
          {node.folderTitle}
        </h3>
        {sortMode !== "group_by_work" ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenWork(node.workId);
            }}
            className="mt-0.5 cursor-pointer truncate px-0.5 text-left text-[10px] text-on-surface-variant hover:text-primary"
          >
            {node.workTitle} · {node.chapters.length} 话
          </button>
        ) : (
          <div className="mt-0.5 truncate px-0.5 text-[10px] text-on-surface-variant">
            {node.chapters.length} 话
          </div>
        )}
      </article>
    );
  };

  const renderChapterNodeRow = (node: CollapsedChapterNode) => {
    if (node.kind === "chapter") return renderChapterRow(node.chapter);
    const first = node.chapters[0];
    const coverSrc = node.folderId
      ? folderCoverUrl(node.folderId)
      : chapterCoverUrl(first.id, first.cover_version);
    const navIdx = navIndexByKey.get(node.key) ?? -1;
    const isKbFocused = navIdx >= 0 && kbNav.activeFocusIndex === navIdx;
    const isSelected = marquee.selectedIds.has(node.key);
    return (
      <div
        key={node.key}
        data-selectable-card="true"
        data-selectable-id={node.key}
        data-kb-nav-index={navIdx >= 0 ? navIdx : undefined}
        onClick={(e) => {
          if (marquee.handleItemClick(e, node.key)) return;
          setOpenedFolderModal({
            kind: "chapters",
            folderTitle: node.folderTitle,
            workId: node.workId,
            workTitle: node.workTitle,
            chapters: node.chapters,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setFolderNodeMenu({
            kind: "chapter_folder",
            x: e.clientX,
            y: e.clientY,
            node,
          });
        }}
        className={`relative flex shrink-0 cursor-pointer items-center gap-4 px-4 py-3 transition-colors select-none ${
          isSelected
            ? SELECTED_LIST_ROW_CLASS
            : isKbFocused
              ? "bg-surface-container-high ring-2 ring-inset ring-primary/80"
              : "hover:bg-surface-container-high"
        }`}
      >
        {returnHighlight?.key === node.key && (
          <span
            key={`ret-${returnHighlight.seq}`}
            aria-hidden="true"
            className="animate-return-pulse pointer-events-none absolute inset-0 z-20 rounded"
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
            {isSelected && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
          </span>
        )}
        <CoverImage
          src={coverSrc}
          alt={node.folderTitle}
          className="h-16 w-11 shrink-0 rounded-md"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
            <span className="truncate text-sm font-medium text-on-surface">
              {node.folderTitle}
            </span>
            <span className="shrink-0 rounded bg-secondary-container px-1.5 py-0.5 font-mono text-[10px] font-medium text-on-secondary-container">
              {node.chapters.length} 话
            </span>
          </div>
          <div className="mt-0.5 truncate text-xs text-on-surface-variant">
            {node.workTitle}
          </div>
        </div>
        <ChevronRight className="h-4 w-4 shrink-0 text-on-surface-variant" />
      </div>
    );
  };

  const sortOptions = [
    { id: "recent" as const, label: "最近添加", icon: Clock },
    { id: "title" as const, label: "按名称", icon: ArrowDownAZ },
    { id: "group_by_work" as const, label: "按作品分组", icon: Layers },
  ];
  const activeSortOption =
    sortOptions.find((o) => o.id === sortMode) ?? sortOptions[0];
  const ActiveSortIcon = activeSortOption.icon;

  const granularityOptions = [
    { id: "all" as const, label: "全部", count: granularityCounts.all },
    { id: "work" as const, label: "仅作品", count: granularityCounts.work },
    { id: "chapter" as const, label: "仅篇目", count: granularityCounts.chapter },
  ];
  const activeGranularityOption =
    granularityOptions.find((g) => g.id === granularity) ??
    granularityOptions[0];

  const editingListSummary =
    editor?.mode === "edit" && editor.listId !== undefined
      ? (lists.find((l) => l.id === editor.listId) ?? null)
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col border-b border-outline-variant/50 bg-surface-container-lowest/85">
        {/* 第一行：通透的下划线清单 Tab 导航（支持右键菜单、双击编辑、悬停铅笔与拖拽排序） */}
        <div className="flex items-center gap-1 overflow-x-auto border-b border-outline-variant/35 px-5 pt-2">
          {lists.map((pl) => {
            const active =
              activeTab.kind === "list" && activeTab.listId === pl.id;
            const color = getPersonalListColor(pl.color_key);
            const Icon = getPersonalListIcon(pl.icon_key);
            const isDragOver =
              draggedListId !== null &&
              draggedListId !== pl.id &&
              dragOverListId === pl.id;
            return (
              <div
                key={pl.id}
                draggable={lists.length > 1}
                onDragStart={(e) => {
                  setDraggedListId(pl.id);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", String(pl.id));
                }}
                onDragOver={(e) => {
                  if (draggedListId === null || draggedListId === pl.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dragOverListId !== pl.id) setDragOverListId(pl.id);
                }}
                onDragLeave={() => {
                  if (dragOverListId === pl.id) setDragOverListId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const fromId = draggedListId;
                  setDraggedListId(null);
                  setDragOverListId(null);
                  if (fromId === null || fromId === pl.id) return;
                  const fromIdx = lists.findIndex((l) => l.id === fromId);
                  const toIdx = lists.findIndex((l) => l.id === pl.id);
                  if (fromIdx < 0 || toIdx < 0) return;
                  const next = [...lists];
                  const [moved] = next.splice(fromIdx, 1);
                  next.splice(toIdx, 0, moved);
                  void commitListReorder(next);
                }}
                onDragEnd={() => {
                  setDraggedListId(null);
                  setDragOverListId(null);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setListTabMenu({ x: e.clientX, y: e.clientY, list: pl });
                }}
                onDoubleClick={() => openEditListModal(pl)}
                className={`group relative flex shrink-0 items-center transition-opacity ${
                  draggedListId === pl.id ? "opacity-45" : ""
                } ${
                  isDragOver
                    ? "before:absolute before:top-1.5 before:bottom-2 before:-left-0.5 before:w-0.5 before:rounded-full before:bg-secondary"
                    : ""
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveTab({ kind: "list", listId: pl.id })}
                  title={`${pl.name}（右键管理 / 双击编辑 / 拖拽排序）`}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-t-lg px-3 pt-1.5 pb-2.5 text-xs font-medium transition-colors ${
                    active
                      ? "text-on-surface"
                      : "text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 shrink-0 ${color.textClass}`} />
                  <span>{pl.name}</span>
                  <span
                    className={`font-mono text-[11px] ${
                      active ? "text-on-surface-variant" : "opacity-60"
                    }`}
                  >
                    {pl.item_count}
                  </span>
                </button>
                {active && (
                  <span className="pointer-events-none absolute right-2.5 bottom-0 left-2.5 h-0.5 rounded-full bg-primary" />
                )}
              </div>
            );
          })}

          <div className="mx-1.5 mb-1.5 h-3.5 w-px shrink-0 bg-outline-variant/50" />

          <button
            type="button"
            onClick={() => setActiveTab({ kind: "good_doujin" })}
            className={`relative flex shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg px-3 pt-1.5 pb-2.5 text-xs font-medium transition-colors ${
              tabInitialized && activeTab.kind === "good_doujin"
                ? "text-on-surface"
                : "text-on-surface-variant hover:text-on-surface"
            }`}
          >
            <Heart
              className="h-3.5 w-3.5 text-good-doujin"
              fill="currentColor"
            />
            <span>珍藏</span>
            {tabInitialized && activeTab.kind === "good_doujin" && (
              <span className="pointer-events-none absolute right-2.5 bottom-0 left-2.5 h-0.5 rounded-full bg-primary" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab({ kind: "read_review" })}
            className={`relative flex shrink-0 cursor-pointer items-center gap-1.5 rounded-t-lg px-3 pt-1.5 pb-2.5 text-xs font-medium transition-colors ${
              tabInitialized && activeTab.kind === "read_review"
                ? "text-on-surface"
                : "text-on-surface-variant hover:text-on-surface"
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />
            <span>已读完</span>
            {tabInitialized && activeTab.kind === "read_review" && (
              <span className="pointer-events-none absolute right-2.5 bottom-0 left-2.5 h-0.5 rounded-full bg-primary" />
            )}
          </button>

          <button
            type="button"
            onClick={() =>
              setEditor({
                mode: "create",
                name: "",
                colorKey: "amber",
                iconKey: "flag",
              })
            }
            title="新建清单"
            aria-label="新建清单"
            className="mb-1 ml-1 flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* 第二行：极简工具条（严格对齐藏库页的间距与收拢节奏） */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <div className="relative w-56 max-w-full xl:w-64">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" />
              <input
                ref={searchInputRef}
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                placeholder={`筛选名称或备注 (${formatShortcutLabel(shortcuts.focusSearch)})`}
                className="h-8 w-full rounded-full bg-surface-container-high pr-7 pl-8 text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:outline-none"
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

            {/* 粒度筛选下拉胶囊（与藏库页「全部/剩余」下拉胶囊视觉 1:1 对称） */}
            {tabInitialized && activeTab.kind === "list" && (
              <div ref={granularityMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() =>
                    setOpenToolbarMenu((m) =>
                      m === "granularity" ? null : "granularity",
                    )
                  }
                  className={`flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                    granularity !== "all"
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                  }`}
                >
                  <span>{activeGranularityOption.label}</span>
                  <span className="font-mono text-[11px] opacity-75">
                    {activeGranularityOption.count}
                  </span>
                  <ChevronDown className="h-3 w-3 opacity-70" />
                </button>
                {openToolbarMenu === "granularity" && (
                  <div className="absolute top-10 left-0 z-40 w-max min-w-[132px] overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                    {granularityOptions.map((g) => {
                      const active = granularity === g.id;
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => {
                            setGranularity(g.id);
                            setOpenToolbarMenu(null);
                          }}
                          className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                            active
                              ? "bg-secondary-container font-medium text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <span>{g.label}</span>
                          <span className="font-mono text-[11px] opacity-75">
                            {g.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {tabInitialized && activeTab.kind === "good_doujin" && onRandomPick && (
              <button
                type="button"
                onClick={() => onRandomPick({ pool: "good_doujin" })}
                title="从珍藏中随机打开"
                className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 text-xs font-medium text-good-doujin transition-colors hover:bg-surface-container-highest"
              >
                <DiceHeartIcon className="h-4 w-4" />
                <span>随机珍藏</span>
              </button>
            )}

            {/* 单枚排序/分组下拉胶囊（收起平铺三连按钮） */}
            <div ref={sortMenuRef} className="relative">
              <button
                type="button"
                onClick={() =>
                  setOpenToolbarMenu((m) => (m === "sort" ? null : "sort"))
                }
                title="排序与分组方式"
                className={`flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                  openToolbarMenu === "sort"
                    ? "bg-secondary-container text-on-secondary-container"
                    : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                }`}
              >
                <ActiveSortIcon className="h-3.5 w-3.5 text-on-surface-variant" />
                <span>{activeSortOption.label}</span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>
              {openToolbarMenu === "sort" && (
                <div className="absolute top-10 right-0 z-40 w-max min-w-[140px] overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high py-1 shadow-xl">
                  {sortOptions.map((opt) => {
                    const Icon = opt.icon;
                    const active = sortMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          updateSortMode(opt.id);
                          setOpenToolbarMenu(null);
                        }}
                        className={`flex w-full cursor-pointer items-center justify-between gap-4 whitespace-nowrap px-3 py-1.5 text-left text-xs transition-colors ${
                          active
                            ? "bg-secondary-container font-medium text-on-secondary-container"
                            : "text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <Icon className="h-3.5 w-3.5" />
                          {opt.label}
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

            {/* 单枚视图切换圆钮（一步切换封面网格 ↔ 列表视图） */}
            <button
              type="button"
              onClick={() =>
                updateViewMode(viewMode === "grid" ? "list" : "grid")
              }
              title={
                viewMode === "grid"
                  ? "当前为封面网格，点击切换列表视图"
                  : "当前为列表视图，点击切换封面网格"
              }
              aria-label="切换视图模式"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
            >
              {viewMode === "grid" ? (
                <LayoutGrid className="h-3.5 w-3.5" />
              ) : (
                <List className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* 主内容画廊（支持空白区框选 + Ctrl+滚轮密度缩放） */}
      <div
        ref={scrollRef}
        onPointerDown={marquee.onContainerPointerDown}
        className="min-h-0 flex-1 overflow-y-auto p-5"
      >
        {loading ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            加载中…
          </div>
        ) : activeTab.kind === "list" ? (
          visibleListItems.length === 0 ? (
            <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
              当前清单暂无条目
            </div>
          ) : groupedListItems ? (
            <div className="flex flex-col gap-6">
              {groupedListItems.map((group) => (
                <section key={group.workId} className="flex flex-col gap-2.5">
                  <button
                    type="button"
                    onClick={() => onOpenWork(group.workId)}
                    className="group flex w-fit cursor-pointer items-center gap-1.5 rounded-full px-1.5 py-0.5 text-left transition-colors hover:bg-surface-container-high"
                  >
                    <h2 className="text-xs font-semibold text-on-surface group-hover:text-primary">
                      {group.workTitle}
                    </h2>
                    <span className="font-mono text-[11px] text-on-surface-variant">
                      {group.items.length}
                    </span>
                    <ChevronRight className="h-3.5 w-3.5 text-on-surface-variant group-hover:text-primary" />
                  </button>

                  {viewMode === "grid" ? (
                    <div className="grid gap-3" style={gridStyle}>
                      {group.nodes.map(renderListNodeCard)}
                    </div>
                  ) : (
                    <div className="flex w-full shrink-0 flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low">
                      {group.nodes.map(renderListNodeRow)}
                    </div>
                  )}
                </section>
              ))}
            </div>
          ) : viewMode === "grid" ? (
            <div className="grid shrink-0 gap-3" style={gridStyle}>
              {collapsedVisibleListNodes.map(renderListNodeCard)}
            </div>
          ) : (
            <div className="flex w-full shrink-0 flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low">
              {collapsedVisibleListNodes.map(renderListNodeRow)}
            </div>
          )
        ) : sortedChapterItems.length === 0 ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            {activeTab.kind === "good_doujin"
              ? "还没有珍藏"
              : "暂无已读完记录"}
          </div>
        ) : groupedChapterItems ? (
          <div className="flex flex-col gap-6">
            {groupedChapterItems.map((group) => (
              <section key={group.workId} className="flex flex-col gap-2.5">
                <button
                  type="button"
                  onClick={() => onOpenWork(group.workId)}
                  className="group flex w-fit cursor-pointer items-center gap-1.5 rounded-full px-1.5 py-0.5 text-left transition-colors hover:bg-surface-container-high"
                >
                  <h2 className="text-xs font-semibold text-on-surface group-hover:text-primary">
                    {group.workTitle}
                  </h2>
                  <span className="font-mono text-[11px] text-on-surface-variant">
                    {group.items.length} 篇
                  </span>
                  <ChevronRight className="h-3.5 w-3.5 text-on-surface-variant group-hover:text-primary" />
                </button>

                {viewMode === "grid" ? (
                  <div className="grid shrink-0 gap-3" style={gridStyle}>
                    {group.nodes.map(renderChapterNodeCard)}
                  </div>
                ) : (
                  <div className="flex w-full shrink-0 flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low">
                    {group.nodes.map(renderChapterNodeRow)}
                  </div>
                )}
              </section>
            ))}
          </div>
        ) : viewMode === "grid" ? (
          <div className="grid shrink-0 gap-3" style={gridStyle}>
            {collapsedSortedChapterNodes.map(renderChapterNodeCard)}
          </div>
        ) : (
          <div className="flex w-full shrink-0 flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low">
            {collapsedSortedChapterNodes.map(renderChapterNodeRow)}
          </div>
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

      {/* 清单页多选底部悬浮工具条（自动展开选中的折叠合集节点） */}
      {marquee.selectionMode && (
        <SelectionActionBar
          selectedCount={selectedExpandedIds.length}
          unitLabel={activeTab.kind === "list" ? "项" : "篇"}
          onSelectAll={marquee.selectAll}
          onInvertSelection={marquee.invertSelection}
          onClear={marquee.clearSelection}
          actions={
            activeTab.kind === "list"
              ? lists.length > 1
                ? [
                    {
                      id: "move_list",
                      label: "移至其他清单",
                      icon: <FolderInput className="h-3.5 w-3.5" />,
                      onClick: () =>
                        setMovingItemIds({
                          sourceListId: activeTab.listId,
                          itemIds: selectedExpandedIds,
                        }),
                    },
                  ]
                : []
              : [
                  {
                    id: "add_list",
                    label: "个人清单",
                    icon: <ListPlus className="h-3.5 w-3.5" />,
                    onClick: () =>
                      setPickerTarget({
                        kind: "batch_chapters",
                        chapterIds: selectedExpandedIds,
                        title: `已选 ${selectedExpandedIds.length} 篇`,
                      }),
                  },
                  {
                    id: "toggle_good",
                    label: activeTab.kind === "good_doujin" ? "移出珍藏" : "标为珍藏",
                    tone: "good_doujin",
                    icon: (
                      <Heart
                        className="h-3.5 w-3.5"
                        fill={activeTab.kind === "good_doujin" ? "none" : "currentColor"}
                      />
                    ),
                    onClick: () => {
                      const ids = selectedExpandedIds;
                      const idSet = new Set(ids);
                      const snaps = chapterItems
                        .filter((c) => idSet.has(c.id))
                        .map((c) => ({
                          chapter_id: c.id,
                          is_good_doujin: c.is_good_doujin,
                        }));
                      const removing = activeTab.kind === "good_doujin";
                      void batchChapters({
                        chapter_ids: ids,
                        action: "set_good_doujin",
                        active: !removing,
                      })
                        .then(() => {
                          marquee.clearSelection();
                          void loadContent();
                          onShowUndo(
                            removing
                              ? `已将 ${ids.length} 篇移出珍藏`
                              : `已将 ${ids.length} 篇加入珍藏`,
                            async () => {
                              await restoreChaptersSnapshot(snaps);
                            },
                          );
                        })
                        .catch(() => {});
                    },
                  },
                  {
                    id: "toggle_read",
                    label: activeTab.kind === "read_review" ? "撤回未读" : "标为已读",
                    icon:
                      activeTab.kind === "read_review" ? (
                        <Circle className="h-3.5 w-3.5" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />
                      ),
                    onClick: () => {
                      const ids = selectedExpandedIds;
                      const idSet = new Set(ids);
                      const snaps = chapterItems
                        .filter((c) => idSet.has(c.id))
                        .map((c) => ({
                          chapter_id: c.id,
                          restore_read_state: true,
                          is_read: c.is_read,
                          read_page: c.read_page,
                          marked_read_at: c.marked_read_at,
                          last_read_at: c.last_read_at,
                        }));
                      const markRead = activeTab.kind !== "read_review";
                      void batchChapters({
                        chapter_ids: ids,
                        action: "set_read_state",
                        is_read: markRead,
                      })
                        .then(() => {
                          marquee.clearSelection();
                          void loadContent();
                          onShowUndo(
                            markRead
                              ? `已将 ${ids.length} 篇标为已读`
                              : `已将 ${ids.length} 篇标为未读`,
                            async () => {
                              await restoreChaptersSnapshot(snaps);
                            },
                          );
                        })
                        .catch(() => {});
                    },
                  },
                ]
          }
          dangerAction={
            activeTab.kind === "list"
              ? {
                  label: "移出清单",
                  icon: <Trash2 className="h-3.5 w-3.5" />,
                  onClick: () => {
                    const ids = selectedExpandedIds;
                    void removePersonalListItems(ids)
                      .then(() => {
                        marquee.clearSelection();
                        void loadLists();
                        void loadContent();
                        onShowUndo(`已从清单移出 ${ids.length} 项`, async () => {
                          await restorePersonalListItems(ids);
                        });
                      })
                      .catch(() => {});
                  },
                }
              : undefined
          }
        />
      )}

      {/* 折叠作品文件夹选话弹窗 */}
      {openedFolderModal && (
        <div
          {...backdropCloseProps(() => setOpenedFolderModal(null))}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2 border-b border-outline-variant/40 px-5 py-3.5">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <FolderOpen className="h-4 w-4 shrink-0 text-primary" />
                  <h3 className="truncate text-sm font-semibold text-on-surface">
                    {openedFolderModal.folderTitle}
                  </h3>
                </div>
                <div className="mt-0.5 flex items-center gap-2 text-[11px] text-on-surface-variant">
                  <button
                    type="button"
                    onClick={() => {
                      const wid = openedFolderModal.workId;
                      setOpenedFolderModal(null);
                      onOpenWork(wid);
                    }}
                    className="cursor-pointer truncate hover:text-primary"
                  >
                    {openedFolderModal.workTitle}
                  </button>
                  <span className="font-mono">
                    {openedFolderModal.kind === "list"
                      ? openedFolderModal.episodeTotal
                        ? `${openedFolderModal.entries.length}/${openedFolderModal.episodeTotal} 话`
                        : `${openedFolderModal.entries.length} 话`
                      : `${openedFolderModal.chapters.length} 话`}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setOpenedFolderModal(null)}
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 divide-y divide-outline-variant/35 overflow-y-auto">
              {openedFolderModal.kind === "list"
                ? openedFolderModal.entries.map((entry) => (
                    <div
                      key={entry.id}
                      onClick={() => {
                        setOpenedFolderModal(null);
                        if (entry.chapter_id !== null) {
                          onOpenReader(
                            entry.chapter_id,
                            entry.chapter_is_read
                              ? 0
                              : (entry.chapter_read_page ?? 0),
                          );
                        }
                      }}
                      className="flex cursor-pointer items-center gap-3 px-5 py-2.5 transition-colors hover:bg-surface-container-highest/70"
                    >
                      {entry.chapter_id !== null && (
                        <CoverImage
                          src={chapterCoverUrl(
                            entry.chapter_id,
                            entry.chapter_updated_at ?? undefined,
                          )}
                          alt={entry.chapter_title ?? ""}
                          className="h-12 w-8.5 shrink-0 rounded"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-on-surface">
                          {entry.chapter_title ?? entry.work_title}
                        </div>
                        {entry.note && (
                          <div className="mt-0.5 truncate text-[11px] text-primary/90">
                            {entry.note}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        title="从当前清单移出"
                        onClick={(e) => {
                          e.stopPropagation();
                          const removedId = entry.id;
                          void deletePersonalListItem(removedId)
                            .then(() => {
                              setOpenedFolderModal((prev) =>
                                prev && prev.kind === "list"
                                  ? prev.entries.length <= 1
                                    ? null
                                    : {
                                        ...prev,
                                        entries: prev.entries.filter(
                                          (x) => x.id !== removedId,
                                        ),
                                      }
                                  : prev,
                              );
                              void loadLists();
                              void loadContent();
                              onShowUndo("已从清单移出 1 项", async () => {
                                await restorePersonalListItems([removedId]);
                              });
                            })
                            .catch(() => {});
                        }}
                        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-error-container hover:text-on-error-container"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))
                : openedFolderModal.chapters.map((ch) => (
                    <div
                      key={ch.id}
                      onClick={() => {
                        setOpenedFolderModal(null);
                        onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page);
                      }}
                      className="flex cursor-pointer items-center gap-3 px-5 py-2.5 transition-colors hover:bg-surface-container-highest/70"
                    >
                      <CoverImage
                        src={chapterCoverUrl(ch.id, ch.cover_version)}
                        alt={ch.display_title}
                        className="h-12 w-8.5 shrink-0 rounded"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-on-surface">
                          {ch.display_title}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-on-surface-variant">
                          {ch.is_read
                            ? `已读 · ${ch.page_count}P`
                            : `${ch.read_page > 0 ? `${ch.read_page + 1}/` : ""}${ch.page_count}P`}
                        </div>
                      </div>
                      {activeTab.kind === "good_doujin" && (
                        <button
                          type="button"
                          title="移出珍藏"
                          onClick={(e) => {
                            e.stopPropagation();
                            void setChapterGoodDoujin(ch.id, false)
                              .then(() => {
                                setOpenedFolderModal((prev) =>
                                  prev && prev.kind === "chapters"
                                    ? prev.chapters.length <= 1
                                      ? null
                                      : {
                                          ...prev,
                                          chapters: prev.chapters.filter(
                                            (x) => x.id !== ch.id,
                                          ),
                                        }
                                    : prev,
                                );
                                void loadContent();
                                onShowUndo("已移出珍藏", async () => {
                                  await restoreChaptersSnapshot([
                                    { chapter_id: ch.id, is_good_doujin: true },
                                  ]);
                                });
                              })
                              .catch(() => {});
                          }}
                          className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-good-doujin hover:bg-surface-container"
                        >
                          <Heart className="h-3.5 w-3.5" fill="currentColor" />
                        </button>
                      )}
                    </div>
                  ))}
            </div>
          </div>
        </div>
      )}

      {/* 新建/编辑清单弹窗 */}
      {editor && (
        <PersonalListEditorModal
          mode={editor.mode}
          initialName={editor.name}
          initialColorKey={editor.colorKey}
          initialIconKey={editor.iconKey}
          canDelete={Boolean(
            editingListSummary && editingListSummary.slug !== "default_marks",
          )}
          onDelete={() => {
            if (!editingListSummary) return;
            const target = editingListSummary;
            setEditor(null);
            setDeletingList(target);
          }}
          onSubmit={handleSaveEditor}
          onClose={() => setEditor(null)}
        />
      )}

      {/* 移动条目至其他清单（支持单条与批量） */}
      {movingItemIds && (
        <div
          {...backdropCloseProps(() => setMovingItemIds(null))}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-xs flex-col gap-2 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-on-surface">
              移至其他清单（{movingItemIds.itemIds.length} 项）
            </h3>
            <div className="mt-1 flex flex-col gap-1.5">
              {lists
                .filter((l) => l.id !== movingItemIds.sourceListId)
                .map((l) => {
                  const color = getPersonalListColor(l.color_key);
                  const Icon = getPersonalListIcon(l.icon_key);
                  return (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() => {
                        const payload = movingItemIds;
                        setMovingItemIds(null);
                        void movePersonalListItems(payload.itemIds, l.id)
                          .then(() => {
                            marquee.clearSelection();
                            onNotify(
                              `已移至「${l.name}」（${payload.itemIds.length} 项）`,
                            );
                            void loadLists();
                            void loadContent();
                          })
                          .catch(() => {});
                      }}
                      className="flex cursor-pointer items-center gap-2.5 rounded-xl bg-surface-container px-3 py-2 text-left text-xs text-on-surface hover:bg-surface-container-highest"
                    >
                      <Icon className={`h-3.5 w-3.5 ${color.textClass}`} />
                      <span className="truncate">{l.name}</span>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      {editingNoteItem && (
        <PromptDialog
          title="编辑条目备注"
          initialValue={editingNoteItem.note}
          placeholder="留空则清除备注"
          onSubmit={(val) => {
            const target = editingNoteItem;
            setEditingNoteItem(null);
            void updatePersonalListItemNote(target.id, val)
              .then(() => void loadContent())
              .catch(() => {});
          }}
          onCancel={() => setEditingNoteItem(null)}
        />
      )}

      {deletingList && (
        <ConfirmDialog
          title={`删除清单「${deletingList.name}」？`}
          description="仅删除清单归属关系，不会影响本地作品和磁盘文件。"
          confirmLabel="删除"
          danger
          onConfirm={() => {
            const target = deletingList;
            setDeletingList(null);
            void deletePersonalList(target.id)
              .then(() => {
                void loadLists();
              })
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "删除失败"),
              );
          }}
          onCancel={() => setDeletingList(null)}
        />
      )}

      {pickerTarget && (
        <PersonalListPickerModal
          target={pickerTarget}
          onSaved={() => {
            const wasBatch = pickerTarget.kind === "batch_chapters";
            setPickerTarget(null);
            if (wasBatch) marquee.clearSelection();
            void loadLists();
            void loadContent();
          }}
          onClose={() => setPickerTarget(null)}
        />
      )}

      {listTabMenu && (
        <ContextMenu
          x={listTabMenu.x}
          y={listTabMenu.y}
          header={listTabMenu.list.name}
          entries={buildListTabMenu(listTabMenu.list)}
          onClose={() => setListTabMenu(null)}
        />
      )}

      {entryMenu && (
        <ContextMenu
          x={entryMenu.x}
          y={entryMenu.y}
          header={entryMenu.entry.chapter_title ?? entryMenu.entry.work_title}
          entries={buildEntryMenu(entryMenu.entry)}
          onClose={() => setEntryMenu(null)}
        />
      )}

      {chapterMenu && (
        <ContextMenu
          x={chapterMenu.x}
          y={chapterMenu.y}
          header={chapterMenu.chapter.display_title}
          entries={buildChapterMenu(chapterMenu.chapter)}
          onClose={() => setChapterMenu(null)}
        />
      )}

      {folderNodeMenu && (
        <ContextMenu
          x={folderNodeMenu.x}
          y={folderNodeMenu.y}
          header={folderNodeMenu.node.folderTitle}
          entries={
            folderNodeMenu.kind === "list_folder"
              ? buildListFolderMenu(folderNodeMenu.node)
              : buildChapterFolderMenu(folderNodeMenu.node)
          }
          onClose={() => setFolderNodeMenu(null)}
        />
      )}
    </div>
  );
}
