import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import { suggestFolderName } from "../utils/folderNamePrefix";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Circle,
  Download,
  Edit3,
  Flag,
  Folder,
  FolderInput,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  Heart,
  Image as ImageIcon,
  LayoutGrid,
  List,
  ListChecks,
  ListPlus,
  MoreVertical,
  Play,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  absorbChaptersIntoFolder,
  batchChapters,
  batchFolder,
  chapterCoverUrl,
  createFolderFromChapters,
  ejectChaptersFromFolder,
  fetchPersonalLists,
  fetchWorkDetail,
  fetchWorks,
  folderCoverUrl,
  getLibrarySourceMode,
  isPhonePeerConfigured,
  moveChaptersToWork,
  moveFolderToWork,
  patchChapter,
  patchFolder,
  patchWork,
  pullChapterFromPhone,
  pushChapterToPhone,
  renameWorkOnDisk,
  reorderFolderChapters,
  reorderWorkChapters,
  reorderWorkTopEntries,
  resetFolderCover,
  resetWorkChapterOrder,
  resetWorkCover,
  restoreChaptersSnapshot,
  restoreFolderCover,
  restoreWorkCover,
  revealInExplorer,
  setChapterGoodDoujin,
  setFolderCoverFromChapter,
  setWorkCoverFromChapter,
  setWorkReadState,
  trashChapter,
  trashFolder,
  trashWork,
  undoFolderMove,
  updateChapterProgress,
  uploadChapterCover,
  uploadChapterCoverFromPath,
  uploadFolderCover,
  uploadFolderCoverFromPath,
  uploadWorkCover,
  uploadWorkCoverFromPath,
  workCoverUrl,
  type ChapterDisplayMode,
  type ChapterFolderItem,
  type ChapterItem,
  type ChapterSnapshotEntry,
  type ChapterSortMode,
  type MarkFilterMode,
  type PersonalListSummary,
  type RandomPickRequest,
  type ReorderWorkEntry,
  type SortDirection,
  type TagItem,
  type WorkDetailResponse,
  type WorkSummary,
} from "../api/client";
import { useChapterGestures } from "../hooks/useChapterGestures";
import { useGridDensity } from "../hooks/useGridDensity";
import { useKeyboardGridNav } from "../hooks/useKeyboardGridNav";
import { useKeyboardReorder } from "../hooks/useKeyboardReorder";
import type { ShowUndoFn } from "../hooks/useUndoPill";
import {
  isEditableElement,
  matchesContextMenuShortcut,
  matchesShortcut,
  useShortcuts,
} from "../shortcuts";
import { computeChapterProgressUi } from "../reader/readingSession";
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
import { DiceIcon } from "./MihonIcons";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import { getPersonalListColor, getPersonalListIcon } from "./personalListTheme";
import { SelectionActionBar } from "./SelectionActionBar";

type ChapterViewMode = "grid" | "list";
type ChapterReadFilter = "all" | "unread" | "read";
type ChapterScopeFilter =
  | { kind: "all" }
  | { kind: "good_doujin" }
  | { kind: "flagged" }
  | { kind: "personal_list"; listId: number };

interface WorkDetailViewProps {
  workId: number;
  initialMarkFilter?: MarkFilterMode;
  onBack: () => void;
  onOpenReader: (
    chapterId: number,
    initialPage?: number,
    randomScope?: RandomPickRequest,
  ) => void;
  onRandomPick: (scope: RandomPickRequest) => void;
  onFilterByTag?: (tag: TagItem) => void;
  onNotify: (msg: string) => void;
  onShowUndo: ShowUndoFn;
  refreshSignal: number;
  resumeSignal?: number;
  suspended?: boolean;
}

const CHAPTER_VIEW_KEY = "mienna.detail.chapterView";
const WORK_DETAIL_CACHE_MAX = 24;
const workDetailCache = {
  sourceMode: "" as string,
  entries: new Map<number, WorkDetailResponse>(),
  personalLists: null as PersonalListSummary[] | null,
  inflight: new Map<number, Promise<WorkDetailResponse | null>>(),
};

export function getCachedWorkDetail(workId: number): WorkDetailResponse | null {
  const mode = getLibrarySourceMode();
  if (workDetailCache.sourceMode !== mode) {
    workDetailCache.sourceMode = mode;
    workDetailCache.entries.clear();
    workDetailCache.personalLists = null;
    workDetailCache.inflight.clear();
    return null;
  }
  const hit = workDetailCache.entries.get(workId);
  if (!hit) return null;
  // LRU refresh
  workDetailCache.entries.delete(workId);
  workDetailCache.entries.set(workId, hit);
  return hit;
}

function putCachedWorkDetail(data: WorkDetailResponse) {
  const mode = getLibrarySourceMode();
  if (workDetailCache.sourceMode !== mode) {
    workDetailCache.sourceMode = mode;
    workDetailCache.entries.clear();
    workDetailCache.personalLists = null;
    workDetailCache.inflight.clear();
  }
  workDetailCache.entries.delete(data.work.id);
  workDetailCache.entries.set(data.work.id, data);
  while (workDetailCache.entries.size > WORK_DETAIL_CACHE_MAX) {
    const oldestKey = workDetailCache.entries.keys().next().value;
    if (oldestKey === undefined) break;
    workDetailCache.entries.delete(oldestKey);
  }
}

/**
 * 预热作品详情缓存（用于首开详情页与「阅读器 → 详情页」背后备底，彻底消灭空白/加载中闪帧）。
 */
export async function prefetchWorkDetail(
  workId: number,
  forceRefresh = false,
): Promise<WorkDetailResponse | null> {
  if (!forceRefresh) {
    const cached = getCachedWorkDetail(workId);
    if (cached) return cached;
  }
  const mode = getLibrarySourceMode();
  if (workDetailCache.sourceMode !== mode) {
    workDetailCache.sourceMode = mode;
    workDetailCache.entries.clear();
    workDetailCache.personalLists = null;
    workDetailCache.inflight.clear();
  }
  const existing = workDetailCache.inflight.get(workId);
  if (existing) return existing;

  const task = Promise.all([
    fetchWorkDetail(workId),
    workDetailCache.personalLists
      ? Promise.resolve(workDetailCache.personalLists)
      : fetchPersonalLists().catch(() => [] as PersonalListSummary[]),
  ])
    .then(([data, pls]) => {
      if (getLibrarySourceMode() === mode) {
        workDetailCache.personalLists = pls;
        putCachedWorkDetail(data);
      }
      return data;
    })
    .catch(() => null)
    .finally(() => {
      if (workDetailCache.inflight.get(workId) === task) {
        workDetailCache.inflight.delete(workId);
      }
    });

  workDetailCache.inflight.set(workId, task);
  return task;
}

const DISPLAY_MODE_OPTIONS: Array<{ id: ChapterDisplayMode; label: string }> = [
  { id: "translated_only", label: "仅译名" },
  { id: "original_only", label: "仅原名" },
  { id: "translated_and_original", label: "译名 + 原名" },
  { id: "chapter_number", label: "篇目序号" },
];

const SORT_MODE_OPTIONS: Array<{ id: ChapterSortMode; label: string }> = [
  { id: "alphabet", label: "按名称" },
  { id: "import_date", label: "导入日期" },
  { id: "custom", label: "手动排序" },
];

function loadChapterView(): ChapterViewMode {
  try {
    return localStorage.getItem(CHAPTER_VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function joinWinPath(rootPath: string, relPath: string): string {
  return `${rootPath.replace(/[\\/]+$/, "")}\\${relPath.replace(/\//g, "\\")}`;
}

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function initialScopeFromMark(mark: MarkFilterMode): ChapterScopeFilter {
  if (mark === "good_doujin") return { kind: "good_doujin" };
  if (mark === "flagged") return { kind: "flagged" };
  return { kind: "all" };
}

function sortBadgeLabel(mode: ChapterSortMode, dir: SortDirection): string {
  if (mode === "custom") return "手动排序";
  const name = mode === "import_date" ? "导入日期" : "按名称";
  return `${name} ${dir === "desc" ? "↓" : "↑"}`;
}

export function WorkDetailView({
  workId,
  initialMarkFilter = "none",
  onBack,
  onOpenReader,
  onRandomPick,
  onNotify,
  onShowUndo,
  refreshSignal,
  resumeSignal = 0,
  suspended = false,
}: WorkDetailViewProps) {
  const { shortcuts } = useShortcuts();
  const initialCachedDetail = getCachedWorkDetail(workId);
  const [detail, setDetail] = useState<WorkDetailResponse | null>(
    initialCachedDetail,
  );
  const [transferBusy, setTransferBusy] = useState(false);
  const [allPersonalLists, setAllPersonalLists] = useState<
    PersonalListSummary[]
  >(() => workDetailCache.personalLists ?? []);
  const [loading, setLoading] = useState(!initialCachedDetail);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (detail) {
      putCachedWorkDetail(detail);
    }
  }, [detail]);

  useEffect(() => {
    if (!loading || detail) {
      setShowLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => setShowLoadingHint(true), 180);
    return () => window.clearTimeout(timer);
  }, [loading, detail]);

  const [chapterView, setChapterView] =
    useState<ChapterViewMode>(loadChapterView);
  const [scopeFilter, setScopeFilter] = useState<ChapterScopeFilter>(() =>
    initialScopeFromMark(initialMarkFilter),
  );
  const [readFilter, setReadFilter] = useState<ChapterReadFilter>("all");
  const [searchBarOpen, setSearchBarOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [activeFolderRelPath, setActiveFolderRelPath] = useState<string | null>(
    null,
  );

  // 各种弹窗与右键菜单
  const [moreMenuPos, setMoreMenuPos] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [batchMenu, setBatchMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [chapterMenu, setChapterMenu] = useState<{
    x: number;
    y: number;
    chapter: ChapterItem;
  } | null>(null);
  const [folderMenu, setFolderMenu] = useState<{
    x: number;
    y: number;
    folder: ChapterFolderItem;
    chapters: ChapterItem[];
  } | null>(null);
  const [folderPickerAction, setFolderPickerAction] = useState<{
    title: string;
    chapterIds: number[];
    excludeFolderIds: number[];
    fromActiveFolder: boolean;
  } | null>(null);
  const [promptAction, setPromptAction] = useState<
    | { kind: "rename_work"; initial: string }
    | { kind: "translate_chapter"; chapter: ChapterItem }
    | { kind: "translate_folder"; folder: ChapterFolderItem }
    | {
        kind: "create_folder";
        chapterIds: number[];
        draggedIds: number[];
        targetChapterId: number | null;
        standbyOrder: number[] | null;
        initial: string;
        targetCustomOrder?: number;
      }
    | null
  >(null);

  // 移出/移入/确认新建合集异步 I/O 期间的乐观隐藏 ID（不含弹窗待命态，待命态保留原地虚线槽不重排）
  const [pendingHiddenIds, setPendingHiddenIds] = useState<ReadonlySet<number>>(
    () => new Set(),
  );

  // 移出/移入松手第 1 拍（0->170ms）：浮空卡片加速弧线飞入目标并缩入
  const [consumedGhost, setConsumedGhost] = useState<{
    id: number;
    left: number;
    top: number;
    width: number;
    height: number;
    opacity: number;
    targetDx: number;
    targetDy: number;
    coverUrl: string;
    title: string;
    stackCount: number;
    isList: boolean;
    aboveHeader: boolean;
  } | null>(null);
  const consumedGhostRef = useRef<HTMLDivElement | null>(null);

  // 第 2 拍撞击脉冲（移入已有合集 -> 145ms 卡点 Q弹吞咽 + 扫光 + 话数跳动 + +N；新建确认 -> 聚合成团绽放）
  const [folderPulse, setFolderPulse] = useState<{
    folderId: number;
    kind: "swallow" | "born";
    count: number;
    key: number;
  } | null>(null);

  // 顶栏「移出合集」两拍接住脉冲：waiting（0->135ms 等卡片飞入）-> impact（135->480ms 向左轻送回弹再淡出）
  const [exitCatchPulse, setExitCatchPulse] = useState<{
    count: number;
    phase: "waiting" | "impact";
    key: number;
  } | null>(null);
  // 移出合集最后一篇、合集自动消失退回顶层时的柔顺过场状态（fade-out -> 切回顶层 -> fade-in + 移出篇目落位高亮）
  const [folderExitTransition, setFolderExitTransition] = useState<
    "idle" | "exiting" | "entering"
  >("idle");
  const [landedChapterPulse, setLandedChapterPulse] = useState<{
    ids: ReadonlySet<number>;
    key: number;
  } | null>(null);

  // 顶栏淡出后合集话数胶囊跳动提示（确认话数已减少）
  const [headerCountPopKey, setHeaderCountPopKey] = useState<number>(0);
  const [confirmTrash, setConfirmTrash] = useState<
    | { kind: "work"; title: string; path: string }
    | { kind: "chapter"; chapter: ChapterItem; path: string }
    | { kind: "folder"; folder: ChapterFolderItem; path: string }
    | { kind: "batch_chapters"; chapterIds: number[] }
    | null
  >(null);

  // 合集左右快滑防误触确认弹窗
  const [pendingFolderSwipe, setPendingFolderSwipe] = useState<{
    folder: ChapterFolderItem;
    chapters: ChapterItem[];
    action: "read" | "good_doujin";
    targetValue: boolean;
  } | null>(null);

  // 拖拽松手乐观顺序锁定：避免 pointerup 清预览与 HTTP 返回之间的二次 FLIP 弹回
  const [optimisticOrder, setOptimisticOrder] = useState<{
    scopeKey: string;
    ids: number[];
  } | null>(null);

  // 移动篇目/文件夹弹窗（支持单篇、批量与整个作品文件夹）、分类设置弹窗与清单弹窗
  const [movingChapterIds, setMovingChapterIds] = useState<number[] | null>(
    null,
  );
  const [movingFolder, setMovingFolder] = useState<ChapterFolderItem | null>(
    null,
  );
  const [movingTitle, setMovingTitle] = useState("");
  const [targetWorks, setTargetWorks] = useState<WorkSummary[]>([]);
  const [targetWorkId, setTargetWorkId] = useState<number>(0);
  const [moveSearch, setMoveSearch] = useState("");
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [listPickerTarget, setListPickerTarget] = useState<
    | { kind: "work"; workId: number; title: string }
    | { kind: "chapter"; chapterId: number; title: string }
    | { kind: "batch_chapters"; chapterIds: number[]; title: string }
    | null
  >(null);

  // 封面直接上传与拖放高亮状态（支持作品主封面、单篇与合集卡片）
  const [coverHoverTarget, setCoverHoverTarget] = useState<
    | { kind: "work"; id: number }
    | { kind: "chapter"; id: number }
    | { kind: "folder"; id: number }
    | null
  >(null);
  const workCoverInputRef = useRef<HTMLInputElement>(null);
  const folderCoverInputRef = useRef<HTMLInputElement>(null);

  const outerScrollRef = useRef<HTMLDivElement>(null);
  const chapterScrollRef = useRef<HTMLDivElement>(null);
  const savedTopScrollRef = useRef<{ outer: number; inner: number } | null>(
    null,
  );
  const prevFolderRelRef = useRef<string | null>(null);
  const prefsPopoverRef = useRef<HTMLDivElement>(null);
  const flipRectsRef = useRef<Map<number, { left: number; top: number }>>(
    new Map(),
  );
  const prevOrderSigRef = useRef<string>("");
  const flipAnimationsRef = useRef<Map<HTMLElement, Animation>>(new Map());

  useEffect(() => {
    setScopeFilter(initialScopeFromMark(initialMarkFilter));
    setReadFilter("all");
    savedTopScrollRef.current = null;
    prevFolderRelRef.current = null;
    setActiveFolderRelPath(null);
    setOptimisticOrder(null);
    setPendingHiddenIds(new Set());
    setConsumedGhost(null);
    setFolderPulse(null);
    setExitCatchPulse(null);
    setFolderExitTransition("idle");
    setLandedChapterPulse(null);
    setPendingFolderSwipe(null);
  }, [initialMarkFilter, workId]);

  useEffect(() => {
    if (!folderPulse) return;
    const timer = window.setTimeout(() => setFolderPulse(null), 740);
    return () => window.clearTimeout(timer);
  }, [folderPulse]);

  useEffect(() => {
    if (!landedChapterPulse) return;
    const timer = window.setTimeout(() => setLandedChapterPulse(null), 620);
    return () => window.clearTimeout(timer);
  }, [landedChapterPulse]);

  useEffect(() => {
    if (folderExitTransition !== "entering") return;
    const timer = window.setTimeout(() => setFolderExitTransition("idle"), 260);
    return () => window.clearTimeout(timer);
  }, [folderExitTransition]);

  useEffect(() => {
    if (!exitCatchPulse) return;
    if (exitCatchPulse.phase === "waiting") {
      const t = window.setTimeout(() => {
        setExitCatchPulse((cur) =>
          cur && cur.key === exitCatchPulse.key
            ? { ...cur, phase: "impact" }
            : cur,
        );
      }, 135);
      return () => window.clearTimeout(t);
    }
    const doneTimer = window.setTimeout(() => {
      setExitCatchPulse(null);
      setHeaderCountPopKey(Date.now());
    }, 360);
    return () => window.clearTimeout(doneTimer);
  }, [exitCatchPulse]);

  // 移出/移入松手第 1 拍（0->175ms）：精准加速弧线飞入目标中心，与 145ms 第 2 拍撞击严丝合缝接力
  useLayoutEffect(() => {
    if (!consumedGhost) return;
    const el = consumedGhostRef.current;
    if (!el) return;
    const anim = el.animate(
      [
        {
          transform: "translate3d(0, 0, 0) scale(1) rotate(0deg)",
          opacity: consumedGhost.opacity,
          offset: 0,
        },
        {
          transform: `translate3d(${consumedGhost.targetDx * 0.58}px, ${consumedGhost.targetDy * 0.58 - 10}px, 0) scale(0.54) rotate(-5deg)`,
          opacity: Math.min(1, consumedGhost.opacity * 0.96),
          offset: 0.55,
        },
        {
          transform: `translate3d(${consumedGhost.targetDx}px, ${consumedGhost.targetDy}px, 0) scale(0.16) rotate(-8deg)`,
          opacity: 0,
          offset: 1,
        },
      ],
      {
        duration: 175,
        easing: "cubic-bezier(0.32, 0, 0.25, 1)",
        fill: "forwards",
      },
    );
    let cancelled = false;
    anim.onfinish = () => {
      if (!cancelled) setConsumedGhost(null);
    };
    const fallback = window.setTimeout(() => {
      if (!cancelled) setConsumedGhost(null);
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(fallback);
      anim.cancel();
    };
  }, [consumedGhost]);

  const openFolder = useCallback((relPath: string) => {
    savedTopScrollRef.current = {
      outer: outerScrollRef.current?.scrollTop ?? 0,
      inner: chapterScrollRef.current?.scrollTop ?? 0,
    };
    setActiveFolderRelPath(relPath);
  }, []);

  // 进出合集时记住并恢复作者顶层滚动条位置（兼容宽屏右侧容器与窄屏整页滚动）
  useLayoutEffect(() => {
    const prev = prevFolderRelRef.current;
    prevFolderRelRef.current = activeFolderRelPath;
    if (prev === activeFolderRelPath) return;

    if (prev !== null && activeFolderRelPath === null) {
      const saved = savedTopScrollRef.current;
      savedTopScrollRef.current = null;
      if (saved) {
        if (outerScrollRef.current) {
          outerScrollRef.current.scrollTop = saved.outer;
        }
        if (chapterScrollRef.current) {
          chapterScrollRef.current.scrollTop = saved.inner;
        }
      }
    } else if (prev === null && activeFolderRelPath !== null) {
      if (chapterScrollRef.current) chapterScrollRef.current.scrollTop = 0;
      if (outerScrollRef.current) outerScrollRef.current.scrollTop = 0;
    }
  }, [activeFolderRelPath]);

  useEffect(() => {
    if (!prefsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (prefsPopoverRef.current?.contains(e.target as Node)) return;
      setPrefsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || matchesShortcut(e, shortcuts.goBack)) {
        e.preventDefault();
        e.stopPropagation();
        setPrefsOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [prefsOpen, shortcuts.goBack]);

  const updateChapterView = (next: ChapterViewMode) => {
    setChapterView(next);
    try {
      localStorage.setItem(CHAPTER_VIEW_KEY, next);
    } catch {
      // 忽略
    }
  };

  const load = useCallback(async () => {
    const cached = getCachedWorkDetail(workId);
    if (!cached) {
      setLoading(true);
    }
    setError(null);
    try {
      const [data, pls] = await Promise.all([
        fetchWorkDetail(workId),
        fetchPersonalLists().catch(() => [] as PersonalListSummary[]),
      ]);
      workDetailCache.personalLists = pls;
      putCachedWorkDetail(data);
      setDetail(data);
      setAllPersonalLists(pls);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  // 响应左侧「续读」胶囊点击：直接打开本作者最近读到的篇目并回到上次页码
  const lastHandledResumeRef = useRef(resumeSignal);
  useEffect(() => {
    if (resumeSignal === lastHandledResumeRef.current) return;
    lastHandledResumeRef.current = resumeSignal;
    if (!detail) return;
    const { work: currentWork, chapters: allChapters } = detail;
    if (allChapters.length === 0) return;

    let latestChapter: ChapterItem | null = null;
    for (const ch of allChapters) {
      if (ch.last_read_at && ch.last_read_at > 0) {
        if (
          !latestChapter ||
          ch.last_read_at > (latestChapter.last_read_at ?? 0)
        ) {
          latestChapter = ch;
        }
      }
    }

    if (latestChapter) {
      onOpenReader(latestChapter.id, undefined, {
        anchor_work_id: currentWork.id,
      });
      return;
    }

    const fallbackId = currentWork.resume_chapter_id || allChapters[0].id;
    const fallbackCh = allChapters.find((c) => c.id === fallbackId) ?? allChapters[0];
    onOpenReader(fallbackCh.id, undefined, {
      anchor_work_id: currentWork.id,
    });
  }, [resumeSignal, detail, onOpenReader]);

  // 监听来自 App.tsx 的 Tauri 原生文件拖放换封面事件
  useEffect(() => {
    const onHover = (ev: Event) => {
      const target = (
        ev as CustomEvent<{
          kind: "work" | "chapter" | "folder";
          id: number;
        } | null>
      ).detail;
      setCoverHoverTarget(target);
    };
    const onDropFile = (ev: Event) => {
      const info = (
        ev as CustomEvent<{
          kind: "work" | "chapter" | "folder";
          id: number;
          filePath: string;
        }>
      ).detail;
      if (!info?.filePath) return;
      if (info.kind === "work" && info.id === workId) {
        void uploadWorkCoverFromPath(workId, info.filePath)
          .then(() => {
            onNotify("已更新作品主封面");
            void load();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "更换封面失败"),
          );
      } else if (info.kind === "chapter") {
        void uploadChapterCoverFromPath(info.id, info.filePath)
          .then(() => {
            onNotify("已更新篇目封面");
            void load();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "更换封面失败"),
          );
      } else if (info.kind === "folder") {
        void uploadFolderCoverFromPath(info.id, info.filePath)
          .then(() => {
            onNotify("已更新合集封面");
            void load();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "更换封面失败"),
          );
      }
    };
    window.addEventListener("mienna:cover-drag-hover", onHover);
    window.addEventListener("mienna:cover-drop-file", onDropFile);
    return () => {
      window.removeEventListener("mienna:cover-drag-hover", onHover);
      window.removeEventListener("mienna:cover-drop-file", onDropFile);
    };
  }, [workId, load, onNotify]);

  const folders = useMemo(() => detail?.folders ?? [], [detail]);

  const activeFolder = useMemo(
    () =>
      activeFolderRelPath
        ? folders.find((f) => f.rel_path === activeFolderRelPath) ?? null
        : null,
    [activeFolderRelPath, folders],
  );

  // 若当前钻入的文件夹已被删除或移走，自动退回作者顶层
  useEffect(() => {
    if (activeFolderRelPath && detail && !activeFolder) {
      setActiveFolderRelPath(null);
    }
  }, [activeFolderRelPath, detail, activeFolder]);

  const hasDetailModalOpen = Boolean(
    suspended ||
      prefsOpen ||
      moreMenuPos ||
      batchMenu ||
      chapterMenu ||
      folderMenu ||
      folderPickerAction ||
      promptAction ||
      confirmTrash ||
      pendingFolderSwipe ||
      movingChapterIds ||
      movingFolder ||
      categoryPickerOpen ||
      listPickerTarget,
  );

  // 详情页统一单手返回、侧键返回与 Ctrl+F 隐形过滤条：搜索条 → 子文件夹 → 作者顶层 → 书架
  useEffect(() => {
    if (suspended) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (hasDetailModalOpen) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        setSearchBarOpen(true);
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
        return;
      }

      if (e.key === "Escape" && searchBarOpen) {
        e.preventDefault();
        e.stopPropagation();
        setSearchQuery("");
        setSearchBarOpen(false);
        return;
      }

      if (isEditableElement(e.target)) return;

      if (e.key === "Escape" || matchesShortcut(e, shortcuts.goBack)) {
        e.preventDefault();
        e.stopPropagation();
        if (activeFolderRelPath) {
          setActiveFolderRelPath(null);
        } else {
          onBack();
        }
        return;
      }

      if (matchesShortcut(e, shortcuts.randomFiltered)) {
        e.preventDefault();
        onRandomPick({ pool: "in_work", work_id: workId });
      } else if (matchesShortcut(e, shortcuts.randomGoodDoujin)) {
        e.preventDefault();
        onRandomPick({ pool: "good_doujin" });
      }
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 3 && !hasDetailModalOpen) {
        e.preventDefault();
      }
    };

    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3 && !hasDetailModalOpen) {
        e.preventDefault();
        if (activeFolderRelPath) {
          setActiveFolderRelPath(null);
        } else {
          onBack();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [
    suspended,
    hasDetailModalOpen,
    searchBarOpen,
    shortcuts,
    activeFolderRelPath,
    onBack,
    onRandomPick,
    workId,
  ]);

  const normalizedSearchQuery = searchQuery.trim().toLowerCase();

  const matchesSearchText = useCallback(
    (displayTitle: string, originalTitle: string, translatedTitle?: string | null) => {
      if (!normalizedSearchQuery) return true;
      return (
        displayTitle.toLowerCase().includes(normalizedSearchQuery) ||
        originalTitle.toLowerCase().includes(normalizedSearchQuery) ||
        Boolean(translatedTitle?.toLowerCase().includes(normalizedSearchQuery))
      );
    },
    [normalizedSearchQuery],
  );

  const matchesNonSearchFilters = useCallback(
    (c: ChapterItem) => {
      if (scopeFilter.kind === "good_doujin" && !c.is_good_doujin) return false;
      if (scopeFilter.kind === "flagged" && !c.is_flagged) return false;
      if (
        scopeFilter.kind === "personal_list" &&
        !c.personal_lists.some((pl) => pl.id === scopeFilter.listId)
      ) {
        return false;
      }
      if (readFilter === "unread" && c.is_read) return false;
      if (readFilter === "read" && !c.is_read) return false;
      return true;
    },
    [scopeFilter, readFilter],
  );

  const matchesFilters = useCallback(
    (c: ChapterItem) => {
      if (!matchesNonSearchFilters(c)) return false;
      return matchesSearchText(
        c.display_title,
        c.original_title,
        c.translated_title,
      );
    },
    [matchesNonSearchFilters, matchesSearchText],
  );

  // 作者顶层混合条目（直属单篇 + 子文件夹），严格保留后端排好的混排顺序
  type TopEntryItem =
    | { kind: "chapter"; gestureId: number; chapter: ChapterItem }
    | {
        kind: "folder";
        gestureId: number;
        folder: ChapterFolderItem;
        chapters: ChapterItem[];
        matchedChapters: ChapterItem[];
      };

  const folderChaptersMap = useMemo(() => {
    const map = new Map<string, ChapterItem[]>();
    if (!detail) return map;
    for (const c of detail.chapters) {
      if (c.folder_rel_path) {
        const list = map.get(c.folder_rel_path);
        if (list) list.push(c);
        else map.set(c.folder_rel_path, [c]);
      }
    }
    return map;
  }, [detail]);

  const topEntries = useMemo<TopEntryItem[]>(() => {
    if (!detail) return [];
    const folderByRel = new Map<string, ChapterFolderItem>();
    for (const f of folders) folderByRel.set(f.rel_path, f);
    const seenFolders = new Set<string>();
    const out: TopEntryItem[] = [];
    const hasFilter =
      scopeFilter.kind !== "all" ||
      readFilter !== "all" ||
      normalizedSearchQuery.length > 0;

    for (const c of detail.chapters) {
      const fRel = c.folder_rel_path;
      if (fRel) {
        if (seenFolders.has(fRel)) continue;
        const folder = folderByRel.get(fRel);
        if (!folder) {
          if (matchesFilters(c)) {
            out.push({ kind: "chapter", gestureId: c.id, chapter: c });
          }
          continue;
        }
        seenFolders.add(fRel);
        const allEps = folderChaptersMap.get(fRel) ?? [];
        const folderTitleMatched =
          normalizedSearchQuery.length > 0 &&
          matchesSearchText(
            folder.display_title,
            folder.original_title,
            folder.translated_title,
          );
        const matchedEps = hasFilter
          ? allEps.filter(
              folderTitleMatched ? matchesNonSearchFilters : matchesFilters,
            )
          : allEps;
        if (!hasFilter || matchedEps.length > 0) {
          out.push({
            kind: "folder",
            gestureId: -folder.id,
            folder,
            chapters: allEps,
            matchedChapters: matchedEps,
          });
        }
      } else if (matchesFilters(c)) {
        out.push({ kind: "chapter", gestureId: c.id, chapter: c });
      }
    }
    return out;
  }, [
    detail,
    folders,
    folderChaptersMap,
    scopeFilter,
    readFilter,
    normalizedSearchQuery,
    matchesSearchText,
    matchesNonSearchFilters,
    matchesFilters,
  ]);

  const displayedChapters = useMemo(() => {
    if (!detail) return [];
    if (activeFolder) {
      const eps = folderChaptersMap.get(activeFolder.rel_path) ?? [];
      return eps.filter(matchesFilters);
    }
    return detail.chapters.filter((c) => !c.folder_rel_path && matchesFilters(c));
  }, [detail, activeFolder, folderChaptersMap, matchesFilters]);

  const visibleGestureIds = useMemo(
    () =>
      activeFolder
        ? displayedChapters.map((c) => c.id)
        : topEntries.map((e) => e.gestureId),
    [activeFolder, displayedChapters, topEntries],
  );

  const chapterMap = useMemo(() => {
    const map = new Map<number, ChapterItem>();
    if (!detail) return map;
    for (const c of detail.chapters) map.set(c.id, c);
    return map;
  }, [detail]);

  const topEntryMap = useMemo(() => {
    const map = new Map<number, TopEntryItem>();
    for (const entry of topEntries) map.set(entry.gestureId, entry);
    return map;
  }, [topEntries]);

  const folderByIdMap = useMemo(() => {
    const map = new Map<number, ChapterFolderItem>();
    for (const f of folders) map.set(f.id, f);
    return map;
  }, [folders]);

  const parseNumericId = useCallback((raw: string) => {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }, []);

  // 共享能力：Ctrl+滚轮网格密度缩放
  const { gridStyle, densityToast } = useGridDensity({
    scope: "work-detail",
    containerRef: chapterScrollRef,
    defaultWidth: 160,
    disabled: chapterView !== "grid",
  });

  // 共享能力：Windows 桌面式空白区框选多选
  const marquee = useMarqueeSelection<number>({
    containerRef: chapterScrollRef,
    orderedIds: visibleGestureIds,
    parseId: parseNumericId,
  });

  // 切换钻入层级时退出框选并释放乐观排序锁
  useEffect(() => {
    marquee.clearSelection();
    setOptimisticOrder(null);
  }, [activeFolderRelPath]); // eslint-disable-line react-hooks/exhaustive-deps

  const buildReadSnapshot = (items: ChapterItem[]): ChapterSnapshotEntry[] =>
    items.map((c) => ({
      chapter_id: c.id,
      restore_read_state: true,
      is_read: c.is_read,
      read_page: c.read_page,
      marked_read_at: c.marked_read_at,
      last_read_at: c.last_read_at,
    }));

  const buildGoodDoujinSnapshot = (
    items: ChapterItem[],
  ): ChapterSnapshotEntry[] =>
    items.map((c) => ({
      chapter_id: c.id,
      is_good_doujin: c.is_good_doujin,
    }));

  const executeFolderBatchWithUndo = useCallback(
    (
      folder: ChapterFolderItem,
      eps: ChapterItem[],
      action: "read" | "good_doujin",
      targetValue: boolean,
    ) => {
      const snaps =
        action === "read"
          ? buildReadSnapshot(eps)
          : buildGoodDoujinSnapshot(eps);
      const payload =
        action === "read"
          ? { action: "set_read_state" as const, is_read: targetValue }
          : { action: "set_good_doujin" as const, active: targetValue };
      const label =
        action === "read"
          ? targetValue
            ? `已将「${folder.display_title}」${folder.episode_count} 话标为已读`
            : `已将「${folder.display_title}」${folder.episode_count} 话标为未读`
          : targetValue
            ? `已将「${folder.display_title}」${folder.episode_count} 话加入珍藏`
            : `已将「${folder.display_title}」${folder.episode_count} 话移出珍藏`;
      void batchFolder(folder.id, payload)
        .then((updated) => {
          setDetail(updated);
          onShowUndo(label, async () => {
            await restoreChaptersSnapshot(snaps);
          });
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "操作失败"),
        );
    },
    [onNotify, onShowUndo],
  );

  // 左右滑快捷操作回调（单篇即时生效 + 全局 5 秒精准撤销；合集先弹防误触确认框）
  const handleSwipeToggleRead = useCallback(
    (gid: number) => {
      if (gid < 0) {
        const folder = folderByIdMap.get(-gid);
        if (!folder) return;
        const eps = folderChaptersMap.get(folder.rel_path) ?? [];
        const nextRead = folder.unread_episode_count > 0;
        setPendingFolderSwipe({
          folder,
          chapters: eps,
          action: "read",
          targetValue: nextRead,
        });
        return;
      }
      const ch = chapterMap.get(gid);
      if (!ch) return;
      const snaps = buildReadSnapshot([ch]);
      const nextRead = !ch.is_read;
      const targetPage = nextRead ? Math.max(0, ch.page_count - 1) : 0;
      void updateChapterProgress(gid, targetPage, { isRead: nextRead })
        .then(() => {
          void load();
          onShowUndo(nextRead ? "已标为已读" : "已标为未读", async () => {
            await restoreChaptersSnapshot(snaps);
          });
        })
        .catch(() => {});
    },
    [chapterMap, folderByIdMap, folderChaptersMap, load, onShowUndo],
  );

  const handleSwipeToggleGoodDoujin = useCallback(
    (gid: number) => {
      if (gid < 0) {
        const folder = folderByIdMap.get(-gid);
        if (!folder) return;
        const eps = folderChaptersMap.get(folder.rel_path) ?? [];
        const next = folder.good_doujin_count < folder.episode_count;
        setPendingFolderSwipe({
          folder,
          chapters: eps,
          action: "good_doujin",
          targetValue: next,
        });
        return;
      }
      const ch = chapterMap.get(gid);
      if (!ch) return;
      const snaps = buildGoodDoujinSnapshot([ch]);
      const next = !ch.is_good_doujin;
      void setChapterGoodDoujin(gid, next)
        .then(() => {
          void load();
          onShowUndo(next ? "已加入珍藏" : "已移出珍藏", async () => {
            await restoreChaptersSnapshot(snaps);
          });
        })
        .catch(() => {});
    },
    [chapterMap, folderByIdMap, folderChaptersMap, load, onShowUndo],
  );

  const orderScopeKey = activeFolder
    ? `folder:${activeFolder.id}`
    : `top:${workId}`;

  const handleCommitChapterOrder = useCallback(
    (newOrderedIds: number[], fromMultiStack = false) => {
      if (fromMultiStack) {
        marquee.clearSelection();
      }
      const prevIds = [...visibleGestureIds];
      const prevSortMode = detail?.work.chapter_sort_mode;
      const prevSortDir = detail?.work.chapter_sort_dir;
      const curFolderId = activeFolder?.id ?? null;
      const hadFolders = folders.length > 0 || newOrderedIds.some((id) => id < 0);

      const offerReorderUndo = () => {
        onShowUndo("已调整顺序", async () => {
          if (curFolderId !== null) {
            const restored = await reorderFolderChapters(curFolderId, prevIds);
            setDetail(restored);
            return;
          }
          let restored: WorkDetailResponse;
          if (hadFolders) {
            const entries: ReorderWorkEntry[] = prevIds.map((id) =>
              id < 0
                ? { kind: "folder", id: -id }
                : { kind: "chapter", id },
            );
            restored = await reorderWorkTopEntries(workId, entries);
          } else {
            restored = await reorderWorkChapters(workId, prevIds);
          }
          if (
            prevSortMode &&
            (prevSortMode !== "custom" || prevSortDir !== "asc")
          ) {
            restored = await patchWork(workId, {
              chapter_sort_mode: prevSortMode,
              chapter_sort_dir: prevSortDir,
            });
          }
          setDetail(restored);
        });
      };

      // 同步乐观锁定预览顺序，彻底消除松手清 preview 到 HTTP 返回之间的二次 FLIP 回弹
      setOptimisticOrder({ scopeKey: orderScopeKey, ids: newOrderedIds });
      if (curFolderId !== null) {
        void reorderFolderChapters(curFolderId, newOrderedIds)
          .then((updated) => {
            setDetail(updated);
            setOptimisticOrder(null);
            offerReorderUndo();
          })
          .catch((err) => {
            setOptimisticOrder(null);
            onNotify(err instanceof Error ? err.message : "保存排序失败");
          });
        return;
      }
      if (hadFolders) {
        const entries: ReorderWorkEntry[] = newOrderedIds.map((id) =>
          id < 0
            ? { kind: "folder", id: -id }
            : { kind: "chapter", id },
        );
        void reorderWorkTopEntries(workId, entries)
          .then((updated) => {
            setDetail(updated);
            setOptimisticOrder(null);
            offerReorderUndo();
          })
          .catch((err) => {
            setOptimisticOrder(null);
            onNotify(err instanceof Error ? err.message : "保存排序失败");
          });
        return;
      }
      void reorderWorkChapters(workId, newOrderedIds)
        .then((updated) => {
          setDetail(updated);
          setOptimisticOrder(null);
          offerReorderUndo();
        })
        .catch((err) => {
          setOptimisticOrder(null);
          onNotify(err instanceof Error ? err.message : "保存排序失败");
        });
    },
    [
      activeFolder,
      detail?.work.chapter_sort_dir,
      detail?.work.chapter_sort_mode,
      folders.length,
      marquee,
      onNotify,
      onShowUndo,
      orderScopeKey,
      visibleGestureIds,
      workId,
    ],
  );

  const handleSetWorkCoverFromChapter = useCallback(
    (gid: number) => {
      const targetChapterId =
        gid < 0 ? folderByIdMap.get(-gid)?.first_chapter_id : gid;
      if (!targetChapterId) return;
      void setWorkCoverFromChapter(workId, targetChapterId)
        .then((res) => {
          void load();
          if (res.undo_token) {
            const token = res.undo_token;
            onShowUndo("已更新封面", async () => {
              await restoreWorkCover(workId, token);
              await load();
            });
          } else {
            onNotify("已更新封面");
          }
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "设置主封面失败"),
        );
    },
    [workId, folderByIdMap, load, onNotify, onShowUndo],
  );

  const handleSetFolderCoverFromChapter = useCallback(
    (folderId: number, chapterId: number) => {
      void setFolderCoverFromChapter(folderId, chapterId)
        .then((res) => {
          void load();
          if (res.undo_token) {
            const token = res.undo_token;
            onShowUndo("已更新封面", async () => {
              await restoreFolderCover(folderId, token);
              await load();
            });
          } else {
            onNotify("已更新封面");
          }
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "设置合集封面失败"),
        );
    },
    [load, onNotify, onShowUndo],
  );

  const handleDropOnActiveFolderCover = useCallback(
    (gid: number) => {
      if (!activeFolder || gid <= 0) return;
      handleSetFolderCoverFromChapter(activeFolder.id, gid);
    },
    [activeFolder, handleSetFolderCoverFromChapter],
  );

  const triggerConsumedGhostFromRef = useCallback(
    (
      snap: {
        left: number;
        top: number;
        width: number;
        height: number;
        opacity: number;
        leadId: number;
        stackIds: number[];
        kind: "exit" | "absorb" | "create";
        targetX?: number;
        targetY?: number;
      } | null,
    ) => {
      if (!snap) return;
      const ch = snap.leadId > 0 ? chapterMap.get(snap.leadId) : undefined;
      const fld =
        snap.leadId < 0 ? folderByIdMap.get(-snap.leadId) : undefined;
      if (!ch && !fld) return;
      const centerX = snap.left + snap.width / 2;
      const centerY = snap.top + snap.height / 2;
      const rawDx = snap.targetX !== undefined ? snap.targetX - centerX : 0;
      const rawDy = snap.targetY !== undefined ? snap.targetY - centerY : -24;
      setConsumedGhost({
        id: Date.now(),
        left: snap.left,
        top: snap.top,
        width: snap.width,
        height: snap.height,
        opacity: snap.opacity,
        targetDx: Math.max(-240, Math.min(240, rawDx)),
        targetDy: Math.max(-240, Math.min(240, rawDy)),
        coverUrl: fld
          ? folderCoverUrl(fld.id, fld.cover_version)
          : chapterCoverUrl(ch!.id, ch!.cover_version),
        title: fld ? fld.display_title : ch!.display_title,
        stackCount: snap.stackIds.length,
        isList: chapterView === "list",
        aboveHeader: snap.kind === "exit",
      });
    },
    [chapterMap, folderByIdMap, chapterView],
  );

  const [delayedCollapseIds, setDelayedCollapseIds] = useState<
    ReadonlySet<number>
  >(() => new Set());

  const handleAbsorbChaptersIntoFolder = useCallback(
    (chapterIds: number[], targetFolderId: number) => {
      const folder = folderByIdMap.get(targetFolderId);
      const validIds = chapterIds.filter((id) => id > 0);
      if (!folder || validIds.length === 0) return;
      // 第 1 拍（0->115ms）：原槽先保持安静空白占位，让眼睛专心看卡片飞进合集；
      // 115ms 后再合拢空位，145ms 撞击瞬间触发合集吞咽回弹 + 柔光 + 话数跳动 + +N！
      setDelayedCollapseIds((prev) => {
        const next = new Set(prev);
        for (const id of validIds) next.add(id);
        return next;
      });
      const collapseTimer = window.setTimeout(() => {
        setPendingHiddenIds((prev) => {
          const next = new Set(prev);
          for (const id of validIds) next.add(id);
          return next;
        });
        setDelayedCollapseIds((prev) => {
          const next = new Set(prev);
          for (const id of validIds) next.delete(id);
          return next;
        });
      }, 115);
      window.setTimeout(() => {
        setFolderPulse({
          folderId: targetFolderId,
          kind: "swallow",
          count: validIds.length,
          key: Date.now(),
        });
      }, 145);
      void absorbChaptersIntoFolder(targetFolderId, validIds)
        .then((res) => {
          window.clearTimeout(collapseTimer);
          setDetail(res.detail);
          setPendingHiddenIds((prev) => {
            const next = new Set(prev);
            for (const id of validIds) next.delete(id);
            return next;
          });
          setDelayedCollapseIds((prev) => {
            const next = new Set(prev);
            for (const id of validIds) next.delete(id);
            return next;
          });
          marquee.clearSelection();
          const msg =
            res.moved_count > 1 ? `已移入 ${res.moved_count} 篇` : "已移入合集";
          if (res.undo_token) {
            const token = res.undo_token;
            onShowUndo(msg, async () => {
              const undone = await undoFolderMove(token);
              setDetail(undone.detail);
            });
          } else {
            onNotify(msg);
          }
        })
        .catch((err) => {
          window.clearTimeout(collapseTimer);
          setPendingHiddenIds((prev) => {
            const next = new Set(prev);
            for (const id of validIds) next.delete(id);
            return next;
          });
          setDelayedCollapseIds((prev) => {
            const next = new Set(prev);
            for (const id of validIds) next.delete(id);
            return next;
          });
          onNotify(err instanceof Error ? err.message : "移入合集失败");
        });
    },
    [folderByIdMap, marquee, onNotify, onShowUndo],
  );

  const handleEjectChaptersFromActiveFolder = useCallback(
    (chapterIds: number[]) => {
      if (!activeFolder) return;
      const validIds = chapterIds.filter((id) => id > 0);
      if (validIds.length === 0) return;
      const prevFolderRel = activeFolder.rel_path;
      const startedAt = performance.now();
      const willLikelyEmpty = validIds.length >= activeFolder.episode_count;
      // 第 1 拍先等卡片飞入顶栏按钮（waiting），135ms 撞击触发向左轻推回弹（impact）；原槽 115ms 后柔顺合拢
      setExitCatchPulse({
        count: validIds.length,
        phase: "waiting",
        key: Date.now(),
      });
      setDelayedCollapseIds((prev) => {
        const next = new Set(prev);
        for (const id of validIds) next.add(id);
        return next;
      });
      const collapseTimer = window.setTimeout(() => {
        setPendingHiddenIds((prev) => {
          const next = new Set(prev);
          for (const id of validIds) next.add(id);
          return next;
        });
        setDelayedCollapseIds((prev) => {
          const next = new Set(prev);
          for (const id of validIds) next.delete(id);
          return next;
        });
      }, 115);
      // 若搬空整个合集，在向左轻推发力后（190ms）提前启动合集淡出过场，衔接无硬切
      const preFadeTimer = willLikelyEmpty
        ? window.setTimeout(() => setFolderExitTransition("exiting"), 190)
        : null;
      void ejectChaptersFromFolder(activeFolder.id, validIds)
        .then((res) => {
          const finalize = () => {
            window.clearTimeout(collapseTimer);
            if (preFadeTimer !== null) window.clearTimeout(preFadeTimer);
            setDetail(res.detail);
            setPendingHiddenIds((prev) => {
              const next = new Set(prev);
              for (const id of validIds) next.delete(id);
              return next;
            });
            setDelayedCollapseIds((prev) => {
              const next = new Set(prev);
              for (const id of validIds) next.delete(id);
              return next;
            });
            marquee.clearSelection();
            if (res.folder_emptied) {
              setActiveFolderRelPath(null);
              setFolderExitTransition("entering");
              setLandedChapterPulse({
                ids: new Set(validIds),
                key: Date.now(),
              });
            } else {
              setFolderExitTransition("idle");
            }
            const msg = res.folder_emptied
              ? "已移出并清理空合集"
              : res.moved_count > 1
                ? `已移出 ${res.moved_count} 篇`
                : "已移出合集";
            if (res.undo_token) {
              const token = res.undo_token;
              const wasEmptied = res.folder_emptied;
              onShowUndo(msg, async () => {
                const undone = await undoFolderMove(token);
                setDetail(undone.detail);
                if (wasEmptied) {
                  setActiveFolderRelPath(prevFolderRel);
                }
              });
            } else {
              onNotify(msg);
            }
          };

          if (res.folder_emptied) {
            // 留足 360ms 让卡片飞入顶栏 + 向左轻推 + 合集淡出顺滑播完，绝不在 40ms 时生硬闪切到作品顶层
            const elapsed = performance.now() - startedAt;
            if (preFadeTimer === null && elapsed < 190) {
              window.setTimeout(
                () => setFolderExitTransition("exiting"),
                190 - elapsed,
              );
            } else if (preFadeTimer === null) {
              setFolderExitTransition("exiting");
            }
            const remainMs = Math.max(0, 360 - elapsed);
            if (remainMs > 16) {
              window.setTimeout(finalize, remainMs);
            } else {
              finalize();
            }
          } else {
            finalize();
          }
        })
        .catch((err) => {
          window.clearTimeout(collapseTimer);
          if (preFadeTimer !== null) window.clearTimeout(preFadeTimer);
          setFolderExitTransition("idle");
          setPendingHiddenIds((prev) => {
            const next = new Set(prev);
            for (const id of validIds) next.delete(id);
            return next;
          });
          setDelayedCollapseIds((prev) => {
            const next = new Set(prev);
            for (const id of validIds) next.delete(id);
            return next;
          });
          onNotify(err instanceof Error ? err.message : "移出合集失败");
        });
    },
    [activeFolder, marquee, onNotify, onShowUndo],
  );

  const handlePromptStackCreateFolder = useCallback(
    (
      draggedChapterIds: number[],
      targetChapterId: number,
      frozenOrder: number[],
    ) => {
      const target = chapterMap.get(targetChapterId);
      if (!target) return;
      const validDraggedIds = draggedChapterIds.filter(
        (id) => id > 0 && id !== targetChapterId && chapterMap.has(id),
      );
      const combinedSet = new Set<number>([targetChapterId, ...validDraggedIds]);
      const orderedIdsInView = visibleGestureIds.filter(
        (id) => id > 0 && combinedSet.has(id),
      );
      const finalChapterIds =
        orderedIdsInView.length >= 2
          ? orderedIdsInView
          : Array.from(combinedSet);
      if (finalChapterIds.length < 2) return;
      const titles = finalChapterIds
        .map((id) => chapterMap.get(id)?.display_title)
        .filter((t): t is string => Boolean(t));
      const initial = suggestFolderName(titles, target.display_title);
      setPromptAction({
        kind: "create_folder",
        chapterIds: finalChapterIds,
        draggedIds: validDraggedIds,
        targetChapterId,
        standbyOrder: frozenOrder,
        initial,
        targetCustomOrder: target.custom_order,
      });
    },
    [chapterMap, visibleGestureIds],
  );

  const handlePromptDirectCreateFolder = useCallback(
    (chapterIds: number[]) => {
      const uniqueValidIds = Array.from(
        new Set(chapterIds.filter((id) => id > 0 && chapterMap.has(id))),
      );
      const orderedInView = visibleGestureIds.filter(
        (id) => id > 0 && uniqueValidIds.includes(id),
      );
      const finalChapterIds =
        orderedInView.length >= 2 ? orderedInView : uniqueValidIds;
      // 严格要求 >= 2 篇才允许新建合集，避免手滑建出单篇合集
      if (finalChapterIds.length < 2) return;
      const firstChapter = chapterMap.get(finalChapterIds[0]);
      const titles = finalChapterIds
        .map((id) => chapterMap.get(id)?.display_title)
        .filter((t): t is string => Boolean(t));
      const initial = suggestFolderName(
        titles,
        firstChapter?.display_title ?? "",
      );
      setPromptAction({
        kind: "create_folder",
        chapterIds: finalChapterIds,
        draggedIds: [],
        targetChapterId: null,
        standbyOrder: null,
        initial,
        targetCustomOrder: firstChapter?.custom_order,
      });
    },
    [chapterMap, visibleGestureIds],
  );

  const handleDissolveFolder = useCallback(
    (folder: ChapterFolderItem, eps: ChapterItem[]) => {
      const validIds = eps.map((c) => c.id).filter((id) => id > 0);
      if (validIds.length === 0) return;
      if (activeFolder && activeFolder.id === folder.id) {
        handleEjectChaptersFromActiveFolder(validIds);
        return;
      }
      void ejectChaptersFromFolder(folder.id, validIds)
        .then((res) => {
          setDetail(res.detail);
          marquee.clearSelection();
          setLandedChapterPulse({
            ids: new Set(validIds),
            key: Date.now(),
          });
          const msg = `已解散合集「${folder.display_title}」`;
          if (res.undo_token) {
            const token = res.undo_token;
            onShowUndo(msg, async () => {
              const undone = await undoFolderMove(token);
              setDetail(undone.detail);
            });
          } else {
            onNotify(msg);
          }
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "解散合集失败"),
        );
    },
    [
      activeFolder,
      handleEjectChaptersFromActiveFolder,
      marquee,
      onNotify,
      onShowUndo,
    ],
  );

  const handleMoveChaptersToPickedFolder = useCallback(
    (
      targetFolder: ChapterFolderItem,
      chapterIds: number[],
      fromActiveFolder: boolean,
    ) => {
      const validIds = Array.from(new Set(chapterIds.filter((id) => id > 0)));
      if (validIds.length === 0) return;
      const prevFolderRel = fromActiveFolder ? activeFolder?.rel_path ?? null : null;
      void absorbChaptersIntoFolder(targetFolder.id, validIds)
        .then((res) => {
          setDetail(res.detail);
          marquee.clearSelection();
          if (
            prevFolderRel &&
            !(res.detail.folders ?? []).some((f) => f.rel_path === prevFolderRel)
          ) {
            setActiveFolderRelPath(null);
            setFolderExitTransition("entering");
          }
          setFolderPulse({
            folderId: targetFolder.id,
            kind: "swallow",
            count: res.moved_count,
            key: Date.now(),
          });
          const msg =
            res.moved_count > 1
              ? `已移入「${targetFolder.display_title}」（${res.moved_count} 篇）`
              : `已移入「${targetFolder.display_title}」`;
          if (res.undo_token) {
            const token = res.undo_token;
            const emptiedPrevRel =
              prevFolderRel &&
              !(res.detail.folders ?? []).some((f) => f.rel_path === prevFolderRel)
                ? prevFolderRel
                : null;
            onShowUndo(msg, async () => {
              const undone = await undoFolderMove(token);
              setDetail(undone.detail);
              if (emptiedPrevRel) {
                setActiveFolderRelPath(emptiedPrevRel);
              }
            });
          } else {
            onNotify(msg);
          }
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "移入合集失败"),
        );
    },
    [activeFolder?.rel_path, marquee, onNotify, onShowUndo],
  );

  const folderDragOpsEnabled =
    getLibrarySourceMode() === "local" &&
    Boolean(detail && !detail.work.is_single_chapter);

  const consumedGhostCallbackRef = useRef<() => void>(() => {});

  // 共享能力：篇目/文件夹卡片三态零冲突指针状态机（短按打开 / 左右横滑快捷标记 / 单卡及多选成堆拖拽换位、换封面与三层合集拖进拖出）
  const gestures = useChapterGestures({
    containerRef: chapterScrollRef,
    orderedIds: visibleGestureIds,
    selectedIds: marquee.selectedIds,
    reorderEnabled: visibleGestureIds.length > 1,
    coverDropEnabled: true,
    folderOpsEnabled: folderDragOpsEnabled,
    inFolderView: Boolean(activeFolder),
    onSwipeRight: handleSwipeToggleRead,
    onSwipeLeft: handleSwipeToggleGoodDoujin,
    onCommitOrder: handleCommitChapterOrder,
    onDropOnWorkCover: handleSetWorkCoverFromChapter,
    onDropOnFolderCover: handleDropOnActiveFolderCover,
    onDropOnFolderExit: (cids) => {
      consumedGhostCallbackRef.current();
      handleEjectChaptersFromActiveFolder(cids);
    },
    onDropOnStackCreate: (cids) => {
      handlePromptDirectCreateFolder(cids);
    },
    onAbsorbIntoFolder: (cids, targetFolderId) => {
      consumedGhostCallbackRef.current();
      handleAbsorbChaptersIntoFolder(cids, targetFolderId);
    },
    onStackCreateFolder: (cids, targetId, frozenOrder) => {
      handlePromptStackCreateFolder(cids, targetId, frozenOrder);
    },
  });

  consumedGhostCallbackRef.current = () => {
    const snap = gestures.lastConsumedOverlayRef.current;
    gestures.lastConsumedOverlayRef.current = null;
    triggerConsumedGhostFromRef(snap);
  };

  const detailNavCount = activeFolder
    ? displayedChapters.length
    : topEntries.length;

  const confirmDetailIndexRef = useRef<(idx: number) => void>(() => {});

  const detailKbNav = useKeyboardGridNav({
    containerRef: chapterScrollRef,
    itemCount: detailNavCount,
    shortcuts,
    disabled: suspended || hasDetailModalOpen || marquee.selectionMode,
    layout: chapterView === "list" ? "list" : "grid",
    resetKey: `${workId}-${activeFolderRelPath ?? "top"}-${chapterView}-${readFilter}-${scopeFilter.kind}`,
    ignoreSpaceConfirm: true,
    onConfirm: (idx) => confirmDetailIndexRef.current(idx),
  });

  // 键盘党长按空格抓起 + 方向键移位 + 松手保存（短按空格照常打开）
  const kbReorder = useKeyboardReorder({
    containerRef: chapterScrollRef,
    orderedIds: visibleGestureIds,
    getActiveFocusIndex: detailKbNav.getActiveFocusIndex,
    layout: chapterView === "list" ? "list" : "grid",
    shortcuts,
    disabled:
      suspended ||
      hasDetailModalOpen ||
      marquee.selectionMode ||
      gestures.reorderState !== null,
    onShortPressConfirm: (idx) => confirmDetailIndexRef.current(idx),
    onFocusIndexChange: (idx) => {
      detailKbNav.setFocusedIndex(idx);
      detailKbNav.setKeyboardActive(true);
    },
    onCommitOrder: handleCommitChapterOrder,
  });

  // 拖拽/键盘重排/新建合集待命时的实时预览列表（待命态保持冻结顺序不提前重排）
  const activePreviewIds =
    gestures.reorderState?.previewIds ??
    kbReorder.reorderState?.previewIds ??
    (promptAction?.kind === "create_folder"
      ? promptAction.standbyOrder
      : null) ??
    (optimisticOrder?.scopeKey === orderScopeKey ? optimisticOrder.ids : null);

  // 仅已确认提交的移入/移出/新建异步 I/O 期间从网格合拢移除；
  // 叠放命名弹窗待命期间绝不移除卡片（方向 A：原槽保持安静虚线占位，目标卡原位显示叠牌预览）。
  const effectiveHiddenIds =
    pendingHiddenIds.size > 0 ? pendingHiddenIds : null;

  const pendingCreateTargetChapterId =
    promptAction?.kind === "create_folder"
      ? promptAction.targetChapterId
      : null;

  const pendingCreateDraggedIdSet = useMemo(() => {
    if (promptAction?.kind !== "create_folder") return null;
    return new Set(promptAction.draggedIds);
  }, [promptAction]);

  const pendingCreateStackCovers = useMemo(() => {
    if (promptAction?.kind !== "create_folder") return [];
    return promptAction.draggedIds
      .slice(0, 2)
      .map((id) => {
        const ch = chapterMap.get(id);
        return ch ? chapterCoverUrl(ch.id, ch.cover_version) : null;
      })
      .filter((u): u is string => Boolean(u));
  }, [promptAction, chapterMap]);

  const pendingCreateTotalCount =
    promptAction?.kind === "create_folder" ? promptAction.chapterIds.length : 0;

  const renderedChapters = useMemo(() => {
    const base = (() => {
      if (!activePreviewIds) return displayedChapters;
      const out: ChapterItem[] = [];
      for (const id of activePreviewIds) {
        const ch = chapterMap.get(id);
        if (ch) out.push(ch);
      }
      const expectedLen = gestures.reorderState
        ? activePreviewIds.length
        : displayedChapters.length;
      return out.length === expectedLen ? out : displayedChapters;
    })();
    if (!effectiveHiddenIds || gestures.reorderState) return base;
    return base.filter((ch) => !effectiveHiddenIds.has(ch.id));
  }, [
    activePreviewIds,
    displayedChapters,
    chapterMap,
    gestures.reorderState,
    effectiveHiddenIds,
  ]);

  const renderedTopEntries = useMemo(() => {
    if (activeFolder) return [];
    const base = (() => {
      if (!activePreviewIds) return topEntries;
      const out: TopEntryItem[] = [];
      for (const id of activePreviewIds) {
        const item = topEntryMap.get(id);
        if (item) out.push(item);
      }
      const expectedLen = gestures.reorderState
        ? activePreviewIds.length
        : topEntries.length;
      return out.length === expectedLen ? out : topEntries;
    })();
    if (!effectiveHiddenIds || gestures.reorderState) return base;
    return base.filter((entry) => !effectiveHiddenIds.has(entry.gestureId));
  }, [
    activeFolder,
    activePreviewIds,
    topEntries,
    topEntryMap,
    gestures.reorderState,
    effectiveHiddenIds,
  ]);

  confirmDetailIndexRef.current = (idx: number) => {
    if (!detail) return;
    if (activeFolder) {
      const ch = renderedChapters[idx];
      if (ch) {
        onOpenReader(ch.id, undefined, {
          anchor_work_id: detail.work.id,
        });
      }
    } else {
      const entry = renderedTopEntries[idx];
      if (!entry) return;
      if (entry.kind === "folder") {
        openFolder(entry.folder.rel_path);
      } else {
        const ch = entry.chapter;
        onOpenReader(ch.id, undefined, {
          anchor_work_id: detail.work.id,
        });
      }
    }
  };

  // 键盘三手右键菜单：焦点落在篇目或文件夹卡片上时按 B / = / Num+（或 Menu 键）弹出操作菜单
  useEffect(() => {
    if (
      suspended ||
      hasDetailModalOpen ||
      marquee.selectionMode ||
      kbReorder.isGrabbing
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;
      if (!matchesContextMenuShortcut(e, shortcuts)) return;
      const idx = detailKbNav.getActiveFocusIndex();
      if (idx === null) return;
      const anchor = getCardContextMenuAnchor(chapterScrollRef.current, idx);
      if (activeFolder) {
        const ch = renderedChapters[idx];
        if (ch) {
          e.preventDefault();
          setChapterMenu({ x: anchor.x, y: anchor.y, chapter: ch });
        }
      } else {
        const entry = renderedTopEntries[idx];
        if (!entry) return;
        e.preventDefault();
        if (entry.kind === "folder") {
          setFolderMenu({
            x: anchor.x,
            y: anchor.y,
            folder: entry.folder,
            chapters: folderChaptersMap.get(entry.folder.rel_path) ?? [],
          });
        } else {
          setChapterMenu({ x: anchor.x, y: anchor.y, chapter: entry.chapter });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    suspended,
    hasDetailModalOpen,
    marquee.selectionMode,
    kbReorder.isGrabbing,
    shortcuts,
    detailKbNav,
    activeFolder,
    renderedChapters,
    renderedTopEntries,
  ]);

  const renderedOrderSig = useMemo(
    () =>
      activeFolder
        ? `folder:${activeFolder.id}:${chapterView}:${renderedChapters.map((c) => c.id).join(",")}`
        : `top:${chapterView}:${renderedTopEntries.map((e) => e.gestureId).join(",")}`,
    [activeFolder, chapterView, renderedChapters, renderedTopEntries],
  );

  // FLIP 卡片位移动效：完全基于原生 Web Animations API（el.animate），0 rAF 竞态、0 强制同步回流、
  // 永不因连续快速重渲染 cancelAnimationFrame 导致卡片卡死或瞬间跳变；其他未换槽卡片的动画绝不被打断。
  useLayoutEffect(() => {
    const container = chapterScrollRef.current;
    if (!container) return;
    const runningAnims = flipAnimationsRef.current;
    const nodes = container.querySelectorAll<HTMLElement>(
      "[data-chapter-card-id]",
    );
    const nextRects = new Map<number, { left: number; top: number }>();
    const prevRects = flipRectsRef.current;
    const prevSig = prevOrderSigRef.current;
    const scopeOf = (sig: string) => {
      const idx = sig.lastIndexOf(":");
      return idx >= 0 ? sig.slice(0, idx) : sig;
    };
    const sameScope =
      prevSig !== "" && scopeOf(prevSig) === scopeOf(renderedOrderSig);
    const orderChanged = sameScope && prevSig !== renderedOrderSig;

    // 切换视图（网格/列表）或进出合集时，统一清理旧作用域残留动画
    if (!sameScope && prevSig !== "") {
      runningAnims.forEach((anim) => anim.cancel());
      runningAnims.clear();
    }

    const draggedId = gestures.reorderState?.draggedId ?? null;
    const droppedOverlay =
      draggedId === null ? gestures.lastDroppedRectRef.current : null;
    if (droppedOverlay) {
      gestures.lastDroppedRectRef.current = null;
    }
    const droppedIdSet = droppedOverlay ? new Set(droppedOverlay.ids) : null;

    const animatedNodes: Array<{
      el: HTMLElement;
      dx: number;
      dy: number;
      startScale: number;
      startOpacity: number;
      elevated: boolean;
      durationMs: number;
    }> = [];

    // 只读阶段：读取纯布局坐标 offsetLeft/offsetTop 与当前合成器矩阵（不修改任何样式，零布局抖动）
    nodes.forEach((node) => {
      const cid = Number(node.dataset.chapterCardId);
      if (!Number.isFinite(cid)) return;
      const layoutPos = { left: node.offsetLeft, top: node.offsetTop };
      nextRects.set(cid, layoutPos);

      if (droppedOverlay && droppedIdSet?.has(cid)) {
        const rect = node.getBoundingClientRect();
        let curTx = 0;
        let curTy = 0;
        const computed = window.getComputedStyle(node).transform;
        if (computed && computed !== "none") {
          try {
            const m = new DOMMatrixReadOnly(computed);
            curTx = m.m41;
            curTy = m.m42;
          } catch {
            // 忽略
          }
        }
        const targetViewportLeft = rect.left - curTx;
        const targetViewportTop = rect.top - curTy;
        const dx = droppedOverlay.left - targetViewportLeft;
        const dy = droppedOverlay.top - targetViewportTop;
        const scaleDiff = Math.abs(droppedOverlay.scale - 1);
        const opacityDiff = Math.abs(droppedOverlay.opacity - 1);
        if (
          Math.abs(dx) > 1 ||
          Math.abs(dy) > 1 ||
          scaleDiff > 0.03 ||
          opacityDiff > 0.03
        ) {
          animatedNodes.push({
            el: node,
            dx,
            dy,
            startScale: droppedOverlay.scale,
            startOpacity: droppedOverlay.opacity,
            elevated: true,
            durationMs: 280,
          });
        }
        return;
      }

      if (orderChanged && cid !== draggedId) {
        const prev = prevRects.get(cid);
        if (!prev) return;
        const layoutDx = prev.left - layoutPos.left;
        const layoutDy = prev.top - layoutPos.top;
        // 槽位未变的卡片（例如第一行还在柔和滑行的卡片）完全不碰它，让它自然播完
        if (Math.abs(layoutDx) <= 0.5 && Math.abs(layoutDy) <= 0.5) return;

        let curTx = 0;
        let curTy = 0;
        const computed = window.getComputedStyle(node).transform;
        if (computed && computed !== "none") {
          try {
            const m = new DOMMatrixReadOnly(computed);
            curTx = m.m41;
            curTy = m.m42;
          } catch {
            // 忽略
          }
        }
        const dx = layoutDx + curTx;
        const dy = layoutDy + curTy;
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          animatedNodes.push({
            el: node,
            dx,
            dy,
            startScale: 1,
            startOpacity: 1,
            elevated: false,
            durationMs: 340,
          });
        }
      }
    });

    flipRectsRef.current = nextRects;
    prevOrderSigRef.current = renderedOrderSig;

    if (animatedNodes.length === 0) return;

    // 同步启动原生 WAAPI 动画：零 rAF 排队延迟、零 cancelAnimationFrame 丢动画竞态
    for (let i = 0; i < animatedNodes.length; i++) {
      const { el, dx, dy, startScale, startOpacity, elevated, durationMs } =
        animatedNodes[i];
      const prevAnim = runningAnims.get(el);
      if (prevAnim) {
        prevAnim.cancel();
        runningAnims.delete(el);
      }
      if (elevated) {
        el.style.zIndex = "30";
      }
      const fromTransform =
        Math.abs(startScale - 1) > 0.02
          ? `translate3d(${dx}px, ${dy}px, 0) scale(${startScale})`
          : `translate3d(${dx}px, ${dy}px, 0)`;
      const keyframes: Keyframe[] =
        Math.abs(startOpacity - 1) > 0.02
          ? [
              { transform: fromTransform, opacity: startOpacity },
              { transform: "translate3d(0, 0, 0) scale(1)", opacity: 1 },
            ]
          : [
              { transform: fromTransform },
              { transform: "translate3d(0, 0, 0)" },
            ];
      const anim = el.animate(keyframes, {
        duration: durationMs,
        easing: elevated
          ? "cubic-bezier(0.22, 1, 0.36, 1)"
          : "cubic-bezier(0.32, 0.04, 0.22, 1)",
      });
      runningAnims.set(el, anim);
      const cleanup = () => {
        if (runningAnims.get(el) === anim) {
          runningAnims.delete(el);
          if (elevated) {
            el.style.zIndex = "";
          }
        }
      };
      anim.onfinish = cleanup;
      anim.oncancel = cleanup;
    }
  }, [
    renderedOrderSig,
    gestures.reorderState?.draggedId,
    pendingCreateTargetChapterId,
  ]);

  const handlePatchChapterPrefs = async (patch: {
    chapter_sort_mode?: ChapterSortMode;
    chapter_sort_dir?: SortDirection;
    chapter_display_mode?: ChapterDisplayMode;
    apply_chapter_prefs_to_all?: boolean;
  }) => {
    if (!detail) return;
    try {
      const updated = await patchWork(detail.work.id, patch);
      setDetail(updated);
      if (patch.apply_chapter_prefs_to_all) {
        onNotify("已将当前篇目排序与显示设为全部作品默认");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更新设置失败");
    }
  };

  const handleSelectSortOption = (mode: ChapterSortMode) => {
    if (!detail) return;
    const curMode = detail.work.chapter_sort_mode;
    const curDir = detail.work.chapter_sort_dir;
    if (mode === "custom") {
      void handlePatchChapterPrefs({
        chapter_sort_mode: "custom",
        chapter_sort_dir: "asc",
      });
      return;
    }
    if (curMode === mode) {
      void handlePatchChapterPrefs({
        chapter_sort_mode: mode,
        chapter_sort_dir: curDir === "asc" ? "desc" : "asc",
      });
    } else {
      void handlePatchChapterPrefs({
        chapter_sort_mode: mode,
        chapter_sort_dir: mode === "import_date" ? "desc" : "asc",
      });
    }
  };

  const handleResetAllPrefs = async () => {
    if (!detail) return;
    setScopeFilter({ kind: "all" });
    setReadFilter("all");
    try {
      const updated = await patchWork(detail.work.id, {
        chapter_sort_mode: "alphabet",
        chapter_sort_dir: "asc",
        chapter_display_mode: "translated_only",
      });
      setDetail(updated);
      onNotify("已恢复默认篇目设置");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "恢复默认失败");
    }
  };

  const handleResetCustomOrder = async () => {
    if (!detail) return;
    try {
      const updated = await resetWorkChapterOrder(detail.work.id);
      setDetail(updated);
      onNotify("已重置手动排序");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "重置排序失败");
    }
  };

  const handleUploadWorkCoverFile = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify("请选择图片文件作为封面");
      return;
    }
    try {
      await uploadWorkCover(workId, file);
      onNotify("已更新作品主封面");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更换封面失败");
    }
  };

  const handleUploadChapterCoverFile = async (
    chapterId: number,
    file: File,
  ) => {
    if (!file.type.startsWith("image/")) {
      onNotify("请选择图片文件作为封面");
      return;
    }
    try {
      await uploadChapterCover(chapterId, file);
      onNotify("已更新篇目封面");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更换封面失败");
    }
  };

  const handleHtmlCoverDrop = (
    e: ReactDragEvent,
    target:
      | { kind: "work"; id: number }
      | { kind: "chapter"; id: number }
      | { kind: "folder"; id: number },
  ) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file || !file.type.startsWith("image/")) return;
    e.preventDefault();
    e.stopPropagation();
    setCoverHoverTarget(null);
    if (target.kind === "work") {
      void handleUploadWorkCoverFile(file);
    } else if (target.kind === "folder") {
      void handleUploadFolderCoverFile(target.id, file);
    } else {
      void handleUploadChapterCoverFile(target.id, file);
    }
  };

  const handleUploadFolderCoverFile = async (folderId: number, file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify("请选择图片文件作为封面");
      return;
    }
    try {
      await uploadFolderCover(folderId, file);
      onNotify("已更新作品文件夹封面");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更换封面失败");
    }
  };

  const openMoveDialog = async (chapterIds: number[], title: string) => {
    setMovingFolder(null);
    setMovingChapterIds(chapterIds);
    setMovingTitle(title);
    setMoveSearch("");
    try {
      const res = await fetchWorks({ limit: 500 });
      const candidates = res.items.filter((w) => w.id !== workId);
      setTargetWorks(candidates);
      setTargetWorkId(candidates[0]?.id ?? 0);
    } catch {
      setTargetWorks([]);
    }
  };

  const openMoveFolderDialog = async (folder: ChapterFolderItem) => {
    setMovingChapterIds(null);
    setMovingFolder(folder);
    setMovingTitle(folder.display_title);
    setMoveSearch("");
    try {
      const res = await fetchWorks({ limit: 500 });
      const candidates = res.items.filter((w) => w.id !== workId);
      setTargetWorks(candidates);
      setTargetWorkId(candidates[0]?.id ?? 0);
    } catch {
      setTargetWorks([]);
    }
  };

  const handleConfirmMove = async () => {
    if (!targetWorkId) return;
    if (movingFolder) {
      try {
        const res = await moveFolderToWork(movingFolder.id, targetWorkId);
        setMovingFolder(null);
        if (activeFolderRelPath === movingFolder.rel_path) {
          setActiveFolderRelPath(null);
        }
        onNotify(`已移动文件夹（含 ${res.moved_count} 话）至目标作品`);
        void load();
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "移动文件夹失败");
      }
      return;
    }
    if (!movingChapterIds || movingChapterIds.length === 0) {
      return;
    }
    try {
      await moveChaptersToWork(movingChapterIds, targetWorkId);
      setMovingChapterIds(null);
      marquee.clearSelection();
      onNotify(`已移动 ${movingChapterIds.length} 篇至目标作品`);
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "移动失败");
    }
  };

  const isChapterDragging = Boolean(gestures.reorderState);
  const dragStackIds = gestures.reorderState?.stackIds ?? [];
  const dragStackCount = dragStackIds.length;
  const isMultiStackDragging = dragStackCount > 1;
  const isSingleChapterDragging = isChapterDragging && !isMultiStackDragging;
  const dragStackHasFolder = dragStackIds.some((id) => id < 0);

  if (loading && !detail) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-on-surface-variant">
        {showLoadingHint ? "加载中…" : null}
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
        <p className="text-sm text-error">{error ?? "未找到作品"}</p>
        <button
          type="button"
          onClick={onBack}
          className="cursor-pointer rounded-full bg-surface-container-high px-4 py-1.5 text-xs text-on-surface"
        >
          返回藏库
        </button>
      </div>
    );
  }

  const {
    work,
    chapters,
    collection_ids,
    work_personal_lists,
    root_path,
  } = detail;
  const fullWorkPath = joinWinPath(root_path, work.rel_path);
  const isFinished = work.read_status === "finished";
  const hasCustomOrder =
    work.chapter_sort_mode === "custom" ||
    chapters.some((c) => c.custom_order > 0) ||
    folders.some((f) => f.custom_order > 0);
  const hasActiveFilter =
    scopeFilter.kind !== "all" ||
    readFilter !== "all" ||
    normalizedSearchQuery.length > 0;
  const hasCustomPrefs =
    work.chapter_sort_mode !== "alphabet" ||
    work.chapter_sort_dir !== "asc" ||
    work.chapter_display_mode !== "translated_only" ||
    scopeFilter.kind !== "all" ||
    readFilter !== "all";

  // 框选展开：区分选中的纯单篇与合集，便于底栏「移动」菜单与多选右键精准按上下文显隐
  const selectedRawIds = Array.from(marquee.selectedIds);
  const selectedFolderIds = selectedRawIds
    .filter((gid) => gid < 0)
    .map((gid) => -gid);
  const selectedSingleFolder =
    !activeFolder &&
    selectedRawIds.length === 1 &&
    selectedRawIds[0] < 0
      ? (folderByIdMap.get(-selectedRawIds[0]) ?? null)
      : null;
  const selectionHasFolder = selectedFolderIds.length > 0;

  // 框选展开：若在作者顶层选中了子文件夹卡片（负 ID），自动展开为其下属全部篇目 ID
  const selectedExpandedChapterIds = (() => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (const gid of marquee.selectedIds) {
      if (gid < 0) {
        const folder = folderByIdMap.get(-gid);
        if (folder) {
          for (const ch of folderChaptersMap.get(folder.rel_path) ?? []) {
            if (!seen.has(ch.id)) {
              seen.add(ch.id);
              out.push(ch.id);
            }
          }
        }
      } else if (!seen.has(gid)) {
        seen.add(gid);
        out.push(gid);
      }
    }
    return out;
  })();
  const selectedChapterList = selectedExpandedChapterIds
    .map((id) => chapterMap.get(id))
    .filter((c): c is ChapterItem => Boolean(c));
  const allSelectedGoodDoujin =
    selectedChapterList.length > 0 &&
    selectedChapterList.every((c) => c.is_good_doujin);
  const hasAnySelectedUnread = selectedChapterList.some((c) => !c.is_read);
  const hasAnySelectedRead = selectedChapterList.some((c) => c.is_read);

  // 智能裁剪此前/此后未读范围（与手机端 ReadStatusGroup 对称，无变化项自动隐藏）
  const { prevUnreadChapters, nextUnreadChapters } = (() => {
    const list = activeFolder
      ? displayedChapters
      : detail.chapters.filter((c) => !c.folder_rel_path);
    const selSet = new Set(selectedExpandedChapterIds);
    let minIdx = Infinity;
    let maxIdx = -1;
    list.forEach((c, i) => {
      if (selSet.has(c.id)) {
        if (i < minIdx) minIdx = i;
        if (i > maxIdx) maxIdx = i;
      }
    });
    const prev =
      maxIdx > 0 ? list.slice(0, maxIdx).filter((c) => !c.is_read) : [];
    const next =
      minIdx < Infinity && minIdx < list.length - 1
        ? list.slice(minIdx + 1).filter((c) => !c.is_read)
        : [];
    return { prevUnreadChapters: prev, nextUnreadChapters: next };
  })();

  const canCreateFolderFromSelection =
    folderDragOpsEnabled &&
    !activeFolder &&
    !selectionHasFolder &&
    selectedExpandedChapterIds.length >= 2;
  const availableAbsorbFolders = folders.filter(
    (f) => !selectedFolderIds.includes(f.id) && f.id !== activeFolder?.id,
  );

  const renderFolderTitle = (
    folder: ChapterFolderItem,
    index: number,
    layout: "grid" | "list",
  ) => {
    const mode = work.chapter_display_mode;
    const isAllRead =
      folder.episode_count > 0 &&
      folder.read_episode_count >= folder.episode_count;
    const primaryClass = isAllRead
      ? "text-on-surface-variant"
      : "text-on-surface";

    if (mode === "chapter_number") {
      return (
        <div
          title={folder.display_title}
          className={
            layout === "grid"
              ? `mt-1.5 min-h-[42px] px-0.5 text-[11px] leading-[14px] ${primaryClass}`
              : `truncate text-sm font-medium ${primaryClass}`
          }
        >
          <span className="font-mono font-semibold">第 {index + 1} 部</span>
          {layout === "grid" && (
            <span className="mt-0.5 block line-clamp-2 text-[10px] font-normal text-on-surface-variant/75">
              {folder.display_title}
            </span>
          )}
        </div>
      );
    }

    if (mode === "original_only") {
      return layout === "grid" ? (
        <h3
          title={folder.original_title}
          className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${primaryClass}`}
        >
          {folder.original_title}
        </h3>
      ) : (
        <span className={`truncate text-sm font-medium ${primaryClass}`}>
          {folder.original_title}
        </span>
      );
    }

    if (mode === "translated_and_original") {
      const hasDistinctOrig =
        Boolean(folder.translated_title) &&
        folder.display_title !== folder.original_title;
      return layout === "grid" ? (
        <div className="mt-1.5 min-h-[42px] px-0.5" title={folder.display_title}>
          <h3
            className={`${hasDistinctOrig ? "line-clamp-2" : "line-clamp-3"} text-[11px] leading-[14px] font-medium ${primaryClass}`}
          >
            {folder.display_title}
          </h3>
          {hasDistinctOrig && (
            <div
              title={folder.original_title}
              className="mt-0.5 truncate text-[10px] leading-[13px] text-on-surface-variant/75"
            >
              {folder.original_title}
            </div>
          )}
        </div>
      ) : (
        <div className="min-w-0">
          <div className={`truncate text-sm font-medium ${primaryClass}`}>
            {folder.display_title}
          </div>
          {hasDistinctOrig && (
            <div className="truncate text-[11px] text-on-surface-variant/75">
              {folder.original_title}
            </div>
          )}
        </div>
      );
    }

    return layout === "grid" ? (
      <h3
        title={folder.display_title}
        className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${primaryClass}`}
      >
        {folder.display_title}
      </h3>
    ) : (
      <span className={`truncate text-sm font-medium ${primaryClass}`}>
        {folder.display_title}
      </span>
    );
  };

  const renderChapterTitle = (
    ch: ChapterItem,
    index: number,
    layout: "grid" | "list",
  ) => {
    const mode = work.chapter_display_mode;
    const isRead = ch.is_read;
    const primaryClass = isRead ? "text-on-surface-variant" : "text-on-surface";

    if (mode === "chapter_number") {
      return (
        <div
          title={ch.display_title}
          className={
            layout === "grid"
              ? `mt-1.5 min-h-[42px] px-0.5 text-[11px] leading-[14px] ${primaryClass}`
              : `truncate text-sm font-medium ${primaryClass}`
          }
        >
          <span className="font-mono font-semibold">第 {index + 1} 篇</span>
          {layout === "grid" && (
            <span className="mt-0.5 block line-clamp-2 text-[10px] font-normal text-on-surface-variant/75">
              {ch.display_title}
            </span>
          )}
        </div>
      );
    }

    if (mode === "original_only") {
      return layout === "grid" ? (
        <h3
          title={ch.original_title}
          className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${primaryClass}`}
        >
          {ch.original_title}
        </h3>
      ) : (
        <span className={`truncate text-sm font-medium ${primaryClass}`}>
          {ch.original_title}
        </span>
      );
    }

    if (mode === "translated_and_original") {
      const hasDistinctOrig =
        Boolean(ch.translated_title) && ch.display_title !== ch.original_title;
      return layout === "grid" ? (
        <div className="mt-1.5 min-h-[42px] px-0.5" title={ch.display_title}>
          <h3
            className={`${hasDistinctOrig ? "line-clamp-2" : "line-clamp-3"} text-[11px] leading-[14px] font-medium ${primaryClass}`}
          >
            {ch.display_title}
          </h3>
          {hasDistinctOrig && (
            <div
              title={ch.original_title}
              className="mt-0.5 truncate text-[10px] leading-[13px] text-on-surface-variant/75"
            >
              {ch.original_title}
            </div>
          )}
        </div>
      ) : (
        <div className="min-w-0">
          <div className={`truncate text-sm font-medium ${primaryClass}`}>
            {ch.display_title}
          </div>
          {hasDistinctOrig && (
            <div className="truncate text-[11px] text-on-surface-variant/75">
              {ch.original_title}
            </div>
          )}
        </div>
      );
    }

    // 默认 translated_only
    return layout === "grid" ? (
      <h3
        title={ch.display_title}
        className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${primaryClass}`}
      >
        {ch.display_title}
      </h3>
    ) : (
      <span className={`truncate text-sm font-medium ${primaryClass}`}>
        {ch.display_title}
      </span>
    );
  };

  // 右上角 ⋮ 仅保留 4 项全局低频操作；封面更换/还原直接留在左侧主封面交互上
  const moreMenuEntries: ContextMenuEntry[] = [
    {
      type: "item",
      id: "read_all",
      label: isFinished ? "全部标为未读" : "全部标为已读",
      icon: isFinished ? Circle : CheckCircle2,
      onSelect: () => {
        const snaps = buildReadSnapshot(detail.chapters);
        const nextRead = !isFinished;
        void setWorkReadState(work.id, nextRead)
          .then((updated) => {
            setDetail(updated);
            onShowUndo(
              nextRead ? "已将全部篇目标为已读" : "已将全部篇目标为未读",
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
      id: "rename_disk",
      label: "磁盘重命名",
      icon: Edit3,
      onSelect: () =>
        setPromptAction({ kind: "rename_work", initial: work.original_title }),
    },
    {
      type: "item",
      id: "reveal",
      label: "在资源管理器中显示",
      icon: FolderOpen,
      onSelect: () =>
        void revealInExplorer(fullWorkPath).catch((err) =>
          onNotify(err instanceof Error ? err.message : "无法打开文件夹"),
        ),
    },
    { type: "divider", id: "d1" },
    {
      type: "item",
      id: "trash_work",
      label: "移入回收站…",
      icon: Trash2,
      danger: true,
      onSelect: () =>
        setConfirmTrash({
          kind: "work",
          title: work.display_title,
          path: fullWorkPath,
        }),
    },
  ];

  // 精简篇目右键菜单：仅保留核心高频操作（点击即阅读、拖图/阅读器内右键可改封面）
  const buildChapterMenuEntries = (ch: ChapterItem): ContextMenuEntry[] => {
    const chFullPath = joinWinPath(root_path, ch.rel_path);
    return [
      {
        type: "item",
        id: "good_doujin",
        label: ch.is_good_doujin ? "移出珍藏" : "标为珍藏",
        icon: Heart,
        iconClassName: ch.is_good_doujin ? "text-good-doujin" : undefined,
        onSelect: () => {
          const snaps = buildGoodDoujinSnapshot([ch]);
          const next = !ch.is_good_doujin;
          void setChapterGoodDoujin(ch.id, next)
            .then(() => {
              void load();
              onShowUndo(next ? "已加入珍藏" : "已移出珍藏", async () => {
                await restoreChaptersSnapshot(snaps);
              });
            })
            .catch(() => {});
        },
      },
      {
        type: "item",
        id: "personal_list",
        label: "个人清单…",
        icon: ListPlus,
        onSelect: () =>
          setListPickerTarget({
            kind: "chapter",
            chapterId: ch.id,
            title: ch.display_title,
          }),
      },
      {
        type: "item",
        id: "read_toggle",
        label: ch.is_read ? "标为未读" : "标为已读",
        icon: ch.is_read ? Circle : CheckCircle2,
        onSelect: () => {
          const snaps = buildReadSnapshot([ch]);
          const nextRead = !ch.is_read;
          const targetPage = nextRead ? Math.max(0, ch.page_count - 1) : 0;
          void updateChapterProgress(ch.id, targetPage, { isRead: nextRead })
            .then(() => {
              void load();
              onShowUndo(nextRead ? "已标为已读" : "已标为未读", async () => {
                await restoreChaptersSnapshot(snaps);
              });
            })
            .catch(() => {});
        },
      },
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "translate",
        label: "编辑篇目译名",
        icon: Edit3,
        onSelect: () =>
          setPromptAction({ kind: "translate_chapter", chapter: ch }),
      },
      ...(activeFolder && folderDragOpsEnabled
        ? [
            {
              type: "item" as const,
              id: "eject_chapter",
              label: "移出合集",
              icon: ArrowLeft,
              onSelect: () => handleEjectChaptersFromActiveFolder([ch.id]),
            },
          ]
        : []),
      {
        type: "item",
        id: "move",
        label: "移动到其他作品…",
        icon: FolderInput,
        onSelect: () => void openMoveDialog([ch.id], ch.display_title),
      },
      {
        type: "item",
        id: "reveal",
        label: "在资源管理器中显示",
        icon: FolderOpen,
        onSelect: () =>
          void revealInExplorer(chFullPath).catch((err) =>
            onNotify(err instanceof Error ? err.message : "无法打开文件夹"),
          ),
      },
      { type: "divider", id: "d2" },
      {
        type: "item",
        id: "trash",
        label: "移入回收站…",
        icon: Trash2,
        danger: true,
        onSelect: () =>
          setConfirmTrash({ kind: "chapter", chapter: ch, path: chFullPath }),
      },
    ];
  };

  // 与单篇 1:1 对称的精简合集右键菜单（7 项；主封面靠拖拽，合集封面靠拖图或分话设置）
  const buildFolderMenuEntries = (
    folder: ChapterFolderItem,
    eps: ChapterItem[],
  ): ContextMenuEntry[] => {
    const folderFullPath = joinWinPath(root_path, folder.rel_path);
    const allRead =
      folder.episode_count > 0 &&
      folder.read_episode_count >= folder.episode_count;
    const allGood =
      folder.episode_count > 0 &&
      folder.good_doujin_count >= folder.episode_count;
    const epIds = eps.map((c) => c.id);

    return [
      {
        type: "item",
        id: "folder_good_doujin",
        label: allGood ? "整组移出珍藏" : "整组标为珍藏",
        icon: Heart,
        iconClassName: allGood ? "text-good-doujin" : undefined,
        onSelect: () =>
          executeFolderBatchWithUndo(folder, eps, "good_doujin", !allGood),
      },
      {
        type: "item",
        id: "folder_personal_lists",
        label: "整组个人清单…",
        icon: ListPlus,
        disabled: epIds.length === 0,
        onSelect: () =>
          setListPickerTarget({
            kind: "batch_chapters",
            chapterIds: epIds,
            title: `${folder.display_title}（${epIds.length} 话）`,
          }),
      },
      {
        type: "item",
        id: "folder_read_all",
        label: allRead ? "整组标为未读" : "整组标为已读",
        icon: allRead ? Circle : CheckCircle2,
        onSelect: () =>
          executeFolderBatchWithUndo(folder, eps, "read", !allRead),
      },
      { type: "divider", id: "fd1" },
      {
        type: "item",
        id: "translate_folder",
        label: "编辑译名",
        icon: Edit3,
        onSelect: () =>
          setPromptAction({ kind: "translate_folder", folder }),
      },
      ...(folderDragOpsEnabled
        ? [
            {
              type: "item" as const,
              id: "dissolve_folder",
              label: "解散合集",
              icon: FolderMinus,
              disabled: epIds.length === 0,
              onSelect: () => handleDissolveFolder(folder, eps),
            },
          ]
        : []),
      {
        type: "item",
        id: "move_folder",
        label: "移动到其他作者…",
        icon: FolderInput,
        onSelect: () => void openMoveFolderDialog(folder),
      },
      {
        type: "item",
        id: "reveal_folder",
        label: "在资源管理器中显示",
        icon: FolderOpen,
        onSelect: () =>
          void revealInExplorer(folderFullPath).catch((err) =>
            onNotify(err instanceof Error ? err.message : "无法打开文件夹"),
          ),
      },
      { type: "divider", id: "fd2" },
      {
        type: "item",
        id: "trash_folder",
        label: "移入回收站…",
        icon: Trash2,
        danger: true,
        onSelect: () =>
          setConfirmTrash({ kind: "folder", folder, path: folderFullPath }),
      },
    ];
  };

  // 多选态右键任意已选卡片弹出的上下文批量菜单（鼠标无需跑到底部悬浮条）
  const buildBatchMenuEntries = (): ContextMenuEntry[] => {
    const ids = selectedExpandedChapterIds;
    const entries: ContextMenuEntry[] = [];

    if (canCreateFolderFromSelection) {
      entries.push({
        type: "item",
        id: "batch_create_folder",
        label: "新建合集…",
        icon: FolderPlus,
        onSelect: () => handlePromptDirectCreateFolder(ids),
      });
    }
    if (selectedSingleFolder && folderDragOpsEnabled) {
      const eps = folderChaptersMap.get(selectedSingleFolder.rel_path) ?? [];
      entries.push({
        type: "item",
        id: "batch_dissolve_folder",
        label: "解散合集",
        icon: FolderMinus,
        disabled: eps.length === 0,
        onSelect: () => handleDissolveFolder(selectedSingleFolder, eps),
      });
      if (availableAbsorbFolders.length > 0) {
        entries.push({
          type: "item",
          id: "batch_merge_folder",
          label: "合并到其他合集…",
          icon: FolderInput,
          onSelect: () =>
            setFolderPickerAction({
              title: `将「${selectedSingleFolder.display_title}」合并到…`,
              chapterIds: ids,
              excludeFolderIds: [selectedSingleFolder.id],
              fromActiveFolder: false,
            }),
        });
      }
    } else if (activeFolder && folderDragOpsEnabled) {
      entries.push({
        type: "item",
        id: "batch_eject_folder",
        label: "移出至作者目录",
        icon: ArrowLeft,
        onSelect: () => handleEjectChaptersFromActiveFolder(ids),
      });
      if (availableAbsorbFolders.length > 0) {
        entries.push({
          type: "item",
          id: "batch_move_other_folder",
          label: "移到其他合集…",
          icon: FolderInput,
          onSelect: () =>
            setFolderPickerAction({
              title: `将已选 ${ids.length} 篇移到其他合集`,
              chapterIds: ids,
              excludeFolderIds: [activeFolder.id],
              fromActiveFolder: true,
            }),
        });
      }
    } else if (folderDragOpsEnabled && availableAbsorbFolders.length > 0) {
      entries.push({
        type: "item",
        id: "batch_absorb_folder",
        label: "移入合集…",
        icon: FolderInput,
        onSelect: () =>
          setFolderPickerAction({
            title: `将已选 ${ids.length} 篇移入合集`,
            chapterIds: ids,
            excludeFolderIds: selectedFolderIds,
            fromActiveFolder: false,
          }),
      });
    }

    if (entries.length > 0) {
      entries.push({ type: "divider", id: "bd1" });
    }

    entries.push(
      {
        type: "item",
        id: "batch_good_doujin",
        label: allSelectedGoodDoujin ? "移出珍藏" : "标为珍藏",
        icon: Heart,
        iconClassName: allSelectedGoodDoujin ? "text-good-doujin" : undefined,
        onSelect: () => {
          const snaps = buildGoodDoujinSnapshot(selectedChapterList);
          const removing = allSelectedGoodDoujin;
          void batchChapters({
            chapter_ids: ids,
            action: "set_good_doujin",
            active: !removing,
          })
            .then(() => {
              marquee.clearSelection();
              void load();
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
        type: "item",
        id: "batch_personal_list",
        label: "个人清单…",
        icon: ListPlus,
        onSelect: () =>
          setListPickerTarget({
            kind: "batch_chapters",
            chapterIds: ids,
            title: `已选 ${ids.length} 篇`,
          }),
      },
    );

    if (hasAnySelectedUnread) {
      entries.push({
        type: "item",
        id: "batch_mark_read",
        label: "标为已读",
        icon: CheckCircle2,
        onSelect: () => {
          const snaps = buildReadSnapshot(selectedChapterList);
          void batchChapters({
            chapter_ids: ids,
            action: "set_read_state",
            is_read: true,
          })
            .then(() => {
              marquee.clearSelection();
              void load();
              onShowUndo(`已将 ${ids.length} 篇标为已读`, async () => {
                await restoreChaptersSnapshot(snaps);
              });
            })
            .catch(() => {});
        },
      });
    }
    if (hasAnySelectedRead) {
      entries.push({
        type: "item",
        id: "batch_mark_unread",
        label: "标为未读",
        icon: Circle,
        onSelect: () => {
          const snaps = buildReadSnapshot(selectedChapterList);
          void batchChapters({
            chapter_ids: ids,
            action: "set_read_state",
            is_read: false,
          })
            .then(() => {
              marquee.clearSelection();
              void load();
              onShowUndo(`已将 ${ids.length} 篇标为未读`, async () => {
                await restoreChaptersSnapshot(snaps);
              });
            })
            .catch(() => {});
        },
      });
    }

    entries.push(
      { type: "divider", id: "bd2" },
      {
        type: "item",
        id: "batch_move_work",
        label: selectedSingleFolder ? "移动到其他作者…" : "移动到其他作品…",
        icon: FolderInput,
        onSelect: () => {
          if (selectedSingleFolder) {
            void openMoveFolderDialog(selectedSingleFolder);
          } else {
            void openMoveDialog(ids, `已选 ${ids.length} 篇`);
          }
        },
      },
      { type: "divider", id: "bd3" },
      {
        type: "item",
        id: "batch_trash",
        label: "移入回收站…",
        icon: Trash2,
        danger: true,
        onSelect: () =>
          setConfirmTrash({
            kind: "batch_chapters",
            chapterIds: ids,
          }),
      },
    );
    return entries;
  };

  const draggedChapter =
    gestures.reorderState && gestures.reorderState.draggedId > 0
      ? chapterMap.get(gestures.reorderState.draggedId) ?? null
      : null;
  const draggedFolder =
    gestures.reorderState && gestures.reorderState.draggedId < 0
      ? folderByIdMap.get(-gestures.reorderState.draggedId) ?? null
      : null;

  const renderChapterGridCard = (ch: ChapterItem, idx: number) => {
    const prog = computeChapterProgressUi(
      ch.read_page,
      ch.page_count,
      ch.is_read,
      Boolean(ch.last_read_at),
    );
    const visibleListBadges = ch.personal_lists.slice(0, 2);
    const showFallbackFlag =
      visibleListBadges.length === 0 && ch.is_flagged;
    const hasTopLeftBadges =
      !marquee.selectionMode &&
      (ch.is_read ||
        ch.is_good_doujin ||
        visibleListBadges.length > 0 ||
        showFallbackFlag);

    const isSelected = marquee.selectedIds.has(ch.id);
    const swipe =
      gestures.swipeState?.id === ch.id ? gestures.swipeState : null;
    const isDragged = gestures.reorderState?.draggedId === ch.id;
    const isDelayedCollapseHole = delayedCollapseIds.has(ch.id);
    const isCreateStandbySlot = Boolean(pendingCreateDraggedIdSet?.has(ch.id));
    const isCreateStandbyTarget = pendingCreateTargetChapterId === ch.id;
    const isLandedPulse = Boolean(landedChapterPulse?.ids.has(ch.id));
    const isKbGrabbed = kbReorder.reorderState?.grabbedId === ch.id;
    const isChCoverHover =
      coverHoverTarget?.kind === "chapter" && coverHoverTarget.id === ch.id;

    return (
      <article
        key={`ch-${ch.id}`}
        draggable={false}
        data-selectable-card="true"
        data-selectable-id={ch.id}
        data-chapter-card-id={ch.id}
        data-kb-nav-index={idx}
        data-cover-drop-chapter={ch.id}
        onPointerDown={gestures.createCardPointerDown(ch.id)}
        onDragStart={(e) => e.preventDefault()}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            setCoverHoverTarget({ kind: "chapter", id: ch.id });
          }
        }}
        onDragLeave={() => setCoverHoverTarget(null)}
        onDrop={(e) =>
          handleHtmlCoverDrop(e, { kind: "chapter", id: ch.id })
        }
        onClick={(e) => {
          if (gestures.shouldSuppressClick()) return;
          if (marquee.handleItemClick(e, ch.id)) return;
          onOpenReader(ch.id, undefined, {
            anchor_work_id: work.id,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (marquee.selectionMode && marquee.selectedIds.has(ch.id)) {
            setBatchMenu({ x: e.clientX, y: e.clientY });
            return;
          }
          setChapterMenu({
            x: e.clientX,
            y: e.clientY,
            chapter: ch,
          });
        }}
        className={`group relative flex cursor-pointer flex-col rounded transition-[box-shadow,scale] duration-150 select-none ${
          isDragged || isDelayedCollapseHole
            ? "pointer-events-none opacity-0"
            : isCreateStandbySlot
              ? "pointer-events-none"
              : isLandedPulse
                ? "z-20 rounded-lg animate-chapter-landed"
                : isCreateStandbyTarget
                ? "z-20 scale-[1.03] rounded-lg"
                : gestures.reorderState?.creatingFolderWithChapterId === ch.id
                  ? "z-20 scale-[1.04] rounded-lg bg-primary/10 ring-2 ring-primary ring-offset-2 ring-offset-background"
                  : gestures.reorderState?.dwellTargetId === ch.id
                    ? "rounded-lg ring-1 ring-primary/60"
                    : isKbGrabbed
                      ? "z-20 scale-[1.035] rounded-lg ring-2 ring-primary ring-offset-2 ring-offset-background shadow-[0_12px_28px_rgba(0,0,0,0.48)]"
                      : isSelected
                        ? SELECTED_GRID_CARD_CLASS
                        : isChCoverHover
                          ? "ring-2 ring-primary"
                          : ""
        }`}
      >
        <div className="relative aspect-[2/3] w-full">
          {isCreateStandbySlot ? (
            <div className="h-full w-full rounded-lg border-2 border-dashed border-outline-variant/55 bg-surface-container/35" />
          ) : (
            <>
              {/* 方向 A 原地叠牌待命：被拖卡片真实封面斜向叠在目标卡背后，一眼看出正在一起等命名 */}
              {isCreateStandbyTarget && pendingCreateStackCovers[1] && (
                <div className="pointer-events-none absolute inset-0 -translate-x-2 translate-y-1.5 -rotate-[6deg] overflow-hidden rounded-lg border border-surface/75 bg-surface-container-high shadow-md">
                  <CoverImage
                    src={pendingCreateStackCovers[1]}
                    alt=""
                    eager
                    className="h-full w-full opacity-85"
                  />
                </div>
              )}
              {isCreateStandbyTarget && pendingCreateStackCovers[0] && (
                <div className="pointer-events-none absolute inset-0 translate-x-2 translate-y-1 rotate-[5.5deg] overflow-hidden rounded-lg border border-surface/85 bg-surface-container-highest shadow-lg">
                  <CoverImage
                    src={pendingCreateStackCovers[0]}
                    alt=""
                    eager
                    className="h-full w-full opacity-95"
                  />
                </div>
              )}
              <div
                className={`relative h-full w-full overflow-hidden rounded bg-surface-container ${
                  isCreateStandbyTarget
                    ? "shadow-xl outline-2 outline-dashed outline-offset-2 outline-primary"
                    : ""
                }`}
              >
          {swipe && swipe.dx !== 0 && (
            <div
              className={`absolute inset-0 flex items-center px-3 text-xs font-medium ${
                swipe.dx > 0
                  ? swipe.armed === "read"
                    ? "justify-start bg-tertiary text-on-tertiary"
                    : "justify-start bg-tertiary/20 text-tertiary"
                  : swipe.armed === "good_doujin"
                    ? "justify-end bg-good-doujin text-on-primary"
                    : "justify-end bg-good-doujin/20 text-good-doujin"
              }`}
            >
              {swipe.dx > 0 ? (
                <span className="flex flex-col items-center gap-1">
                  {ch.is_read ? (
                    <Circle className="h-5 w-5" />
                  ) : (
                    <CheckCircle2 className="h-5 w-5" />
                  )}
                  <span className="text-[10px]">
                    {ch.is_read ? "标未读" : "标已读"}
                  </span>
                </span>
              ) : (
                <span className="flex flex-col items-center gap-1">
                  <Heart
                    className="h-5 w-5"
                    fill={ch.is_good_doujin ? "none" : "currentColor"}
                  />
                  <span className="text-[10px]">
                    {ch.is_good_doujin ? "移出" : "珍藏"}
                  </span>
                </span>
              )}
            </div>
          )}

          <div
            className="relative h-full w-full"
            style={
              swipe
                ? { transform: `translateX(${swipe.dx}px)` }
                : { transition: "transform 160ms ease-out" }
            }
          >
            <CoverImage
              src={chapterCoverUrl(ch.id, ch.cover_version)}
              alt={ch.display_title}
              eager={idx < 30}
              className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.03] ${
                ch.is_read ? "opacity-55" : ""
              }`}
            />

            {isChCoverHover && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-surface-container-lowest/80 text-[11px] font-medium text-primary backdrop-blur-xs">
                <ImageIcon className="h-4 w-4" />
                <span>替换封面</span>
              </div>
            )}

            {isCreateStandbyTarget ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-primary/94 px-1.5 py-0.5 text-center text-[10px] font-semibold text-on-primary">
                待新建 · {pendingCreateTotalCount} 篇
              </div>
            ) : gestures.reorderState?.creatingFolderWithChapterId === ch.id ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-primary/92 px-1.5 py-0.5 text-center text-[10px] font-semibold text-on-primary">
                新建合集
              </div>
            ) : gestures.reorderState?.dwellTargetId === ch.id &&
              (gestures.reorderState?.dwellProgress ?? 0) > 0.02 ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[3px] bg-black/28">
                <div
                  className="h-full bg-primary transition-[width] duration-75"
                  style={{
                    width: `${Math.round((gestures.reorderState?.dwellProgress ?? 0) * 100)}%`,
                  }}
                />
              </div>
            ) : null}

            {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}

            {isLandedPulse && landedChapterPulse && (
              <div
                key={`landed-sheen-${landedChapterPulse.key}`}
                className="pointer-events-none absolute inset-y-0 -left-1/3 z-10 w-1/2 bg-gradient-to-r from-transparent via-white/42 to-transparent animate-sheen-sweep"
              />
            )}

            {marquee.selectionMode && (
              <div
                className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                  isSelected
                    ? SELECTED_CHECK_BADGE_CLASS
                    : UNSELECTED_CHECK_BADGE_CLASS
                }`}
              >
                {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
              </div>
            )}

            {hasTopLeftBadges && (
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
                {visibleListBadges.map((pl) => {
                  const Icon = getPersonalListIcon(pl.icon_key);
                  const color = getPersonalListColor(pl.color_key);
                  return (
                    <span key={pl.id} title={pl.name} className="flex">
                      <Icon className={`h-3 w-3 ${color.textClass}`} />
                    </span>
                  );
                })}
                {showFallbackFlag && (
                  <Flag className="h-3 w-3 text-flag" fill="currentColor" />
                )}
              </div>
            )}

            {prog && (
              <div className="absolute top-0 right-0 rounded-none rounded-bl bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] text-cover-badge-fg">
                {prog.readPages > 0
                  ? `${prog.readPages}/${prog.totalPages}`
                  : `${prog.totalPages}P`}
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
              </div>
            </>
          )}
        </div>

        <div className={isCreateStandbySlot ? "opacity-0" : ""}>
          {renderChapterTitle(ch, idx, "grid")}
        </div>
      </article>
    );
  };

  const renderFolderGridCard = (
    entry: Extract<TopEntryItem, { kind: "folder" }>,
    idx: number,
  ) => {
    const { folder, chapters: eps, matchedChapters } = entry;
    const gid = entry.gestureId;
    const allRead =
      folder.episode_count > 0 &&
      folder.read_episode_count >= folder.episode_count;
    const allGood =
      folder.episode_count > 0 &&
      folder.good_doujin_count >= folder.episode_count;
    const percent =
      folder.episode_count > 0
        ? Math.round((folder.read_episode_count / folder.episode_count) * 100)
        : 0;
    const visibleListBadges = folder.personal_lists.slice(0, 2);
    const isSelected = marquee.selectedIds.has(gid);
    const swipe = gestures.swipeState?.id === gid ? gestures.swipeState : null;
    const isDragged = gestures.reorderState?.draggedId === gid;
    const isKbGrabbed = kbReorder.reorderState?.grabbedId === gid;
    const isCoverHover =
      coverHoverTarget?.kind === "folder" && coverHoverTarget.id === folder.id;
    const activePulse =
      folderPulse && folderPulse.folderId === folder.id ? folderPulse : null;

    return (
      <article
        key={`fld-${folder.id}`}
        draggable={false}
        data-selectable-card="true"
        data-selectable-id={gid}
        data-chapter-card-id={gid}
        data-kb-nav-index={idx}
        data-cover-drop-folder={folder.id}
        onPointerDown={gestures.createCardPointerDown(gid)}
        onDragStart={(e) => e.preventDefault()}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            setCoverHoverTarget({ kind: "folder", id: folder.id });
          }
        }}
        onDragLeave={() => setCoverHoverTarget(null)}
        onDrop={(e) =>
          handleHtmlCoverDrop(e, { kind: "folder", id: folder.id })
        }
        onClick={(e) => {
          if (gestures.shouldSuppressClick()) return;
          if (marquee.handleItemClick(e, gid)) return;
          openFolder(folder.rel_path);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (marquee.selectionMode && marquee.selectedIds.has(gid)) {
            setBatchMenu({ x: e.clientX, y: e.clientY });
            return;
          }
          setFolderMenu({
            x: e.clientX,
            y: e.clientY,
            folder,
            chapters: eps,
          });
        }}
        className={`group relative flex cursor-pointer flex-col rounded transition-[box-shadow,scale] duration-150 select-none ${
          isDragged
            ? "pointer-events-none opacity-0"
            : activePulse?.kind === "swallow"
              ? "z-20 rounded-lg animate-folder-swallow"
              : activePulse?.kind === "born"
                ? "z-20 rounded-lg animate-folder-born"
                : gestures.reorderState?.absorbingFolderId === folder.id
                  ? "z-20 scale-[1.06] rounded-lg bg-primary/12 ring-2 ring-primary ring-offset-2 ring-offset-background"
                  : gestures.reorderState?.dwellTargetId === gid
                    ? "scale-[1.02] rounded-lg ring-1 ring-primary/65"
                    : isKbGrabbed
                      ? "z-20 scale-[1.035] rounded-lg ring-2 ring-primary ring-offset-2 ring-offset-background shadow-[0_12px_28px_rgba(0,0,0,0.48)]"
                      : isSelected
                        ? SELECTED_GRID_CARD_CLASS
                        : isCoverHover
                          ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
                          : ""
        }`}
      >
        <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
          {swipe && swipe.dx !== 0 && (
            <div
              className={`absolute inset-0 flex items-center px-3 text-xs font-medium ${
                swipe.dx > 0
                  ? swipe.armed === "read"
                    ? "justify-start bg-tertiary text-on-tertiary"
                    : "justify-start bg-tertiary/20 text-tertiary"
                  : swipe.armed === "good_doujin"
                    ? "justify-end bg-good-doujin text-on-primary"
                    : "justify-end bg-good-doujin/20 text-good-doujin"
              }`}
            >
              {swipe.dx > 0 ? (
                <span className="flex flex-col items-center gap-1">
                  {allRead ? (
                    <Circle className="h-5 w-5" />
                  ) : (
                    <CheckCircle2 className="h-5 w-5" />
                  )}
                  <span className="text-[10px]">
                    {allRead ? "整组未读" : "整组已读"}
                  </span>
                </span>
              ) : (
                <span className="flex flex-col items-center gap-1">
                  <Heart
                    className="h-5 w-5"
                    fill={allGood ? "none" : "currentColor"}
                  />
                  <span className="text-[10px]">
                    {allGood ? "整组移出" : "整组珍藏"}
                  </span>
                </span>
              )}
            </div>
          )}

          <div
            className="relative h-full w-full"
            style={
              swipe
                ? { transform: `translateX(${swipe.dx}px)` }
                : { transition: "transform 160ms ease-out" }
            }
          >
            <CoverImage
              src={folderCoverUrl(folder.id, folder.cover_version)}
              alt={folder.display_title}
              eager={idx < 30}
              className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.03] ${
                allRead ? "opacity-55" : ""
              }`}
            />

            {isSelected && <div className={SELECTED_COVER_TINT_CLASS} />}

            {activePulse && (
              <>
                <div
                  key={`sheen-${activePulse.key}`}
                  className="pointer-events-none absolute inset-y-0 -left-1/3 z-10 w-1/2 bg-gradient-to-r from-transparent via-white/45 to-transparent animate-sheen-sweep"
                />
                <div
                  key={activePulse.key}
                  className="pointer-events-none absolute top-1/2 left-1/2 z-20 rounded-full bg-primary px-2.5 py-0.5 text-xs font-bold text-on-primary shadow-lg ring-2 ring-surface-container-high animate-plus-float"
                >
                  +{activePulse.count}
                </div>
              </>
            )}

            {gestures.reorderState?.absorbingFolderId === folder.id ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 bg-primary/92 px-1.5 py-0.5 text-center text-[10px] font-semibold text-on-primary">
                移入合集
              </div>
            ) : gestures.reorderState?.dwellTargetId === gid &&
              (gestures.reorderState?.dwellProgress ?? 0) > 0.02 ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[3px] bg-black/28">
                <div
                  className="h-full bg-primary transition-[width] duration-75"
                  style={{
                    width: `${Math.round((gestures.reorderState?.dwellProgress ?? 0) * 100)}%`,
                  }}
                />
              </div>
            ) : null}

            {marquee.selectionMode ? (
              <div
                className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                  isSelected
                    ? SELECTED_CHECK_BADGE_CLASS
                    : UNSELECTED_CHECK_BADGE_CLASS
                }`}
              >
                {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
              </div>
            ) : (
              <div className="absolute top-1 left-1 flex items-center gap-1 rounded bg-cover-badge-bg px-1.5 py-0.5">
                <Folder className="h-3 w-3 text-primary" />
                {allRead && <CheckCircle2 className="h-3 w-3 text-tertiary" />}
                {folder.good_doujin_count > 0 && (
                  <Heart
                    className="h-3 w-3 text-good-doujin"
                    fill="currentColor"
                  />
                )}
                {visibleListBadges.map((pl) => {
                  const Icon = getPersonalListIcon(pl.icon_key);
                  const color = getPersonalListColor(pl.color_key);
                  return (
                    <span key={pl.id} title={pl.name} className="flex">
                      <Icon className={`h-3 w-3 ${color.textClass}`} />
                    </span>
                  );
                })}
              </div>
            )}

            <div
              key={activePulse ? `cnt-${activePulse.key}` : "cnt-idle"}
              className={`absolute top-0 right-0 rounded-none rounded-bl bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] text-cover-badge-fg ${
                activePulse ? "origin-top-right animate-count-pop" : ""
              }`}
            >
              {hasActiveFilter && matchedChapters.length < folder.episode_count
                ? `命中 ${matchedChapters.length}/${folder.episode_count} 话`
                : folder.read_episode_count > 0
                  ? `${folder.read_episode_count}/${folder.episode_count} 话`
                  : `${folder.episode_count} 话`}
            </div>

            {percent > 0 && (
              <div className="absolute right-0 bottom-0 left-0 h-1 bg-cover-badge-bg">
                <div
                  className={`h-full ${allRead ? "bg-tertiary" : "bg-primary"}`}
                  style={{ width: `${percent}%` }}
                />
              </div>
            )}
          </div>
        </div>

        {renderFolderTitle(folder, idx, "grid")}
      </article>
    );
  };

  const renderChapterListRow = (ch: ChapterItem, idx: number) => {
    const prog = computeChapterProgressUi(
      ch.read_page,
      ch.page_count,
      ch.is_read,
      Boolean(ch.last_read_at),
    );
    const isSelected = marquee.selectedIds.has(ch.id);
    const swipe =
      gestures.swipeState?.id === ch.id ? gestures.swipeState : null;
    const isDragged = gestures.reorderState?.draggedId === ch.id;
    const isDelayedCollapseHole = delayedCollapseIds.has(ch.id);
    const isCreateStandbySlot = Boolean(pendingCreateDraggedIdSet?.has(ch.id));
    const isCreateStandbyTarget = pendingCreateTargetChapterId === ch.id;
    const isLandedPulse = Boolean(landedChapterPulse?.ids.has(ch.id));
    const isKbGrabbed = kbReorder.reorderState?.grabbedId === ch.id;

    return (
      <div
        key={`ch-${ch.id}`}
        draggable={false}
        data-selectable-card="true"
        data-selectable-id={ch.id}
        data-chapter-card-id={ch.id}
        data-kb-nav-index={idx}
        data-cover-drop-chapter={ch.id}
        onPointerDown={gestures.createCardPointerDown(ch.id)}
        onDragStart={(e) => e.preventDefault()}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            setCoverHoverTarget({ kind: "chapter", id: ch.id });
          }
        }}
        onDragLeave={() => setCoverHoverTarget(null)}
        onDrop={(e) =>
          handleHtmlCoverDrop(e, { kind: "chapter", id: ch.id })
        }
        onClick={(e) => {
          if (gestures.shouldSuppressClick()) return;
          if (marquee.handleItemClick(e, ch.id)) return;
          onOpenReader(ch.id, undefined, {
            anchor_work_id: work.id,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (marquee.selectionMode && marquee.selectedIds.has(ch.id)) {
            setBatchMenu({ x: e.clientX, y: e.clientY });
            return;
          }
          setChapterMenu({
            x: e.clientX,
            y: e.clientY,
            chapter: ch,
          });
        }}
        className={`relative shrink-0 overflow-hidden transition-[box-shadow,background-color] duration-150 select-none ${
          isDragged || isDelayedCollapseHole
            ? "pointer-events-none opacity-0"
            : isCreateStandbySlot
              ? "pointer-events-none rounded-lg border-2 border-dashed border-outline-variant/55 bg-surface-container/35"
              : isLandedPulse
                ? "z-20 rounded-lg animate-chapter-landed"
                : isCreateStandbyTarget
                ? "z-20 rounded-lg bg-primary/14 outline-2 outline-dashed -outline-offset-2 outline-primary"
                : gestures.reorderState?.creatingFolderWithChapterId === ch.id
                  ? "z-20 bg-primary/14 ring-2 ring-inset ring-primary"
                  : gestures.reorderState?.dwellTargetId === ch.id
                    ? "bg-primary/6 ring-1 ring-inset ring-primary/50"
                    : isKbGrabbed
                      ? "z-20 bg-primary/15 ring-2 ring-inset ring-primary shadow-md"
                      : ""
        }`}
      >
        {swipe && swipe.dx !== 0 && (
          <div
            className={`absolute inset-0 flex items-center px-5 text-xs font-medium ${
              swipe.dx > 0
                ? swipe.armed === "read"
                  ? "justify-start bg-tertiary text-on-tertiary"
                  : "justify-start bg-tertiary/20 text-tertiary"
                : swipe.armed === "good_doujin"
                  ? "justify-end bg-good-doujin text-on-primary"
                  : "justify-end bg-good-doujin/20 text-good-doujin"
            }`}
          >
            {swipe.dx > 0 ? (
              <span className="flex items-center gap-1.5">
                {ch.is_read ? (
                  <Circle className="h-4 w-4" />
                ) : (
                  <CheckCircle2 className="h-4 w-4" />
                )}
                {ch.is_read ? "标为未读" : "标为已读"}
              </span>
            ) : (
              <span className="flex items-center gap-1.5">
                <Heart
                  className="h-4 w-4"
                  fill={ch.is_good_doujin ? "none" : "currentColor"}
                />
                {ch.is_good_doujin ? "移出珍藏" : "加入珍藏"}
              </span>
            )}
          </div>
        )}

        <div
          style={
            swipe
              ? { transform: `translateX(${swipe.dx}px)` }
              : { transition: "transform 160ms ease-out" }
          }
          className={`group flex cursor-pointer items-center gap-3.5 px-4 py-2.5 transition-colors ${
            isCreateStandbySlot
              ? "opacity-0"
              : isSelected
                ? SELECTED_LIST_ROW_CLASS
                : "bg-surface-container-low hover:bg-surface-container-high"
          }`}
        >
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
            eager={idx < 24}
            className={`h-14 w-10 shrink-0 rounded ${
              ch.is_read ? "opacity-55" : ""
            }`}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <div className="min-w-0 flex-1">
                {renderChapterTitle(ch, idx, "list")}
              </div>
              {ch.is_good_doujin && (
                <Heart
                  className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                  fill="currentColor"
                />
              )}
              {ch.personal_lists.slice(0, 2).map((pl) => {
                const Icon = getPersonalListIcon(pl.icon_key);
                const color = getPersonalListColor(pl.color_key);
                return (
                  <span key={pl.id} title={pl.name}>
                    <Icon className={`h-3.5 w-3.5 ${color.textClass}`} />
                  </span>
                );
              })}
            </div>
            <div className="mt-0.5 flex items-center gap-2.5 text-[11px] text-on-surface-variant">
              <span className="uppercase">{ch.source_type}</span>
              {prog && (
                <span className="font-mono">
                  {prog.readPages}/{prog.totalPages} 页
                </span>
              )}
              {ch.file_size > 0 && <span>{formatFileSize(ch.file_size)}</span>}
            </div>
            {prog && prog.percent > 0 && (
              <div className="mt-1.5 h-1 max-w-xs overflow-hidden rounded-full bg-surface-container-highest">
                <div
                  className={`h-full ${
                    ch.is_read ? "bg-tertiary" : "bg-primary"
                  }`}
                  style={{ width: `${prog.percent}%` }}
                />
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {isCreateStandbyTarget && (
              <span className="mr-1 rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold text-on-primary">
                待新建 · {pendingCreateTotalCount} 篇
              </span>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void setChapterGoodDoujin(ch.id, !ch.is_good_doujin)
                  .then(() => void load())
                  .catch(() => {});
              }}
              title={ch.is_good_doujin ? "移出珍藏" : "标为珍藏"}
              className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full ${
                ch.is_good_doujin
                  ? "text-good-doujin"
                  : "text-on-surface-variant/60 opacity-0 group-hover:opacity-100 hover:bg-surface-container-highest"
              }`}
            >
              <Heart
                className="h-3.5 w-3.5"
                fill={ch.is_good_doujin ? "currentColor" : "none"}
              />
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                const nextRead = !ch.is_read;
                const targetPage = nextRead
                  ? Math.max(0, ch.page_count - 1)
                  : 0;
                void updateChapterProgress(ch.id, targetPage, {
                  isRead: nextRead,
                })
                  .then(() => void load())
                  .catch(() => {});
              }}
              title={ch.is_read ? "标为未读" : "标为已读"}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
            >
              {ch.is_read ? (
                <CheckCircle2 className="h-4 w-4 text-tertiary" />
              ) : (
                <Circle className="h-4 w-4 opacity-60" />
              )}
            </button>
          </div>
        </div>
      </div>
    );
  };

  const renderFolderListRow = (
    entry: Extract<TopEntryItem, { kind: "folder" }>,
    idx: number,
  ) => {
    const { folder, chapters: eps, matchedChapters } = entry;
    const gid = entry.gestureId;
    const allRead =
      folder.episode_count > 0 &&
      folder.read_episode_count >= folder.episode_count;
    const allGood =
      folder.episode_count > 0 &&
      folder.good_doujin_count >= folder.episode_count;
    const percent =
      folder.episode_count > 0
        ? Math.round((folder.read_episode_count / folder.episode_count) * 100)
        : 0;
    const isSelected = marquee.selectedIds.has(gid);
    const swipe = gestures.swipeState?.id === gid ? gestures.swipeState : null;
    const isDragged = gestures.reorderState?.draggedId === gid;
    const isKbGrabbed = kbReorder.reorderState?.grabbedId === gid;
    const activePulse =
      folderPulse && folderPulse.folderId === folder.id ? folderPulse : null;

    return (
      <div
        key={`fld-${folder.id}`}
        draggable={false}
        data-selectable-card="true"
        data-selectable-id={gid}
        data-chapter-card-id={gid}
        data-kb-nav-index={idx}
        data-cover-drop-folder={folder.id}
        onPointerDown={gestures.createCardPointerDown(gid)}
        onDragStart={(e) => e.preventDefault()}
        onDragOver={(e) => {
          if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
            setCoverHoverTarget({ kind: "folder", id: folder.id });
          }
        }}
        onDragLeave={() => setCoverHoverTarget(null)}
        onDrop={(e) =>
          handleHtmlCoverDrop(e, { kind: "folder", id: folder.id })
        }
        onClick={(e) => {
          if (gestures.shouldSuppressClick()) return;
          if (marquee.handleItemClick(e, gid)) return;
          openFolder(folder.rel_path);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (marquee.selectionMode && marquee.selectedIds.has(gid)) {
            setBatchMenu({ x: e.clientX, y: e.clientY });
            return;
          }
          setFolderMenu({
            x: e.clientX,
            y: e.clientY,
            folder,
            chapters: eps,
          });
        }}
        className={`relative shrink-0 overflow-hidden transition-[box-shadow,background-color] duration-150 select-none ${
          isDragged
            ? "pointer-events-none opacity-0"
            : activePulse?.kind === "swallow"
              ? "z-20 rounded-lg animate-folder-swallow"
              : activePulse?.kind === "born"
                ? "z-20 rounded-lg animate-folder-born"
                : gestures.reorderState?.absorbingFolderId === folder.id
                  ? "z-20 bg-primary/14 ring-2 ring-inset ring-primary"
                  : gestures.reorderState?.dwellTargetId === gid
                    ? "bg-primary/6 ring-1 ring-inset ring-primary/50"
                    : isKbGrabbed
                      ? "z-20 bg-primary/15 ring-2 ring-inset ring-primary shadow-md"
                      : ""
        }`}
      >
        {swipe && swipe.dx !== 0 && (
          <div
            className={`absolute inset-0 flex items-center px-5 text-xs font-medium ${
              swipe.dx > 0
                ? swipe.armed === "read"
                  ? "justify-start bg-tertiary text-on-tertiary"
                  : "justify-start bg-tertiary/20 text-tertiary"
                : swipe.armed === "good_doujin"
                  ? "justify-end bg-good-doujin text-on-primary"
                  : "justify-end bg-good-doujin/20 text-good-doujin"
            }`}
          >
            {swipe.dx > 0 ? (
              <span className="flex items-center gap-1.5">
                {allRead ? (
                  <Circle className="h-4 w-4" />
                ) : (
                  <CheckCircle2 className="h-4 w-4" />
                )}
                {allRead ? "整组标为未读" : "整组标为已读"}
              </span>
            ) : (
              <span className="flex items-center gap-1.5">
                <Heart
                  className="h-4 w-4"
                  fill={allGood ? "none" : "currentColor"}
                />
                {allGood ? "整组移出珍藏" : "整组加入珍藏"}
              </span>
            )}
          </div>
        )}

        <div
          style={
            swipe
              ? { transform: `translateX(${swipe.dx}px)` }
              : { transition: "transform 160ms ease-out" }
          }
          className={`group flex cursor-pointer items-center gap-3.5 px-4 py-2.5 transition-colors ${
            isSelected
              ? SELECTED_LIST_ROW_CLASS
              : "bg-surface-container-low hover:bg-surface-container-high"
          }`}
        >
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
            src={folderCoverUrl(folder.id, folder.cover_version)}
            alt={folder.display_title}
            eager={idx < 24}
            className={`h-14 w-10 shrink-0 rounded ${
              allRead ? "opacity-55" : ""
            }`}
          />

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <Folder className="h-3.5 w-3.5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1">
                {renderFolderTitle(folder, idx, "list")}
              </div>
              {folder.good_doujin_count > 0 && (
                <Heart
                  className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                  fill="currentColor"
                />
              )}
              {folder.personal_lists.slice(0, 2).map((pl) => {
                const Icon = getPersonalListIcon(pl.icon_key);
                const color = getPersonalListColor(pl.color_key);
                return (
                  <span key={pl.id} title={pl.name}>
                    <Icon className={`h-3.5 w-3.5 ${color.textClass}`} />
                  </span>
                );
              })}
            </div>
            <div className="mt-0.5 flex items-center gap-2.5 text-[11px] text-on-surface-variant">
              <span className="font-mono">
                {hasActiveFilter && matchedChapters.length < folder.episode_count
                  ? `命中 ${matchedChapters.length} / ${folder.episode_count} 话`
                  : `${folder.read_episode_count} / ${folder.episode_count} 话已读`}
              </span>
            </div>
            {percent > 0 && (
              <div className="mt-1.5 h-1 max-w-xs overflow-hidden rounded-full bg-surface-container-highest">
                <div
                  className={`h-full ${allRead ? "bg-tertiary" : "bg-primary"}`}
                  style={{ width: `${percent}%` }}
                />
              </div>
            )}
          </div>

          {activePulse && (
            <span
              key={activePulse.key}
              className="rounded-full bg-primary px-2 py-0.5 text-[11px] font-bold text-on-primary shadow-sm animate-count-pop"
            >
              +{activePulse.count}
            </span>
          )}
          <ChevronRight className="h-4 w-4 shrink-0 text-on-surface-variant/65" />
        </div>
      </div>
    );
  };

  const isChapterHoveringWorkCover = Boolean(
    gestures.reorderState?.hoveringWorkCover,
  );
  const isChapterHoveringFolderCover = Boolean(
    gestures.reorderState?.hoveringFolderCover,
  );
  const isChapterHoveringFolderExit = Boolean(
    gestures.reorderState?.hoveringFolderExit,
  );
  const isChapterHoveringStackCreate = Boolean(
    gestures.reorderState?.hoveringStackCreate,
  );
  const isChapterHoveringCancel = Boolean(
    gestures.reorderState?.hoveringCancel,
  );
  const isChapterHoveringTopCover = activeFolder
    ? isChapterHoveringFolderCover
    : isChapterHoveringWorkCover;
  const isChapterHoveringExternalDrop =
    isChapterHoveringCancel ||
    isChapterHoveringFolderExit ||
    isChapterHoveringStackCreate ||
    isChapterHoveringTopCover;
  const canShowStackCreateDrop =
    isChapterDragging &&
    isMultiStackDragging &&
    folderDragOpsEnabled &&
    !activeFolder &&
    !dragStackHasFolder;
  const dragActionLabel = isChapterHoveringCancel
    ? "取消"
    : isChapterHoveringFolderExit
      ? "移出合集"
      : isChapterHoveringStackCreate
        ? "新建合集"
        : isChapterHoveringTopCover
          ? "设为封面"
          : gestures.reorderState?.absorbingFolderId != null
            ? "移入合集"
            : gestures.reorderState?.creatingFolderWithChapterId != null
              ? "新建合集"
              : null;
  const isWorkCoverHover =
    (coverHoverTarget?.kind === "work" && coverHoverTarget.id === work.id) ||
    isChapterHoveringWorkCover;
  const isActiveFolderCoverHover =
    Boolean(
      activeFolder &&
        coverHoverTarget?.kind === "folder" &&
        coverHoverTarget.id === activeFolder.id,
    ) || isChapterHoveringFolderCover;
  const readProgressPercent =
    work.chapter_count > 0
      ? Math.round((work.read_chapter_count / work.chapter_count) * 100)
      : 0;
  const showRelPathSubtitle =
    work.rel_path &&
    work.rel_path !== work.display_title &&
    work.rel_path !== work.original_title;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 隐藏文件选择器：主封面与合集封面替换 */}
      <input
        ref={workCoverInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void handleUploadWorkCoverFile(f);
        }}
      />
      <input
        ref={folderCoverInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f && activeFolder) {
            void handleUploadFolderCoverFile(activeFolder.id, f);
          }
        }}
      />

      {/* 极简顶栏（拖拽期间及移出接住脉冲期间原位变形为固定动作栏，层级高于浮空卡片） */}
      <header
        className={`relative flex h-13 shrink-0 items-center justify-between gap-2 border-b border-outline-variant/50 bg-surface-container-lowest/80 px-5 ${
          isChapterDragging || exitCatchPulse ? "z-[60]" : ""
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {activeFolder ? (
            <>
              <button
                type="button"
                onClick={() => setActiveFolderRelPath(null)}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-on-surface-variant transition-all hover:bg-surface-container-high hover:text-on-surface"
              >
                <ArrowLeft className="h-4 w-4" />
                <span className="max-w-[180px] truncate">
                  {work.display_title}
                </span>
              </button>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-on-surface-variant/60" />
              <span
                title={activeFolder.display_title}
                className="min-w-0 truncate text-xs font-semibold text-on-surface"
              >
                {activeFolder.display_title}
              </span>
              <span
                key={headerCountPopKey || "hdr-cnt"}
                className={`shrink-0 rounded-full bg-surface-container-high px-2 py-0.5 font-mono text-[11px] text-on-surface-variant ${
                  headerCountPopKey > 0 ? "animate-count-pop" : ""
                }`}
              >
                {activeFolder.read_episode_count}/{activeFolder.episode_count} 话
              </span>
            </>
          ) : (
            <button
              type="button"
              onClick={onBack}
              className="flex cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
            >
              <ArrowLeft className="h-4 w-4" />
              返回藏库
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {/* 篇目排序 / 显示 / 筛选面板（对齐 Mihon ChapterSettingsDialog） */}
          <div ref={prefsPopoverRef} className="relative">
            <button
              type="button"
              onClick={() => setPrefsOpen((v) => !v)}
              title="篇目显示、排序与筛选"
              className={`relative flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                prefsOpen || hasCustomPrefs
                  ? "bg-secondary-container text-on-secondary-container"
                  : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>{sortBadgeLabel(work.chapter_sort_mode, work.chapter_sort_dir)}</span>
              {hasActiveFilter && (
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </button>

            {prefsOpen && (
              <div className="absolute top-10 right-0 z-40 flex w-[288px] flex-col divide-y divide-outline-variant/30 rounded-2xl border border-outline-variant/50 bg-surface-container-high/98 text-xs shadow-2xl ring-1 ring-outline-variant/20 backdrop-blur-md">
                {/* 排序方式 */}
                <div className="flex flex-col gap-1.5 p-3">
                  <div className="flex items-center justify-between px-1 text-[11px] font-medium text-on-surface-variant">
                    <span>排序方式</span>
                    {hasCustomOrder && (
                      <button
                        type="button"
                        onClick={() => void handleResetCustomOrder()}
                        className="cursor-pointer text-[11px] text-primary hover:underline"
                      >
                        重置手动顺序
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {SORT_MODE_OPTIONS.map((opt) => {
                      const active = work.chapter_sort_mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => handleSelectSortOption(opt.id)}
                          className={`flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 font-medium transition-colors ${
                            active
                              ? "bg-secondary-container text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest/80"
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active && (
                            <span className="flex items-center gap-1 text-[11px] opacity-90">
                              {opt.id === "custom" ? (
                                <Check className="h-3.5 w-3.5" />
                              ) : work.chapter_sort_dir === "desc" ? (
                                <>
                                  降序
                                  <ArrowDown className="h-3.5 w-3.5" />
                                </>
                              ) : (
                                <>
                                  升序
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </>
                              )}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 标题显示 */}
                <div className="flex flex-col gap-2 p-3">
                  <span className="px-1 text-[11px] font-medium text-on-surface-variant">
                    标题显示
                  </span>
                  <div className="grid grid-cols-2 gap-1 rounded-xl bg-surface-container/75 p-1">
                    {DISPLAY_MODE_OPTIONS.map((opt) => {
                      const active = work.chapter_display_mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            void handlePatchChapterPrefs({
                              chapter_display_mode: opt.id,
                            })
                          }
                          className={`flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                            active
                              ? "bg-secondary-container text-on-secondary-container"
                              : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active && <Check className="h-3 w-3 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 筛选：状态 + 清单 */}
                <div className="flex flex-col gap-2.5 p-3">
                  <div className="flex flex-col gap-1.5">
                    <span className="px-1 text-[11px] font-medium text-on-surface-variant">
                      阅读状态
                    </span>
                    <div className="grid grid-cols-3 gap-0.5 rounded-full bg-surface-container/75 p-0.5">
                      {(
                        [
                          { id: "all", label: "全部" },
                          { id: "unread", label: "未读" },
                          { id: "read", label: "已读" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setReadFilter(opt.id)}
                          className={`cursor-pointer rounded-full py-1 text-[11px] font-medium transition-colors ${
                            readFilter === opt.id
                              ? "bg-secondary-container text-on-secondary-container"
                              : "text-on-surface-variant hover:text-on-surface"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="px-1 text-[11px] font-medium text-on-surface-variant">
                      清单范围
                    </span>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        onClick={() => setScopeFilter({ kind: "all" })}
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          scopeFilter.kind === "all"
                            ? "bg-secondary-container text-on-secondary-container"
                            : "bg-surface-container/80 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                        }`}
                      >
                        全部
                      </button>
                      <button
                        type="button"
                        onClick={() => setScopeFilter({ kind: "good_doujin" })}
                        className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          scopeFilter.kind === "good_doujin"
                            ? "bg-secondary-container text-on-secondary-container"
                            : "bg-surface-container/80 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                        }`}
                      >
                        <Heart
                          className="h-3 w-3 text-good-doujin"
                          fill="currentColor"
                        />
                        珍藏
                      </button>
                      {allPersonalLists.map((pl) => {
                        const active =
                          scopeFilter.kind === "personal_list" &&
                          scopeFilter.listId === pl.id;
                        const color = getPersonalListColor(pl.color_key);
                        const Icon = getPersonalListIcon(pl.icon_key);
                        return (
                          <button
                            key={pl.id}
                            type="button"
                            onClick={() =>
                              setScopeFilter(
                                active
                                  ? { kind: "all" }
                                  : { kind: "personal_list", listId: pl.id },
                              )
                            }
                            className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              active
                                ? "bg-secondary-container text-on-secondary-container"
                                : "bg-surface-container/80 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                            }`}
                          >
                            <Icon className={`h-3 w-3 ${color.textClass}`} />
                            <span>{pl.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 底部操作 */}
                <div className="flex items-center justify-between px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => void handleResetAllPrefs()}
                    className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                  >
                    恢复默认
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handlePatchChapterPrefs({
                        apply_chapter_prefs_to_all: true,
                      })
                    }
                    className="cursor-pointer rounded-full bg-surface-container px-3 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-surface-container-highest"
                  >
                    设为全局默认
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 快捷网格 / 列表切换 */}
          <div className="flex items-center rounded-full bg-surface-container p-0.5">
            <button
              type="button"
              onClick={() => updateChapterView("grid")}
              title="封面网格"
              className={`flex h-7 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
                chapterView === "grid"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => updateChapterView("list")}
              title="列表视图"
              className={`flex h-7 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
                chapterView === "list"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              <List className="h-3.5 w-3.5" />
            </button>
          </div>

          {isPhonePeerConfigured() && detail && detail.chapters.length > 0 && (
            <button
              type="button"
              disabled={transferBusy}
              onClick={async () => {
                const isRemote = getLibrarySourceMode() === "remote";
                setTransferBusy(true);
                let okCount = 0;
                try {
                  for (const ch of detail.chapters) {
                    if (isRemote) {
                      await pullChapterFromPhone(ch.id);
                    } else {
                      await pushChapterToPhone(ch.id);
                    }
                    okCount += 1;
                  }
                  onNotify(
                    isRemote
                      ? `已将 ${okCount} 篇保存到电脑本机库`
                      : `已将 ${okCount} 篇推送到手机本地库`,
                  );
                } catch (err) {
                  onNotify(
                    `传输中断（已完成 ${okCount}/${detail.chapters.length}）：${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                } finally {
                  setTransferBusy(false);
                }
              }}
              title={
                getLibrarySourceMode() === "remote"
                  ? "将当前作品的全部篇目拉取保存到电脑本机书库"
                  : "将当前作品的全部篇目推送到已连接的手机本地库"
              }
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
            >
              {getLibrarySourceMode() === "remote" ? (
                <>
                  <Download className="h-3.5 w-3.5" />
                  存到电脑
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  推到手机
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setMoreMenuPos({ x: rect.right - 196, y: rect.bottom + 6 });
            }}
            title="更多作品操作"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            <MoreVertical className="h-4 w-4" />
          </button>
        </div>

        {/* 拖拽期间及移出接住脉冲期间，顶栏原位变形为固定动作栏 */}
        {(isChapterDragging || exitCatchPulse) && (
          <div
            className={`absolute inset-0 z-20 flex items-center justify-center gap-4 px-4 backdrop-blur-md transition-colors duration-150 ${
              isChapterHoveringCancel
                ? "border-b border-error/45 bg-surface-container/96 shadow-sm"
                : "bg-surface-container/96"
            }`}
          >
            {isChapterDragging && !isMultiStackDragging && (
              <div
                {...(activeFolder
                  ? { "data-cover-drop-folder-panel": activeFolder.id }
                  : { "data-cover-drop-work": work.id })}
                className={`flex items-center gap-2 rounded-full border py-1 pr-4 pl-1.5 transition-[scale,opacity,background-color,border-color,color,box-shadow] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  isChapterHoveringTopCover
                    ? "scale-[1.08] border-primary bg-primary text-on-primary shadow-lg ring-4 ring-primary/25"
                    : isChapterHoveringExternalDrop
                      ? "scale-95 border-outline-variant/50 bg-surface-container-highest text-on-surface opacity-45"
                      : "border-outline-variant/60 bg-surface-container-highest text-on-surface"
                }`}
              >
                <div className="aspect-[2/3] w-5 shrink-0 overflow-hidden rounded bg-surface-container-high">
                  <CoverImage
                    src={
                      activeFolder
                        ? folderCoverUrl(
                            activeFolder.id,
                            activeFolder.cover_version,
                          )
                        : workCoverUrl(work.id, work.cover_version)
                    }
                    alt=""
                    eager
                    className="h-full w-full"
                  />
                </div>
                <span
                  className={`text-xs whitespace-nowrap ${
                    isChapterHoveringTopCover ? "font-semibold" : "font-medium"
                  }`}
                >
                  设为封面
                </span>
              </div>
            )}
            {canShowStackCreateDrop && (
              <div
                data-stack-create-folder-drop="true"
                className={`flex items-center gap-1.5 rounded-full border px-4 py-1.5 transition-[scale,opacity,background-color,border-color,color,box-shadow] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  isChapterHoveringStackCreate
                    ? "scale-[1.08] border-primary bg-primary text-on-primary shadow-lg ring-4 ring-primary/25"
                    : isChapterHoveringExternalDrop
                      ? "scale-95 border-outline-variant/50 bg-surface-container-highest text-on-surface opacity-45"
                      : "border-outline-variant/60 bg-surface-container-highest text-on-surface"
                }`}
              >
                <FolderPlus className="h-3.5 w-3.5 shrink-0" />
                <span
                  className={`text-xs whitespace-nowrap ${
                    isChapterHoveringStackCreate
                      ? "font-semibold"
                      : "font-medium"
                  }`}
                >
                  新建合集
                </span>
              </div>
            )}
            {((isChapterDragging &&
              activeFolder &&
              folderDragOpsEnabled &&
              !dragStackHasFolder) ||
              exitCatchPulse) && (
              <div
                key={
                  exitCatchPulse?.phase === "impact"
                    ? `catch-impact-${exitCatchPulse.key}`
                    : "exit-drop"
                }
                data-folder-exit-drop="true"
                className={`flex items-center gap-1.5 rounded-full border px-4 py-1.5 transition-[scale,opacity,background-color,border-color,color,box-shadow] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  exitCatchPulse?.phase === "impact"
                    ? "border-primary bg-primary text-on-primary shadow-lg ring-4 ring-primary/30 animate-dock-send-left"
                    : exitCatchPulse?.phase === "waiting" ||
                        isChapterHoveringFolderExit
                      ? "scale-[1.08] border-primary bg-primary text-on-primary shadow-lg ring-4 ring-primary/25"
                      : isChapterHoveringExternalDrop
                        ? "scale-95 border-outline-variant/50 bg-surface-container-highest text-on-surface opacity-45"
                        : "border-outline-variant/60 bg-surface-container-highest text-on-surface"
                }`}
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
                <span
                  className={`text-xs whitespace-nowrap ${
                    exitCatchPulse || isChapterHoveringFolderExit
                      ? "font-semibold"
                      : "font-medium"
                  }`}
                >
                  {exitCatchPulse?.phase === "impact"
                    ? exitCatchPulse.count > 1
                      ? `已移出 ${exitCatchPulse.count} 篇`
                      : "已移出"
                    : "移出合集"}
                </span>
              </div>
            )}
            {isChapterDragging && (
              <div
                data-drag-cancel-drop="true"
                className={`flex items-center gap-1.5 rounded-full border px-4 py-1.5 transition-[scale,opacity,background-color,border-color,color,box-shadow] duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  isChapterHoveringCancel
                    ? "scale-[1.08] border-error bg-error text-on-error shadow-lg ring-4 ring-error/25"
                    : isChapterHoveringExternalDrop
                      ? "scale-95 border-outline-variant/50 bg-surface-container-highest text-on-surface-variant opacity-45"
                      : "border-outline-variant/60 bg-surface-container-highest text-on-surface-variant"
                }`}
              >
                <X className="h-3.5 w-3.5 shrink-0" />
                <span
                  className={`text-xs whitespace-nowrap ${
                    isChapterHoveringCancel ? "font-semibold" : "font-medium"
                  }`}
                >
                  取消
                </span>
              </div>
            )}
          </div>
        )}
      </header>

      {/* 主体区：宽屏 ≥1024px 左信息栏 + 右独立滚动篇目画廊；窄屏自然纵向堆叠 */}
      <div
        ref={outerScrollRef}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden"
      >
        {/* 左侧信息栏（宽屏零独立滚动条；钻入合集时下方子封面按父子比例缩小并随余高自适应） */}
        <aside className="relative shrink-0 lg:flex lg:w-[272px] lg:flex-col lg:overflow-hidden lg:border-r lg:border-outline-variant/40 xl:w-[288px]">
          {/* 模糊封面氛围底图 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-56 overflow-hidden"
          >
            <img
              src={workCoverUrl(work.id, work.cover_version)}
              alt=""
              draggable={false}
              className="h-full w-full scale-110 object-cover opacity-20 blur-2xl"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-background/45 via-background/82 to-background" />
          </div>

          <div className="relative z-10 flex flex-col gap-4 p-5 lg:min-h-0 lg:flex-1">
            <div className="flex shrink-0 flex-col gap-4 sm:max-lg:flex-row lg:flex-col">
              {/* 主封面（支持悬停更换/还原 + 拖入本地图片或直接拖拽右侧篇目卡片到此平替主封面） */}
              <div
                data-cover-drop-work={work.id}
                data-detail-cover-anchor={work.id}
                onDragOver={(e) => {
                  e.preventDefault();
                  setCoverHoverTarget({ kind: "work", id: work.id });
                }}
                onDragLeave={() => setCoverHoverTarget(null)}
                onDrop={(e) =>
                  handleHtmlCoverDrop(e, { kind: "work", id: work.id })
                }
                className={`group relative aspect-[2/3] w-36 shrink-0 overflow-hidden rounded-xl shadow-lg ring-1 ring-outline-variant/30 transition-[transform,box-shadow] lg:mx-auto lg:w-full lg:max-w-[204px] ${
                  isWorkCoverHover
                    ? "scale-[1.02] ring-2 ring-primary ring-offset-2 ring-offset-background"
                    : isSingleChapterDragging
                      ? "ring-2 ring-primary/55 ring-offset-2 ring-offset-background"
                      : ""
                }`}
              >
                <CoverImage
                  src={workCoverUrl(work.id, work.cover_version)}
                  alt={work.display_title}
                  eager
                  className="h-full w-full"
                />

                {isWorkCoverHover ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-surface-container-lowest/84 px-3 text-center text-xs font-semibold text-primary backdrop-blur-xs">
                    <ImageIcon className="h-5 w-5" />
                    <span>设为封面</span>
                  </div>
                ) : isChapterDragging ? null : (
                  <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-cover-badge-bg/90 px-1.5 py-1.5 opacity-0 backdrop-blur-xs transition-opacity group-hover:opacity-100">
                    <button
                      type="button"
                      onClick={() => workCoverInputRef.current?.click()}
                      className="flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-cover-badge-fg hover:bg-surface-container-high/40"
                    >
                      <ImageIcon className="h-3 w-3" />
                      换封面
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void resetWorkCover(work.id)
                          .then((res) => {
                            void load();
                            if (res.undo_token) {
                              const token = res.undo_token;
                              onShowUndo("已还原默认封面", async () => {
                                await restoreWorkCover(work.id, token);
                                await load();
                              });
                            } else {
                              onNotify("已是默认封面");
                            }
                          })
                          .catch(() => {});
                      }}
                      title="还原默认封面"
                      className="flex cursor-pointer items-center justify-center rounded p-1 text-cover-badge-fg/80 hover:bg-surface-container-high/40 hover:text-cover-badge-fg"
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex min-w-0 flex-1 flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <h1 className="min-w-0 break-words text-base leading-snug font-semibold text-on-surface select-text">
                    {work.display_title}
                  </h1>

                  {work.is_single_chapter &&
                    work.display_title !== work.original_title && (
                      <p className="break-words text-xs text-on-surface-variant select-text">
                        {work.original_title}
                      </p>
                    )}

                  <div className="flex items-center justify-between gap-2 text-xs text-on-surface-variant">
                    <span className="font-mono whitespace-nowrap">
                      {work.read_chapter_count} / {work.chapter_count} 篇已读
                    </span>
                    <div className="flex items-center gap-2">
                      {work.good_doujin_count > 0 && (
                        <span className="flex items-center gap-0.5 font-mono text-good-doujin">
                          <Heart className="h-3 w-3" fill="currentColor" />
                          {work.good_doujin_count}
                        </span>
                      )}
                      {work.flagged_count > 0 && (
                        <span className="flex items-center gap-0.5 font-mono text-flag">
                          <Flag className="h-3 w-3" fill="currentColor" />
                          {work.flagged_count}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 极简作品阅读进度条 */}
                  <div className="h-1 w-full overflow-hidden rounded-full bg-surface-container-highest">
                    <div
                      className={`h-full rounded-full transition-all ${
                        isFinished ? "bg-tertiary" : "bg-primary"
                      }`}
                      style={{ width: `${readProgressPercent}%` }}
                    />
                  </div>

                  {showRelPathSubtitle && (
                    <div
                      title={work.rel_path}
                      className="truncate font-mono text-[11px] text-on-surface-variant/65 select-text"
                    >
                      {work.rel_path}
                    </div>
                  )}
                </div>

                {/* 主按钮与次操作组（钻入合集时自动续读当前合集，无重复按钮） */}
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (activeFolder) {
                        onOpenReader(
                          activeFolder.resume_chapter_id,
                          undefined,
                          { anchor_work_id: work.id },
                        );
                        return;
                      }
                      onOpenReader(work.resume_chapter_id, undefined, {
                        anchor_work_id: work.id,
                      });
                    }}
                    className="flex h-9.5 w-full cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-4 text-xs font-semibold text-on-primary transition-opacity hover:opacity-90"
                  >
                    <Play className="h-3.5 w-3.5 shrink-0" fill="currentColor" />
                    <span>
                      {activeFolder
                        ? activeFolder.last_opened_at
                          ? "继续阅读"
                          : "开始阅读"
                        : work.last_opened_at
                          ? "继续阅读"
                          : "开始阅读"}
                    </span>
                  </button>

                  <div
                    className={`grid gap-1.5 ${
                      chapters.length > 1 ? "grid-cols-3" : "grid-cols-2"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setCategoryPickerOpen(true)}
                      title="设置书架分类"
                      className={`flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2 text-xs font-medium transition-colors ${
                        collection_ids.length > 0
                          ? "bg-secondary-container text-on-secondary-container"
                          : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <Tag className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        {collection_ids.length > 0
                          ? `分类 ${collection_ids.length}`
                          : "分类"}
                      </span>
                    </button>

                    {(() => {
                      const plCount = work_personal_lists.length;
                      const firstPl =
                        plCount === 1 ? work_personal_lists[0] : null;
                      const FirstIcon = firstPl
                        ? getPersonalListIcon(firstPl.icon_key)
                        : plCount > 1
                          ? ListChecks
                          : ListPlus;
                      const firstColor = firstPl
                        ? getPersonalListColor(firstPl.color_key)
                        : null;
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            setListPickerTarget({
                              kind: "work",
                              workId: work.id,
                              title: work.display_title,
                            })
                          }
                          title={
                            firstPl
                              ? `已加入「${firstPl.name}」`
                              : "加入或管理清单"
                          }
                          className={`flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2 text-xs font-medium transition-colors ${
                            plCount > 0
                              ? "bg-secondary-container text-on-secondary-container"
                              : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <FirstIcon
                            className={`h-3.5 w-3.5 shrink-0 ${firstColor ? firstColor.textClass : ""}`}
                          />
                          <span className="truncate">
                            {plCount > 0 ? `清单 ${plCount}` : "清单"}
                          </span>
                        </button>
                      );
                    })()}

                    {chapters.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          onRandomPick({ pool: "in_work", work_id: work.id })
                        }
                        title="在本合集内随机打开一篇"
                        className="flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl bg-surface-container-high px-2 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
                      >
                        <DiceIcon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">随机</span>
                      </button>
                    )}
                  </div>

                  {work_personal_lists.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {work_personal_lists.map((pl) => {
                        const color = getPersonalListColor(pl.color_key);
                        const Icon = getPersonalListIcon(pl.icon_key);
                        return (
                          <button
                            key={pl.id}
                            type="button"
                            onClick={() =>
                              setListPickerTarget({
                                kind: "work",
                                workId: work.id,
                                title: work.display_title,
                              })
                            }
                            className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 ${color.softBgClass} ${color.textClass}`}
                          >
                            <Icon className="h-3 w-3" />
                            <span>{pl.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* 作者顶层多选叠拖 >=2 篇纯单篇时，左侧栏下半截自然浮现大面积「新建合集」收纳落点 */}
            {!activeFolder && canShowStackCreateDrop && (
              <div className="mt-auto hidden pt-2 lg:block">
                <div
                  data-stack-create-folder-drop="true"
                  className={`flex min-h-[112px] flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-4 py-5 text-center transition-all duration-200 ${
                    isChapterHoveringStackCreate
                      ? "scale-[1.02] border-primary bg-primary/14 text-primary shadow-md ring-2 ring-primary/30"
                      : "border-primary/45 bg-surface-container-low/75 text-on-surface-variant"
                  }`}
                >
                  <FolderPlus
                    className={`h-6 w-6 transition-transform duration-200 ${
                      isChapterHoveringStackCreate
                        ? "scale-110 text-primary"
                        : "text-primary/80"
                    }`}
                  />
                  <span
                    className={`text-xs ${
                      isChapterHoveringStackCreate
                        ? "font-semibold text-primary"
                        : "font-medium text-on-surface"
                    }`}
                  >
                    拖入新建合集 · {dragStackCount} 篇
                  </span>
                </div>
              </div>
            )}

            {/* 钻入合集时在左侧栏下方展示紧凑横向子合集信息卡（纯净无角标封面 + 完整合集名 + 进度；整卡支持拖放分话/图片换封面与右键菜单） */}
            {activeFolder && (
              <div
                className={`mt-auto pt-2 ${
                  folderExitTransition === "exiting"
                    ? "animate-folder-exit-fade"
                    : ""
                }`}
              >
                <div
                  data-cover-drop-folder={activeFolder.id}
                  data-cover-drop-folder-panel={activeFolder.id}
                  data-inline-cover-drop-folder={activeFolder.id}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setFolderMenu({
                      x: e.clientX,
                      y: e.clientY,
                      folder: activeFolder,
                      chapters: folderChaptersMap.get(activeFolder.rel_path) ?? [],
                    });
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setCoverHoverTarget({ kind: "folder", id: activeFolder.id });
                  }}
                  onDragLeave={() => setCoverHoverTarget(null)}
                  onDrop={(e) =>
                    handleHtmlCoverDrop(e, {
                      kind: "folder",
                      id: activeFolder.id,
                    })
                  }
                  className={`group relative flex items-stretch gap-3 rounded-2xl border bg-surface-container-low/85 p-2.5 transition-all ${
                    isActiveFolderCoverHover
                      ? "scale-[1.01] border-primary bg-primary/8 ring-2 ring-primary/70"
                      : isSingleChapterDragging
                        ? "border-primary/60 ring-1 ring-primary/45"
                        : "border-outline-variant/35 hover:border-outline-variant/60"
                  }`}
                >
                  {/* 左侧纯净 2:3 子封面（无多余文字角标遮挡） */}
                  <div className="relative aspect-[2/3] w-[76px] shrink-0 overflow-hidden rounded-lg bg-surface-container shadow-sm ring-1 ring-outline-variant/25">
                    <CoverImage
                      src={folderCoverUrl(
                        activeFolder.id,
                        activeFolder.cover_version,
                      )}
                      alt={activeFolder.display_title}
                      eager
                      className="h-full w-full"
                    />

                    {!isActiveFolderCoverHover && !isChapterDragging && (
                      <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-0.5 bg-cover-badge-bg/90 px-1 py-1 opacity-0 backdrop-blur-xs transition-opacity group-hover:opacity-100">
                        <button
                          type="button"
                          onClick={() => folderCoverInputRef.current?.click()}
                          title="更换合集封面"
                          className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-cover-badge-fg hover:bg-surface-container-high/45"
                        >
                          <ImageIcon className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const folderId = activeFolder.id;
                            void resetFolderCover(folderId)
                              .then((res) => {
                                void load();
                                if (res.undo_token) {
                                  const token = res.undo_token;
                                  onShowUndo("已还原合集默认封面", async () => {
                                    await restoreFolderCover(folderId, token);
                                    await load();
                                  });
                                } else {
                                  onNotify("已是合集默认封面");
                                }
                              })
                              .catch(() => {});
                          }}
                          title="还原合集默认封面"
                          className="flex h-5 w-5 cursor-pointer items-center justify-center rounded text-cover-badge-fg/80 hover:bg-surface-container-high/45 hover:text-cover-badge-fg"
                        >
                          <RotateCcw className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 右侧合集完整标题（悬停显露铅笔原地改译名） + 阅读进度 */}
                  <div className="flex min-w-0 flex-1 flex-col justify-between py-0.5">
                    <div className="flex items-start gap-1">
                      <h2
                        title={activeFolder.display_title}
                        className="min-w-0 flex-1 line-clamp-3 break-words text-xs leading-snug font-medium text-on-surface select-text"
                      >
                        {activeFolder.display_title}
                      </h2>
                      <button
                        type="button"
                        onClick={() =>
                          setPromptAction({
                            kind: "translate_folder",
                            folder: activeFolder,
                          })
                        }
                        title="编辑合集译名"
                        className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-on-surface-variant opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-container-highest hover:text-on-surface focus:opacity-100"
                      >
                        <Edit3 className="h-3 w-3" />
                      </button>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between text-[11px] text-on-surface-variant">
                        <span className="font-mono">
                          {activeFolder.read_episode_count} /{" "}
                          {activeFolder.episode_count} 话已读
                        </span>
                        {activeFolder.good_doujin_count > 0 && (
                          <span className="flex items-center gap-0.5 font-mono text-good-doujin">
                            <Heart className="h-2.5 w-2.5" fill="currentColor" />
                            {activeFolder.good_doujin_count}
                          </span>
                        )}
                      </div>
                      <div className="h-1 w-full overflow-hidden rounded-full bg-surface-container-highest">
                        <div
                          className={`h-full rounded-full transition-all ${
                            activeFolder.episode_count > 0 &&
                            activeFolder.read_episode_count >=
                              activeFolder.episode_count
                              ? "bg-tertiary"
                              : "bg-primary"
                          }`}
                          style={{
                            width: `${
                              activeFolder.episode_count > 0
                                ? Math.round(
                                    (activeFolder.read_episode_count /
                                      activeFolder.episode_count) *
                                      100,
                                  )
                                : 0
                            }%`,
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 拖放分话/本地图片时的极简提示遮罩：未悬停时保持画面留白不压字 */}
                  {isActiveFolderCoverHover ? (
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1.5 rounded-2xl bg-surface-container-lowest/84 text-xs font-semibold text-primary backdrop-blur-xs">
                      <ImageIcon className="h-4 w-4" />
                      <span>设为封面</span>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </aside>

        {/* 右侧篇目主画廊区（宽屏独立滚动 + 空白区框选 + Ctrl+滚轮密度 + 零冲突滑动/拖拽 + 原地三层钻入） */}
        <section
          ref={chapterScrollRef}
          onPointerDown={marquee.onContainerPointerDown}
          className={`relative flex min-h-0 flex-1 flex-col gap-3.5 p-5 lg:overflow-y-auto ${
            folderExitTransition === "exiting"
              ? "animate-folder-exit-fade"
              : folderExitTransition === "entering"
                ? "animate-top-return-enter"
                : ""
          }`}
        >
          {/* Ctrl+F 按需滑出的轻薄内联过滤条（平时 0 像素，Esc 立即收起归零） */}
          {searchBarOpen && (
            <div
              data-no-marquee="true"
              className="flex shrink-0 items-center gap-2 rounded-xl border border-outline-variant/55 bg-surface-container-high/95 px-3 py-1.5 text-xs shadow-sm"
            >
              <Search className="h-3.5 w-3.5 shrink-0 text-on-surface-variant" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery("");
                    setSearchBarOpen(false);
                  }
                }}
                placeholder={
                  activeFolder
                    ? `在「${activeFolder.display_title}」中过滤篇目…`
                    : "过滤篇目或合集（Esc 关闭）…"
                }
                className="min-w-0 flex-1 bg-transparent text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
              />
              {normalizedSearchQuery && (
                <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
                  匹配{" "}
                  {activeFolder
                    ? renderedChapters.length
                    : renderedTopEntries.length}{" "}
                  项
                </span>
              )}
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setSearchBarOpen(false);
                }}
                title="关闭查找 (Esc)"
                className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* 筛选激活提示条 */}
          {(scopeFilter.kind !== "all" || readFilter !== "all") && (
            <div
              data-no-marquee="true"
              className="flex shrink-0 items-center justify-between rounded-xl bg-surface-container px-4 py-2 text-xs"
            >
              <span className="text-on-surface-variant">
                {activeFolder
                  ? `当前筛选显示 ${displayedChapters.length} / ${activeFolder.episode_count} 话`
                  : `当前筛选显示 ${renderedTopEntries.length} / ${work.chapter_count} 项`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setScopeFilter({ kind: "all" });
                  setReadFilter("all");
                }}
                className="cursor-pointer rounded-full bg-surface-container-high px-3 py-1 font-medium text-primary hover:bg-surface-container-highest"
              >
                清除筛选
              </button>
            </div>
          )}

          {(activeFolder ? renderedChapters.length : renderedTopEntries.length) ===
          0 ? (
            folderExitTransition === "exiting" || pendingHiddenIds.size > 0 ? (
              <div className="h-56 shrink-0" />
            ) : (
              <div className="flex h-56 shrink-0 items-center justify-center text-xs text-on-surface-variant">
                当前筛选下暂无篇目
              </div>
            )
          ) : chapterView === "grid" ? (
            <div className="grid shrink-0 gap-3" style={gridStyle}>
              {activeFolder
                ? renderedChapters.map((ch, idx) =>
                    renderChapterGridCard(ch, idx),
                  )
                : renderedTopEntries.map((entry, idx) =>
                    entry.kind === "folder"
                      ? renderFolderGridCard(entry, idx)
                      : renderChapterGridCard(entry.chapter, idx),
                  )}
            </div>
          ) : (
            <div className="flex shrink-0 flex-col divide-y divide-outline-variant/35 overflow-hidden rounded-xl border border-outline-variant/45 bg-surface-container-low">
              {activeFolder
                ? renderedChapters.map((ch, idx) =>
                    renderChapterListRow(ch, idx),
                  )
                : renderedTopEntries.map((entry, idx) =>
                    entry.kind === "folder"
                      ? renderFolderListRow(entry, idx)
                      : renderChapterListRow(entry.chapter, idx),
                  )}
            </div>
          )}
        </section>
      </div>

      {/* 框选矩形遮罩 */}
      <MarqueeOverlay overlayRef={marquee.overlayRef} />

      {/* 拖拽浮起预览卡：外层用 GPU translate3d 直接 DOM 驱动，拖拽期间 0 次 React 重渲染，多选成堆渲染扇形叠牌与计数徽章 */}
      {gestures.reorderState && (draggedChapter || draggedFolder) && (() => {
        const stackPreviewUrls = isMultiStackDragging
          ? dragStackIds
              .filter((id) => id !== gestures.reorderState?.draggedId)
              .slice(0, 2)
              .map((id) => {
                if (id < 0) {
                  const f = folderByIdMap.get(-id);
                  return f ? folderCoverUrl(f.id, f.cover_version) : null;
                }
                const ch = chapterMap.get(id);
                return ch ? chapterCoverUrl(ch.id, ch.cover_version) : null;
              })
              .filter((u): u is string => Boolean(u))
          : [];
        return chapterView === "list" ? (
          <div
            ref={gestures.floatingPreviewRef}
            data-drag-overlay-mode="list"
            aria-hidden="true"
            className="pointer-events-none fixed top-0 left-0 z-50 will-change-transform"
            style={{
              width: `${Math.min(Math.max(gestures.reorderState.cardWidth * 0.45, 220), 320)}px`,
              transform: `translate3d(${gestures.reorderState.initialPointerX - Math.min(gestures.reorderState.offsetX, 140)}px, ${gestures.reorderState.initialPointerY - Math.min(gestures.reorderState.offsetY, 28)}px, 0)`,
            }}
          >
            <div
              data-drag-preview-card="true"
              style={{
                transformOrigin: `${Math.min(Math.max(gestures.reorderState.offsetX, 0), 140)}px ${Math.min(Math.max(gestures.reorderState.offsetY, 0), 28)}px`,
              }}
              className={`relative transition-[scale,rotate,opacity,filter] duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                isChapterHoveringCancel
                  ? "scale-[0.66] opacity-55 grayscale-[35%]"
                  : isChapterHoveringExternalDrop
                    ? "scale-[0.74] opacity-85"
                    : dragActionLabel
                      ? "scale-[0.88]"
                      : "scale-[1.03] rotate-[0.6deg]"
              }`}
            >
              {dragStackCount >= 3 && (
                <div className="absolute inset-0 -translate-x-1.5 translate-y-2 -rotate-[2deg] rounded-xl border border-outline-variant/45 bg-surface-container shadow-md" />
              )}
              {dragStackCount >= 2 && (
                <div className="absolute inset-0 translate-x-1.5 translate-y-1 rotate-[1.8deg] rounded-xl border border-outline-variant/55 bg-surface-container-highest shadow-lg" />
              )}
              <div
                className={`relative flex items-center gap-3 overflow-hidden rounded-xl border bg-surface-container-high px-3 py-2 shadow-xl transition-[border-color,box-shadow] duration-[220ms] ${
                  isChapterHoveringCancel
                    ? "border-error ring-2 ring-error"
                    : isChapterHoveringExternalDrop || dragActionLabel
                      ? "border-primary ring-2 ring-primary"
                      : "border-primary/65"
                }`}
              >
                <CoverImage
                  src={
                    draggedFolder
                      ? folderCoverUrl(
                          draggedFolder.id,
                          draggedFolder.cover_version,
                        )
                      : chapterCoverUrl(
                          draggedChapter!.id,
                          draggedChapter!.cover_version,
                        )
                  }
                  alt={
                    draggedFolder
                      ? draggedFolder.display_title
                      : draggedChapter!.display_title
                  }
                  eager
                  className="h-12 w-9 shrink-0 rounded"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-xs font-semibold text-on-surface">
                    {draggedFolder
                      ? draggedFolder.display_title
                      : draggedChapter!.display_title}
                  </div>
                  {dragActionLabel && (
                    <div
                      className={`mt-0.5 text-[11px] font-medium ${
                        isChapterHoveringCancel ? "text-error" : "text-primary"
                      }`}
                    >
                      {dragActionLabel}
                    </div>
                  )}
                </div>
                {isMultiStackDragging && (
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold shadow-sm ${
                      isChapterHoveringCancel
                        ? "bg-error text-on-error"
                        : "bg-primary text-on-primary"
                    }`}
                  >
                    {dragStackCount}
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div
            ref={gestures.floatingPreviewRef}
            data-drag-overlay-mode="grid"
            aria-hidden="true"
            className="pointer-events-none fixed top-0 left-0 z-50 will-change-transform"
            style={{
              width: `${Math.min(Math.max(gestures.reorderState.cardWidth, 128), 210)}px`,
              transform: `translate3d(${gestures.reorderState.initialPointerX - gestures.reorderState.offsetX}px, ${gestures.reorderState.initialPointerY - gestures.reorderState.offsetY}px, 0)`,
            }}
          >
            <div
              data-drag-preview-card="true"
              style={{
                transformOrigin: `${Math.min(Math.max(gestures.reorderState.offsetX, 0), Math.min(Math.max(gestures.reorderState.cardWidth, 128), 210))}px ${Math.min(Math.max(gestures.reorderState.offsetY, 0), gestures.reorderState.cardHeight)}px`,
              }}
              className={`relative transition-[scale,rotate,opacity,filter] duration-[260ms] ease-[cubic-bezier(0.22,1,0.36,1)] ${
                isChapterHoveringCancel
                  ? "scale-[0.54] opacity-55 grayscale-[35%]"
                  : isChapterHoveringExternalDrop
                    ? "scale-[0.60] opacity-85"
                    : dragActionLabel
                      ? "scale-[0.76]"
                      : "scale-[1.04] rotate-[1.2deg]"
              }`}
            >
              {dragStackCount >= 3 && (
                <div className="absolute inset-0 -translate-x-2 translate-y-1.5 -rotate-[5.5deg] overflow-hidden rounded-xl border border-surface/75 bg-surface-container-high p-1.5 shadow-lg">
                  <div className="aspect-[2/3] w-full overflow-hidden rounded-lg bg-surface-container">
                    {stackPreviewUrls[1] && (
                      <CoverImage
                        src={stackPreviewUrls[1]}
                        alt=""
                        eager
                        className="h-full w-full opacity-80"
                      />
                    )}
                  </div>
                </div>
              )}
              {dragStackCount >= 2 && (
                <div className="absolute inset-0 translate-x-2 translate-y-1 rotate-[4.5deg] overflow-hidden rounded-xl border border-surface/85 bg-surface-container-highest p-1.5 shadow-lg">
                  <div className="aspect-[2/3] w-full overflow-hidden rounded-lg bg-surface-container">
                    {stackPreviewUrls[0] && (
                      <CoverImage
                        src={stackPreviewUrls[0]}
                        alt=""
                        eager
                        className="h-full w-full opacity-90"
                      />
                    )}
                  </div>
                </div>
              )}
              <div
                className={`relative overflow-hidden rounded-xl bg-surface-container-high p-1.5 shadow-xl ring-2 transition-[box-shadow] duration-[220ms] ${
                  isChapterHoveringCancel
                    ? "ring-error"
                    : isChapterHoveringExternalDrop || dragActionLabel
                      ? "ring-primary"
                      : "ring-primary/80"
                }`}
              >
                <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg">
                  <CoverImage
                    src={
                      draggedFolder
                        ? folderCoverUrl(
                            draggedFolder.id,
                            draggedFolder.cover_version,
                          )
                        : chapterCoverUrl(
                            draggedChapter!.id,
                            draggedChapter!.cover_version,
                          )
                    }
                    alt={
                      draggedFolder
                        ? draggedFolder.display_title
                        : draggedChapter!.display_title
                    }
                    eager
                    className="h-full w-full"
                  />
                  {isMultiStackDragging && (
                    <div
                      className={`absolute top-1.5 right-1.5 flex min-w-6 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] leading-tight font-bold shadow-md ring-2 ring-surface-container-high ${
                        isChapterHoveringCancel
                          ? "bg-error text-on-error"
                          : "bg-primary text-on-primary"
                      }`}
                    >
                      {dragStackCount}
                    </div>
                  )}
                  {dragActionLabel && (
                    <div
                      className={`absolute inset-x-0 bottom-0 px-1.5 py-1 text-center text-[11px] font-semibold ${
                        isChapterHoveringCancel
                          ? "bg-error text-on-error"
                          : "bg-primary text-on-primary"
                      }`}
                    >
                      {dragActionLabel}
                    </div>
                  )}
                </div>
                <div className="mt-1 truncate px-0.5 text-[11px] font-medium text-on-surface">
                  {draggedFolder
                    ? draggedFolder.display_title
                    : draggedChapter!.display_title}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 移出/移入/新建合集松手瞬间的精准飞入吸入消散层（240ms WAAPI，彻底告别干涩硬消失） */}
      {consumedGhost && (
        <div
          key={consumedGhost.id}
          ref={consumedGhostRef}
          aria-hidden="true"
          className={`pointer-events-none fixed will-change-transform ${
            consumedGhost.aboveHeader ? "z-[65]" : "z-50"
          }`}
          style={{
            left: `${consumedGhost.left}px`,
            top: `${consumedGhost.top}px`,
            width: `${consumedGhost.width}px`,
            height: `${consumedGhost.height}px`,
          }}
        >
          {consumedGhost.isList ? (
            <div className="flex h-full w-full items-center gap-3 overflow-hidden rounded-xl border border-primary/70 bg-surface-container-high px-3 py-2 shadow-xl">
              <CoverImage
                src={consumedGhost.coverUrl}
                alt=""
                eager
                className="h-12 w-9 shrink-0 rounded"
              />
              <div className="min-w-0 flex-1 truncate text-xs font-semibold text-on-surface">
                {consumedGhost.title}
              </div>
              {consumedGhost.stackCount > 1 && (
                <span className="shrink-0 rounded-full bg-primary px-2 py-0.5 text-[11px] font-bold text-on-primary">
                  {consumedGhost.stackCount}
                </span>
              )}
            </div>
          ) : (
            <div className="h-full w-full overflow-hidden rounded-xl bg-surface-container-high p-1.5 shadow-xl ring-2 ring-primary">
              <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg">
                <CoverImage
                  src={consumedGhost.coverUrl}
                  alt=""
                  eager
                  className="h-full w-full"
                />
                {consumedGhost.stackCount > 1 && (
                  <div className="absolute top-1.5 right-1.5 flex min-w-6 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[11px] font-bold text-on-primary shadow-md">
                    {consumedGhost.stackCount}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Ctrl+滚轮 密度缩放轻提示 */}
      {densityToast && (
        <div className="pointer-events-none fixed right-6 bottom-6 z-50 rounded-full bg-surface-container-highest/95 px-3.5 py-1.5 font-mono text-xs text-on-surface shadow-lg">
          {densityToast}
        </div>
      )}

      {/* 多选底部悬浮批量操作条（拖拽期间自动让位，避免遮挡底部滚动区；自动展开选中的子文件夹至其下属全部篇目） */}
      {marquee.selectionMode && !isChapterDragging && (
        <SelectionActionBar
          selectedCount={selectedExpandedChapterIds.length}
          unitLabel="篇"
          onSelectAll={marquee.selectAll}
          onInvertSelection={marquee.invertSelection}
          onClear={marquee.clearSelection}
          actions={[
            {
              id: "good_doujin",
              label: allSelectedGoodDoujin ? "移出珍藏" : "珍藏",
              tone: "good_doujin",
              icon: (
                <Heart
                  className="h-3.5 w-3.5"
                  fill={allSelectedGoodDoujin ? "none" : "currentColor"}
                />
              ),
              onClick: () => {
                const ids = selectedExpandedChapterIds;
                const snaps = buildGoodDoujinSnapshot(selectedChapterList);
                const removing = allSelectedGoodDoujin;
                void batchChapters({
                  chapter_ids: ids,
                  action: "set_good_doujin",
                  active: !removing,
                })
                  .then(() => {
                    marquee.clearSelection();
                    void load();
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
              id: "personal_list",
              label: "个人清单",
              icon: <ListPlus className="h-3.5 w-3.5" />,
              onClick: () =>
                setListPickerTarget({
                  kind: "batch_chapters",
                  chapterIds: selectedExpandedChapterIds,
                  title: `已选 ${selectedExpandedChapterIds.length} 篇`,
                }),
            },
          ]}
          menus={[
            {
              id: "move",
              label: "移动",
              icon: <FolderInput className="h-3.5 w-3.5" />,
              options: [
                ...(canCreateFolderFromSelection
                  ? [
                      {
                        id: "create_folder",
                        label: "新建合集…",
                        icon: <FolderPlus className="h-3.5 w-3.5 text-primary" />,
                        onClick: () =>
                          handlePromptDirectCreateFolder(
                            selectedExpandedChapterIds,
                          ),
                      },
                    ]
                  : []),
                ...(selectedSingleFolder && folderDragOpsEnabled
                  ? [
                      {
                        id: "dissolve_folder",
                        label: "解散合集",
                        icon: <FolderMinus className="h-3.5 w-3.5" />,
                        onClick: () =>
                          handleDissolveFolder(
                            selectedSingleFolder,
                            folderChaptersMap.get(
                              selectedSingleFolder.rel_path,
                            ) ?? [],
                          ),
                      },
                      ...(availableAbsorbFolders.length > 0
                        ? [
                            {
                              id: "merge_folder",
                              label: "合并到其他合集…",
                              icon: <FolderInput className="h-3.5 w-3.5" />,
                              onClick: () =>
                                setFolderPickerAction({
                                  title: `将「${selectedSingleFolder.display_title}」合并到…`,
                                  chapterIds: selectedExpandedChapterIds,
                                  excludeFolderIds: [selectedSingleFolder.id],
                                  fromActiveFolder: false,
                                }),
                            },
                          ]
                        : []),
                    ]
                  : activeFolder && folderDragOpsEnabled
                    ? [
                        {
                          id: "eject_folder",
                          label: "移出至作者目录",
                          icon: <ArrowLeft className="h-3.5 w-3.5 text-primary" />,
                          onClick: () =>
                            handleEjectChaptersFromActiveFolder(
                              selectedExpandedChapterIds,
                            ),
                        },
                        ...(availableAbsorbFolders.length > 0
                          ? [
                              {
                                id: "move_other_folder",
                                label: "移到其他合集…",
                                icon: <FolderInput className="h-3.5 w-3.5" />,
                                onClick: () =>
                                  setFolderPickerAction({
                                    title: `将已选 ${selectedExpandedChapterIds.length} 篇移到其他合集`,
                                    chapterIds: selectedExpandedChapterIds,
                                    excludeFolderIds: [activeFolder.id],
                                    fromActiveFolder: true,
                                  }),
                              },
                            ]
                          : []),
                      ]
                    : folderDragOpsEnabled && availableAbsorbFolders.length > 0
                      ? [
                          {
                            id: "absorb_folder",
                            label: "移入合集…",
                            icon: <FolderInput className="h-3.5 w-3.5" />,
                            onClick: () =>
                              setFolderPickerAction({
                                title: `将已选 ${selectedExpandedChapterIds.length} 篇移入合集`,
                                chapterIds: selectedExpandedChapterIds,
                                excludeFolderIds: selectedFolderIds,
                                fromActiveFolder: false,
                              }),
                          },
                        ]
                      : []),
                {
                  id: "move_other_work",
                  label: selectedSingleFolder
                    ? "移到其他作者…"
                    : "移到其他作品…",
                  icon: <FolderOpen className="h-3.5 w-3.5" />,
                  onClick: () => {
                    if (selectedSingleFolder) {
                      void openMoveFolderDialog(selectedSingleFolder);
                    } else {
                      void openMoveDialog(
                        selectedExpandedChapterIds,
                        `已选 ${selectedExpandedChapterIds.length} 篇`,
                      );
                    }
                  },
                },
              ],
            },
            {
              id: "read_state",
              label: "阅读状态",
              icon: <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />,
              options: [
                ...(hasAnySelectedUnread
                  ? [
                      {
                        id: "mark_read",
                        label: "标为已读",
                        icon: (
                          <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />
                        ),
                        onClick: () => {
                          const ids = selectedExpandedChapterIds;
                          const snaps = buildReadSnapshot(selectedChapterList);
                          void batchChapters({
                            chapter_ids: ids,
                            action: "set_read_state",
                            is_read: true,
                          })
                            .then(() => {
                              marquee.clearSelection();
                              void load();
                              onShowUndo(
                                `已将 ${ids.length} 篇标为已读`,
                                async () => {
                                  await restoreChaptersSnapshot(snaps);
                                },
                              );
                            })
                            .catch(() => {});
                        },
                      },
                    ]
                  : []),
                ...(hasAnySelectedRead
                  ? [
                      {
                        id: "mark_unread",
                        label: "标为未读",
                        icon: <Circle className="h-3.5 w-3.5" />,
                        onClick: () => {
                          const ids = selectedExpandedChapterIds;
                          const snaps = buildReadSnapshot(selectedChapterList);
                          void batchChapters({
                            chapter_ids: ids,
                            action: "set_read_state",
                            is_read: false,
                          })
                            .then(() => {
                              marquee.clearSelection();
                              void load();
                              onShowUndo(
                                `已将 ${ids.length} 篇标为未读`,
                                async () => {
                                  await restoreChaptersSnapshot(snaps);
                                },
                              );
                            })
                            .catch(() => {});
                        },
                      },
                    ]
                  : []),
                ...(prevUnreadChapters.length > 0
                  ? [
                      {
                        id: "mark_prev_read",
                        label: "此前全部标为已读",
                        icon: <CheckCheck className="h-3.5 w-3.5" />,
                        onClick: () => {
                          const prevIds = prevUnreadChapters.map((c) => c.id);
                          const snaps = buildReadSnapshot(prevUnreadChapters);
                          void batchChapters({
                            chapter_ids: prevIds,
                            action: "set_read_state",
                            is_read: true,
                          })
                            .then(() => {
                              marquee.clearSelection();
                              void load();
                              onShowUndo(
                                `已将此前 ${prevIds.length} 篇标为已读`,
                                async () => {
                                  await restoreChaptersSnapshot(snaps);
                                },
                              );
                            })
                            .catch(() => {});
                        },
                      },
                    ]
                  : []),
                ...(nextUnreadChapters.length > 0
                  ? [
                      {
                        id: "mark_next_read",
                        label: "此后全部标为已读",
                        icon: <CheckCheck className="h-3.5 w-3.5" />,
                        onClick: () => {
                          const nextIds = nextUnreadChapters.map((c) => c.id);
                          const snaps = buildReadSnapshot(nextUnreadChapters);
                          void batchChapters({
                            chapter_ids: nextIds,
                            action: "set_read_state",
                            is_read: true,
                          })
                            .then(() => {
                              marquee.clearSelection();
                              void load();
                              onShowUndo(
                                `已将此后 ${nextIds.length} 篇标为已读`,
                                async () => {
                                  await restoreChaptersSnapshot(snaps);
                                },
                              );
                            })
                            .catch(() => {});
                        },
                      },
                    ]
                  : []),
              ],
            },
          ]}
          dangerAction={{
            label: "回收站",
            icon: <Trash2 className="h-3.5 w-3.5" />,
            onClick: () =>
              setConfirmTrash({
                kind: "batch_chapters",
                chapterIds: selectedExpandedChapterIds,
              }),
          }}
        />
      )}

      {/* 多选态右键批量菜单 */}
      {batchMenu && marquee.selectionMode && (
        <ContextMenu
          x={batchMenu.x}
          y={batchMenu.y}
          header={`已选 ${selectedExpandedChapterIds.length} 篇`}
          entries={buildBatchMenuEntries()}
          onClose={() => setBatchMenu(null)}
        />
      )}

      {/* 顶栏更多菜单 */}
      {moreMenuPos && (
        <ContextMenu
          x={moreMenuPos.x}
          y={moreMenuPos.y}
          entries={moreMenuEntries}
          onClose={() => setMoreMenuPos(null)}
        />
      )}

      {/* 章节右键菜单 */}
      {chapterMenu && (
        <ContextMenu
          x={chapterMenu.x}
          y={chapterMenu.y}
          header={chapterMenu.chapter.display_title}
          entries={buildChapterMenuEntries(chapterMenu.chapter)}
          onClose={() => setChapterMenu(null)}
        />
      )}

      {/* 作品子文件夹右键菜单 */}
      {folderMenu && (
        <ContextMenu
          x={folderMenu.x}
          y={folderMenu.y}
          header={folderMenu.folder.display_title}
          entries={buildFolderMenuEntries(
            folderMenu.folder,
            folderMenu.chapters,
          )}
          onClose={() => setFolderMenu(null)}
        />
      )}

      {/* 输入类弹窗（篇目/合集译名、作品磁盘重命名、叠放新建合集） */}
      {promptAction && (
        <PromptDialog
          title={
            promptAction.kind === "rename_work"
              ? "磁盘目录重命名"
              : promptAction.kind === "create_folder"
                ? "新建合集"
                : promptAction.kind === "translate_folder"
                  ? "编辑合集译名"
                  : "编辑篇目译名"
          }
          initialValue={
            promptAction.kind === "rename_work" ||
            promptAction.kind === "create_folder"
              ? promptAction.initial
              : promptAction.kind === "translate_folder"
                ? (promptAction.folder.translated_title ?? "")
                : (promptAction.chapter.translated_title ?? "")
          }
          hint={
            promptAction.kind === "create_folder"
              ? undefined
              : promptAction.kind === "translate_chapter"
                ? `原名：${promptAction.chapter.original_title}（不动原始文件名）`
                : promptAction.kind === "translate_folder"
                  ? `原目录名：${promptAction.folder.original_title}（不动原始文件夹名）`
                  : "将通过事务日志安全重命名本地磁盘文件/目录"
          }
          onSubmit={(val) => {
            const act = promptAction;
            setPromptAction(null);
            if (act.kind === "create_folder") {
              const name = val.trim();
              if (!name) return;
              const hideIds = act.draggedIds;
              if (hideIds.length > 0) {
                setPendingHiddenIds((prev) => {
                  const next = new Set(prev);
                  for (const id of hideIds) next.add(id);
                  return next;
                });
              }
              void createFolderFromChapters(
                work.id,
                act.chapterIds,
                name,
                act.targetCustomOrder,
              )
                .then((res) => {
                  setDetail(res.detail);
                  if (res.folder_id) {
                    setFolderPulse({
                      folderId: res.folder_id,
                      kind: "born",
                      count: res.moved_count,
                      key: Date.now(),
                    });
                  }
                  if (hideIds.length > 0) {
                    setPendingHiddenIds((prev) => {
                      const next = new Set(prev);
                      for (const id of hideIds) next.delete(id);
                      return next;
                    });
                  }
                  marquee.clearSelection();
                  const msg = `已建合集（${res.moved_count} 篇）`;
                  if (res.undo_token) {
                    const token = res.undo_token;
                    onShowUndo(msg, async () => {
                      const undone = await undoFolderMove(token);
                      setDetail(undone.detail);
                    });
                  } else {
                    onNotify(msg);
                  }
                })
                .catch((err) => {
                  if (hideIds.length > 0) {
                    setPendingHiddenIds((prev) => {
                      const next = new Set(prev);
                      for (const id of hideIds) next.delete(id);
                      return next;
                    });
                  }
                  onNotify(err instanceof Error ? err.message : "新建合集失败");
                });
            } else if (act.kind === "rename_work") {
              if (!val.trim()) return;
              void renameWorkOnDisk(work.id, val.trim())
                .then(() => {
                  onNotify("磁盘重命名完成");
                  void load();
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "重命名失败"),
                );
            } else if (act.kind === "translate_folder") {
              void patchFolder(act.folder.id, { translated_title: val })
                .then((updated) => {
                  setDetail(updated);
                  onNotify("已保存合集译名");
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "保存失败"),
                );
            } else {
              void patchChapter(act.chapter.id, { translated_title: val })
                .then(() => void load())
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "保存失败"),
                );
            }
          }}
          onCancel={() => {
            if (
              promptAction.kind === "create_folder" &&
              promptAction.targetChapterId !== null
            ) {
              // 方向 A 取消新建合集：网格本来未提前合拢，仅让叠在目标卡上的卡片从目标卡轻柔滑回一直为它保留的原槽
              const targetEl = chapterScrollRef.current?.querySelector<HTMLElement>(
                `[data-chapter-card-id="${promptAction.targetChapterId}"]`,
              );
              if (targetEl && promptAction.draggedIds.length > 0) {
                const tr = targetEl.getBoundingClientRect();
                if (tr.width > 0 && tr.height > 0) {
                  gestures.lastDroppedRectRef.current = {
                    ids: promptAction.draggedIds,
                    left: tr.left,
                    top: tr.top,
                    width: tr.width,
                    height: tr.height,
                    scale: 0.9,
                    opacity: 0.92,
                  };
                }
              }
            }
            setPromptAction(null);
          }}
        />
      )}

      {/* 合集滑动手势防误触确认弹窗 */}
      {pendingFolderSwipe && (
        <ConfirmDialog
          title={
            pendingFolderSwipe.action === "read"
              ? pendingFolderSwipe.targetValue
                ? "整组标为已读？"
                : "整组标为未读？"
              : pendingFolderSwipe.targetValue
                ? "整组加入珍藏？"
                : "整组移出珍藏？"
          }
          description={`《${pendingFolderSwipe.folder.display_title}》（共 ${pendingFolderSwipe.folder.episode_count} 话）`}
          confirmLabel="确认"
          onConfirm={() => {
            const target = pendingFolderSwipe;
            setPendingFolderSwipe(null);
            executeFolderBatchWithUndo(
              target.folder,
              target.chapters,
              target.action,
              target.targetValue,
            );
          }}
          onCancel={() => setPendingFolderSwipe(null)}
        />
      )}

      {/* 回收站二次确认弹窗 */}
      {confirmTrash && (
        <ConfirmDialog
          title={
            confirmTrash.kind === "work"
              ? "确认将整部作品移入回收站？"
              : confirmTrash.kind === "folder"
                ? `确认将「${confirmTrash.folder.display_title}」整组移入回收站？`
                : confirmTrash.kind === "batch_chapters"
                  ? `确认将已选 ${confirmTrash.chapterIds.length} 篇移入回收站？`
                  : "确认将此篇目移入回收站？"
          }
          description="本地磁盘对应文件/目录将移入 Windows 系统回收站（可从回收站恢复），并从书库索引移除。"
          detail={
            confirmTrash.kind === "batch_chapters"
              ? `共 ${confirmTrash.chapterIds.length} 个篇目文件`
              : confirmTrash.path
          }
          confirmLabel="移入回收站"
          danger
          onConfirm={() => {
            const target = confirmTrash;
            setConfirmTrash(null);
            if (target.kind === "work") {
              void trashWork(work.id)
                .then(() => {
                  onNotify(`已将「${target.title}」移入系统回收站`);
                  onBack();
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "移入失败"),
                );
            } else if (target.kind === "folder") {
              void trashFolder(target.folder.id)
                .then((res) => {
                  if (activeFolderRelPath === target.folder.rel_path) {
                    setActiveFolderRelPath(null);
                  }
                  onNotify(
                    `已将「${target.folder.display_title}」（${res.removed_chapters} 话）移入回收站`,
                  );
                  if (res.removed_chapters >= chapters.length) {
                    onBack();
                  } else {
                    void load();
                  }
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "移入失败"),
                );
            } else if (target.kind === "batch_chapters") {
              void batchChapters({
                chapter_ids: target.chapterIds,
                action: "trash",
              })
                .then((res) => {
                  marquee.clearSelection();
                  onNotify(`已将 ${res.affected} 篇移入系统回收站`);
                  if (res.affected >= chapters.length) {
                    onBack();
                  } else {
                    void load();
                  }
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "移入失败"),
                );
            } else {
              void trashChapter(target.chapter.id)
                .then(() => {
                  onNotify("已移入系统回收站");
                  if (chapters.length <= 1) {
                    onBack();
                  } else {
                    void load();
                  }
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "移入失败"),
                );
            }
          }}
          onCancel={() => setConfirmTrash(null)}
        />
      )}

      {/* 分类勾选弹窗 */}
      {categoryPickerOpen && (
        <CategoryPickerModal
          workId={work.id}
          workTitle={work.display_title}
          onSaved={() => {
            setCategoryPickerOpen(false);
            void load();
          }}
          onClose={() => setCategoryPickerOpen(false)}
        />
      )}

      {/* 清单勾选弹窗（单作品 / 单篇 / 批量篇目） */}
      {listPickerTarget && (
        <PersonalListPickerModal
          target={listPickerTarget}
          onSaved={() => {
            const wasBatch = listPickerTarget.kind === "batch_chapters";
            setListPickerTarget(null);
            if (wasBatch) marquee.clearSelection();
            void load();
          }}
          onClose={() => setListPickerTarget(null)}
        />
      )}

      {/* 选择目标合集弹窗（点选即移入 / 跨合集移动 / 合集合并，带 5 秒撤销） */}
      {folderPickerAction && (
        <div
          {...backdropCloseProps(() => setFolderPickerAction(null))}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-on-surface">
              {folderPickerAction.title}
            </h3>
            <div className="flex max-h-72 flex-col gap-1 overflow-y-auto rounded-xl border border-outline-variant/40 bg-surface-container p-1.5">
              {folders
                .filter(
                  (f) => !folderPickerAction.excludeFolderIds.includes(f.id),
                )
                .map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => {
                      const act = folderPickerAction;
                      setFolderPickerAction(null);
                      handleMoveChaptersToPickedFolder(
                        f,
                        act.chapterIds,
                        act.fromActiveFolder,
                      );
                    }}
                    className="flex shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-xs text-on-surface transition-colors hover:bg-surface-container-highest"
                  >
                    <CoverImage
                      src={folderCoverUrl(f.id, f.cover_version)}
                      alt=""
                      eager
                      className="h-10 w-7 shrink-0 rounded bg-surface-container-high"
                    />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {f.display_title}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
                      {f.episode_count} 话
                    </span>
                  </button>
                ))}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setFolderPickerAction(null)}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 移动篇目 / 文件夹弹窗（自定义 M3 可搜索列表，替代原生 <select>） */}
      {((movingChapterIds && movingChapterIds.length > 0) || movingFolder) && (
        <div
          {...backdropCloseProps(() => {
            setMovingChapterIds(null);
            setMovingFolder(null);
          })}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-on-surface">
              {movingFolder ? "移动作品文件夹至其他作者" : "移动篇目至其他作品"}
            </h3>
            <p className="truncate text-xs text-on-surface-variant">
              目标对象：{movingTitle}
            </p>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" />
              <input
                type="text"
                value={moveSearch}
                onChange={(e) => setMoveSearch(e.target.value)}
                placeholder="搜索目标作品名…"
                className="h-8.5 w-full rounded-full bg-surface-container pr-3 pl-8 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:bg-surface-container-highest focus:outline-none"
              />
            </div>
            <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto rounded-xl border border-outline-variant/40 bg-surface-container p-1">
              {targetWorks
                .filter((w) => {
                  const q = moveSearch.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    w.display_title.toLowerCase().includes(q) ||
                    w.original_title.toLowerCase().includes(q)
                  );
                })
                .map((w) => {
                  const selected = targetWorkId === w.id;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => setTargetWorkId(w.id)}
                      className={`flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                        selected
                          ? "bg-secondary-container font-medium text-on-secondary-container"
                          : "text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <span className="truncate">{w.display_title}</span>
                      <span className="shrink-0 font-mono text-[11px] opacity-75">
                        {w.chapter_count} 篇
                      </span>
                    </button>
                  );
                })}
            </div>
            <div className="mt-1 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setMovingChapterIds(null);
                  setMovingFolder(null);
                }}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!targetWorkId}
                onClick={() => void handleConfirmMove()}
                className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
              >
                确认移动
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 键盘长按空格抓起排序时的极简底部状态胶囊（松手即消） */}
      {kbReorder.isGrabbing && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full border border-primary/40 bg-surface-container-highest/95 px-4 py-1.5 text-xs font-medium text-on-surface shadow-lg backdrop-blur-sm">
          <span className="h-2 w-2 rounded-full bg-primary" />
          <span>方向键移位 · 松开空格保存 · Esc 取消</span>
        </div>
      )}
    </div>
  );
}
