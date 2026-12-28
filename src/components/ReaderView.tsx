import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import {
  ArrowLeft,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Copy,
  Download,
  Flag,
  FolderOpen,
  Grid2x2,
  Heart,
  Image as ImageIcon,
  List,
  ListChecks,
  ListPlus,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  chapterCoverUrl,
  chapterPageUrl,
  exportChapterPageWithDialog,
  fetchChapter,
  fetchChapterPages,
  fetchChapterPersonalLists,
  fetchWorkPersonalLists,
  getLibrarySourceMode,
  isAppFullscreen,
  openChapter,
  patchWork,
  setChapterGoodDoujin,
  setChapterPageAsCover,
  toggleAppFullscreen,
  updateChapterProgress,
  type ChapterItem,
  type ChapterPagesResponse,
  type DeleteChapterPagesResponse,
  type RandomPoolKind,
} from "../api/client";
import {
  analyzeImageElement,
  copyImageUrlToClipboard,
  type PageVisualAnalysis,
} from "../reader/imageEffects";
import {
  ChapterReadingSession,
  computeChapterProgressUi,
  resolveResumePageIndex,
  type ChapterEntryDirection,
} from "../reader/readingSession";
import {
  buildSpreads,
  findSpreadIndexForPage,
  formatSpreadLabel,
  progressPageForSpread,
  visualOrderForSpread,
  type ReadingDirection,
  type ReadingMode,
} from "../reader/smartSpread";
import { ContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import { DiceHeartIcon, DiceIcon } from "./MihonIcons";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import { useKeyboardGridNav } from "../hooks/useKeyboardGridNav";
import {
  formatShortcutLabel,
  isEditableElement,
  matchesContextMenuShortcut,
  matchesShortcut,
  resolveNavDirection,
  useShortcuts,
} from "../shortcuts";

export interface RandomHistoryEntry {
  workId: number;
  chapterId: number;
  pageIndex: number;
}

type CanvasBgMode = "black" | "gray" | "adaptive";
type SingleFitMode = "height" | "width" | "original";
type SpreadGapPx = 0 | 6 | 12 | 20;

interface ReaderViewProps {
  chapterId: number;
  initialPage?: number;
  entryDirection?: ChapterEntryDirection;
  syncAppliedRev?: number;
  flushExitRef?: React.MutableRefObject<(() => Promise<void>) | null>;
  canStepBackRandom: boolean;
  pendingDeletedEntryNames: string[];
  committedPageDeletion: {
    chapterId: number;
    resp: DeleteChapterPagesResponse;
    token: number;
  } | null;
  onQueueDeletePages: (chapterId: number, entryNames: string[]) => void;
  /** 退出淡出前调用：在阅读器仍 100% 遮盖时先备齐底层目标页，彻底消灭旧页面/历史页中间态 */
  onPrepareClose?: (
    currentWorkId?: number,
    lastPos?: RandomHistoryEntry,
  ) => Promise<void> | void;
  onClose: (currentWorkId?: number, lastPos?: RandomHistoryEntry) => void;
  /** 转往作品详情淡出前调用：先在阅读器背后预取并切到目标详情页，再平滑揭幕 */
  onPrepareWorkDetail?: (
    workId: number,
    lastPos?: RandomHistoryEntry,
  ) => Promise<void> | void;
  onOpenWorkDetail: (workId: number, lastPos?: RandomHistoryEntry) => void;
  onSelectChapter: (
    chapterId: number,
    initialPage?: number,
    entryDirection?: ChapterEntryDirection,
    departingPos?: RandomHistoryEntry,
  ) => void;
  onRandomNext: (
    pool: RandomPoolKind,
    currentWorkId: number,
    currentChapterId: number,
    currentPage: number,
  ) => Promise<boolean> | boolean | void;
  onRandomBack: () => boolean | void;
  onCoverUpdated: () => void;
}

interface PageContextMenuState {
  x: number;
  y: number;
  visibleIndex: number;
  backendIndex: number;
  entryName: string;
}

const DIRECTION_STORAGE_KEY = "mienna.reader.direction";
const BG_STORAGE_KEY = "mienna.reader.bg";
const CROP_STORAGE_KEY = "mienna.reader.autoCrop";
const GAP_STORAGE_KEY = "mienna.reader.spreadGapPx";
const SKIP_READ_STORAGE_KEY = "mienna.reader.skipRead";
const SINGLE_FIT_STORAGE_KEY = "mienna.reader.singleFit";
const BRIGHTNESS_STORAGE_KEY = "mienna.reader.brightness";
const WARMTH_STORAGE_KEY = "mienna.reader.warmth";
const BASE_SCALE_STORAGE_KEY = "mienna.reader.baseScale";
const WEBTOON_WIDTH_PCT_STORAGE_KEY = "mienna.reader.webtoonWidthPct";
const AUTO_PAGE_TENTHS_STORAGE_KEY = "mienna.reader.autoPageTenths";
const AUTO_SCROLL_LEVEL_STORAGE_KEY = "mienna.reader.autoScrollLevel";
const AUTO_SCROLL_PX_PER_SEC = [32, 48, 66, 88, 114, 146, 184, 228, 280, 340];

function loadSingleFit(): SingleFitMode {
  try {
    const raw = localStorage.getItem(SINGLE_FIT_STORAGE_KEY);
    if (raw === "height" || raw === "width" || raw === "original") return raw;
  } catch {
    // 忽略
  }
  return "height";
}

function loadClampedIntPref(
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  try {
    const text = localStorage.getItem(key);
    if (text === null || text.trim() === "") return fallback;
    const raw = Number(text);
    if (Number.isFinite(raw)) {
      return Math.max(min, Math.min(max, Math.round(raw)));
    }
  } catch {
    // 忽略
  }
  return fallback;
}

const DEFAULT_WEBTOON_WIDTH_PCT = 60;
const MIN_WEBTOON_WIDTH_PCT = 30;
const MAX_WEBTOON_WIDTH_PCT = 100;
const DRAG_THRESHOLD_PX = 5;
const WEBTOON_HOLD_CRUISE_DELAY_MS = 135;

// 跨篇预加载 LRU 缓存（提前 4 页预热下一未读篇，切篇零等待零闪烁）
const CHAPTER_PRELOAD_CACHE = new Map<number, ChapterPagesResponse>();
const MAX_CHAPTER_PRELOAD_CACHE = 4;

function putPreloadedChapter(res: ChapterPagesResponse) {
  CHAPTER_PRELOAD_CACHE.delete(res.chapter.id);
  CHAPTER_PRELOAD_CACHE.set(res.chapter.id, res);
  if (CHAPTER_PRELOAD_CACHE.size > MAX_CHAPTER_PRELOAD_CACHE) {
    const oldest = CHAPTER_PRELOAD_CACHE.keys().next().value;
    if (oldest !== undefined) CHAPTER_PRELOAD_CACHE.delete(oldest);
  }
}

function takePreloadedChapter(chapterId: number): ChapterPagesResponse | null {
  const hit = CHAPTER_PRELOAD_CACHE.get(chapterId);
  if (!hit) return null;
  CHAPTER_PRELOAD_CACHE.delete(chapterId);
  return hit;
}

function clearPreloadedChapters() {
  CHAPTER_PRELOAD_CACHE.clear();
}

function patchPreloadedChapterMeta(updated: ChapterItem) {
  for (const [cachedId, res] of CHAPTER_PRELOAD_CACHE.entries()) {
    if (res.chapter.work_id !== updated.work_id) continue;
    const nextChapter = res.chapter.id === updated.id ? updated : res.chapter;
    const nextWorkChapters = res.work_chapters.map((c) =>
      c.id === updated.id ? updated : c,
    );
    CHAPTER_PRELOAD_CACHE.set(cachedId, {
      ...res,
      chapter: nextChapter,
      work_chapters: nextWorkChapters,
    });
  }
}

/**
 * 合并同一作品下「当前内存 workChapters」与「预加载快照 work_chapters」：
 * 绝不允许较旧的预加载快照把本会话已推进的阅读状态（如刚看完标已读的上一篇）时光倒流覆盖。
 */
function mergeWorkChaptersFromPreload(
  currentList: ChapterItem[],
  cachedList: ChapterItem[],
  targetWorkId: number,
): ChapterItem[] {
  if (
    currentList.length === 0 ||
    currentList[0]?.work_id !== targetWorkId
  ) {
    return cachedList;
  }
  const currentById = new Map(currentList.map((c) => [c.id, c]));
  return cachedList.map((cached) => {
    const cur = currentById.get(cached.id);
    if (!cur) return cached;
    const curUpdated = cur.updated_at ?? 0;
    const cachedUpdated = cached.updated_at ?? 0;
    const base = curUpdated >= cachedUpdated ? cur : cached;
    return {
      ...base,
      page_count: Math.max(cur.page_count, cached.page_count),
    };
  });
}

function loadBoolPref(key: string, defaultValue: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return defaultValue;
    return raw !== "0";
  } catch {
    return defaultValue;
  }
}

function loadStored<T extends string>(key: string, fallback: T): T {
  try {
    const val = localStorage.getItem(key);
    return (val as T) || fallback;
  } catch {
    return fallback;
  }
}

function loadSpreadGap(): SpreadGapPx {
  try {
    const raw = Number(localStorage.getItem(GAP_STORAGE_KEY));
    if (raw === 0 || raw === 6 || raw === 12 || raw === 20) return raw;
  } catch {
    // 忽略
  }
  return 12;
}

function loadBaseScale(): number {
  try {
    const raw = Number(localStorage.getItem(BASE_SCALE_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 0.5 && raw <= 1) {
      return Number(raw.toFixed(2));
    }
  } catch {
    // 忽略
  }
  return 1;
}

function loadWebtoonWidthPct(): number {
  try {
    const raw = Number(localStorage.getItem(WEBTOON_WIDTH_PCT_STORAGE_KEY));
    if (
      Number.isFinite(raw) &&
      raw >= MIN_WEBTOON_WIDTH_PCT &&
      raw <= MAX_WEBTOON_WIDTH_PCT
    ) {
      return Math.round(raw);
    }
  } catch {
    // 忽略
  }
  return DEFAULT_WEBTOON_WIDTH_PCT;
}

export function ReaderView({
  chapterId,
  initialPage,
  entryDirection = "direct",
  syncAppliedRev = 0,
  flushExitRef,
  canStepBackRandom,
  pendingDeletedEntryNames,
  committedPageDeletion,
  onQueueDeletePages,
  onPrepareClose,
  onClose,
  onPrepareWorkDetail,
  onOpenWorkDetail,
  onSelectChapter,
  onRandomNext,
  onRandomBack,
  onCoverUpdated,
}: ReaderViewProps) {
  const [payload, setPayload] = useState<ChapterPagesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [mode, setMode] = useState<ReadingMode>("smart_spread");
  const [spreadOffset, setSpreadOffset] = useState<number>(1);
  const [direction, setDirection] = useState<ReadingDirection>(() =>
    loadStored<ReadingDirection>(DIRECTION_STORAGE_KEY, "rtl"),
  );
  const [spreadGapPx, setSpreadGapPx] = useState<SpreadGapPx>(loadSpreadGap);

  // 当前篇目好本子 / 清单状态（顶栏已去掉重复的旗子标记按钮）
  const [isGoodDoujin, setIsGoodDoujin] = useState(false);
  const [inPersonalLists, setInPersonalLists] = useState(false);
  const [workChapters, setWorkChapters] = useState<ChapterItem[]>([]);
  const workChaptersRef = useRef<ChapterItem[]>([]);
  workChaptersRef.current = workChapters;
  const episodeSwitchingRef = useRef<boolean>(false);
  const loadingRef = useRef<boolean>(true);
  const pendingEpisodeToastRef = useRef<{
    chapterId: number;
    prefixParts: string[];
    fallbackLabel?: string;
  } | null>(null);
  const [skipRead, setSkipRead] = useState<boolean>(() =>
    loadBoolPref(SKIP_READ_STORAGE_KEY, true),
  );
  const [episodesUnreadOnly, setEpisodesUnreadOnly] = useState(false);

  const [currentPage, setCurrentPage] = useState<number>(initialPage ?? 0);
  const [singleFit, setSingleFit] = useState<SingleFitMode>(loadSingleFit);
  const [webtoonWidthPct, setWebtoonWidthPct] =
    useState<number>(loadWebtoonWidthPct);

  // 单双页双层缩放（≤100% 持久基础画幅 + >100% 当前页临时放大与拖拽平移）
  const baseScaleRef = useRef<number>(loadBaseScale());
  const [zoom, setZoom] = useState<number>(() => baseScaleRef.current);
  const zoomRef = useRef<number>(baseScaleRef.current);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [zoomBadge, setZoomBadge] = useState<string | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
  });
  const baseScaleCommitTimerRef = useRef<number | null>(null);
  const zoomBadgeTimerRef = useRef<number | null>(null);
  const webtoonPendingAnchorRef = useRef<{
    pageIndex: number;
    ratio: number;
  } | null>(null);
  const webtoonPhysRef = useRef<{
    holdKeys: Map<string, -1 | 1>;
    holdDir: -1 | 0 | 1;
    holdStartedAt: number;
    isCruising: boolean;
    shiftHeld: boolean;
    velocity: number;
    animTargetTop: number | null;
    boundaryBlockedDir: -1 | 0 | 1;
    rafId: number | null;
    lastTs: number;
  }>({
    holdKeys: new Map(),
    holdDir: 0,
    holdStartedAt: 0,
    isCruising: false,
    shiftHeld: false,
    velocity: 0,
    animTargetTop: null,
    boundaryBlockedDir: 0,
    rafId: null,
    lastTs: 0,
  });

  // 显示微调（全收纳在设置面板内）
  const [bgMode, setBgMode] = useState<CanvasBgMode>(() =>
    loadStored<CanvasBgMode>(BG_STORAGE_KEY, "black"),
  );
  const [autoCrop, setAutoCrop] = useState<boolean>(
    () => loadStored<"0" | "1">(CROP_STORAGE_KEY, "0") === "1",
  );
  const [brightness, setBrightness] = useState<number>(() =>
    loadClampedIntPref(BRIGHTNESS_STORAGE_KEY, 100, 60, 115),
  );
  const [warmth, setWarmth] = useState<number>(() =>
    loadClampedIntPref(WARMTH_STORAGE_KEY, 0, 0, 45),
  );
  // 自动阅读：翻页间隔（十分之一秒，15..150 => 1.5s..15.0s）与条漫速度（1..10 档）各自独立记忆
  const [autoPageTenths, setAutoPageTenths] = useState<number>(() =>
    loadClampedIntPref(AUTO_PAGE_TENTHS_STORAGE_KEY, 40, 15, 150),
  );
  const [autoScrollLevel, setAutoScrollLevel] = useState<number>(() =>
    loadClampedIntPref(AUTO_SCROLL_LEVEL_STORAGE_KEY, 4, 1, 10),
  );
  const [autoReadActive, setAutoReadActive] = useState(false);
  const autoReadActiveRef = useRef(false);
  autoReadActiveRef.current = autoReadActive;
  const autoPageBarRef = useRef<HTMLDivElement>(null);
  const [pageVisuals, setPageVisuals] = useState<
    Record<number, PageVisualAnalysis>
  >({});

  // 浮层与独立视图（默认隐藏 HUD 对齐手机端 menuVisible=false，缩略页是独立页面不挤在进度条上方）
  const [hudVisible, setHudVisible] = useState(false);
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [overviewSelectMode, setOverviewSelectMode] = useState(false);
  const [overviewSelectedEntries, setOverviewSelectedEntries] = useState<
    Set<string>
  >(new Set());
  const overviewAnchorRef = useRef<number | null>(null);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [listPickerOpen, setListPickerOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [contextMenu, setContextMenu] = useState<PageContextMenuState | null>(
    null,
  );
  const [toast, setToast] = useState<string | null>(null);
  const [remoteProgressPrompt, setRemoteProgressPrompt] =
    useState<ChapterItem | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const wheelLockRef = useRef<number>(0);
  const chapterSwitchLockRef = useRef<number>(0);
  const progressTimerRef = useRef<number | null>(null);
  const serverBaselineRef = useRef<{
    chapterId: number;
    readPage: number;
    isRead: boolean;
  } | null>(null);
  const progressWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const handledSyncRevRef = useRef<number>(syncAppliedRev);
  const modePatchTimerRef = useRef<number | null>(null);
  const pendingModePatchRef = useRef<{
    workId: number;
    mode: ReadingMode;
  } | null>(null);
  const webtoonContainerRef = useRef<HTMLDivElement>(null);
  const webtoonSuppressObserverRef = useRef<boolean>(false);
  const webtoonHudScrollOriginRef = useRef<number | null>(null);
  const openedRecordedChapterRef = useRef<number | null>(null);
  const activeEpisodeRef = useRef<HTMLButtonElement>(null);
  const episodesScrollRef = useRef<HTMLDivElement>(null);
  const overviewScrollRef = useRef<HTMLDivElement>(null);

  // 鼠标单手进阶手势状态（按住右键+滚轮双向随机 / 侧键与中键防误触）
  const rightHoldRef = useRef<{
    down: boolean;
    wheelUsed: boolean;
    lastTriggerAt: number;
  }>({ down: false, wheelUsed: false, lastTriggerAt: 0 });
  const suppressNextClickUntilRef = useRef<number>(0);
  const suppressNextContextMenuUntilRef = useRef<number>(0);

  // Mihon Vienna 严格阅读会话机 + 精确活跃阅读时长追踪
  const readingSessionRef = useRef<ChapterReadingSession | null>(null);
  const latestReportedPageRef = useRef<number>(0);
  const activeChapterIdRef = useRef<number>(chapterId);
  const activeSinceRef = useRef<number | null>(null);
  const pendingDurationMsRef = useRef<number>(0);
  const { shortcuts } = useShortcuts();

  const pauseDurationClock = useCallback(() => {
    if (activeSinceRef.current !== null) {
      const elapsed = Date.now() - activeSinceRef.current;
      if (elapsed > 0 && elapsed < 30 * 60 * 1000) {
        pendingDurationMsRef.current += elapsed;
      }
      activeSinceRef.current = null;
    }
  }, []);

  const resumeDurationClock = useCallback(() => {
    // Windows 多窗口/双屏下窗口虽可见但失焦（blur）时绝不重启阅读计时，对齐手机端 #73
    if (
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      activeSinceRef.current === null
    ) {
      activeSinceRef.current = Date.now();
    }
  }, []);

  const drainSessionDurationMs = useCallback((): number | undefined => {
    pauseDurationClock();
    const total = Math.floor(pendingDurationMsRef.current);
    if (total >= 1000) {
      pendingDurationMsRef.current = 0;
      resumeDurationClock();
      return total;
    }
    resumeDurationClock();
    return undefined;
  }, [pauseDurationClock, resumeDurationClock]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") pauseDurationClock();
      else resumeDurationClock();
    };
    const onBlur = () => pauseDurationClock();
    const onFocus = () => resumeDurationClock();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [pauseDurationClock, resumeDurationClock]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1600);
  }, []);

  const stopAutoRead = useCallback(
    (silent = false) => {
      if (!autoReadActiveRef.current) return;
      autoReadActiveRef.current = false;
      setAutoReadActive(false);
      if (autoPageBarRef.current) {
        autoPageBarRef.current.style.transform = "scaleX(0)";
      }
      if (!silent) {
        showToast("已停止自动阅读");
      }
    },
    [showToast],
  );

  const updateAutoPageTenths = useCallback((nextRaw: number) => {
    const snapped = Math.round(nextRaw / 5) * 5;
    const clamped = Math.max(15, Math.min(150, snapped));
    setAutoPageTenths(clamped);
    try {
      localStorage.setItem(AUTO_PAGE_TENTHS_STORAGE_KEY, String(clamped));
    } catch {
      // 忽略
    }
    return clamped;
  }, []);

  const updateAutoScrollLevel = useCallback((nextRaw: number) => {
    const clamped = Math.max(1, Math.min(10, Math.round(nextRaw)));
    setAutoScrollLevel(clamped);
    try {
      localStorage.setItem(AUTO_SCROLL_LEVEL_STORAGE_KEY, String(clamped));
    } catch {
      // 忽略
    }
    return clamped;
  }, []);

  const adjustAutoReadSpeed = useCallback(
    (delta: -1 | 1) => {
      if (mode === "webtoon") {
        const next = updateAutoScrollLevel(autoScrollLevel + delta);
        showToast(`自动滚动 · ${next} 档`);
      } else {
        // delta > 0 为加快（缩短间隔），delta < 0 为减慢（拉长间隔）
        const next = updateAutoPageTenths(autoPageTenths - delta * 5);
        showToast(`自动翻页 · ${(next / 10).toFixed(1)} 秒`);
      }
    },
    [
      mode,
      autoScrollLevel,
      autoPageTenths,
      updateAutoScrollLevel,
      updateAutoPageTenths,
      showToast,
    ],
  );

  const showZoomBadge = useCallback((label: string) => {
    setZoomBadge(label);
    if (zoomBadgeTimerRef.current) {
      window.clearTimeout(zoomBadgeTimerRef.current);
    }
    zoomBadgeTimerRef.current = window.setTimeout(() => {
      setZoomBadge(null);
      zoomBadgeTimerRef.current = null;
    }, 850);
  }, []);

  const commitBaseScale = useCallback((nextScale: number) => {
    const clamped = Math.max(0.5, Math.min(1, Number(nextScale.toFixed(2))));
    baseScaleRef.current = clamped;
    try {
      localStorage.setItem(BASE_SCALE_STORAGE_KEY, String(clamped));
    } catch {
      // 忽略
    }
  }, []);

  const clampPan = useCallback((x: number, y: number, scale: number) => {
    if (scale <= 1.01) {
      return { x: 0, y: 0 };
    }
    const rect = viewportRef.current?.getBoundingClientRect();
    const width = rect?.width || window.innerWidth;
    const height = rect?.height || window.innerHeight;
    const maxX = Math.max(0, (width * (scale - 1)) / 2);
    const maxY = Math.max(0, (height * (scale - 1)) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  }, []);

  const stopWebtoonMotion = useCallback((clearHolds = true) => {
    const phys = webtoonPhysRef.current;
    if (phys.rafId !== null) {
      window.cancelAnimationFrame(phys.rafId);
      phys.rafId = null;
    }
    phys.velocity = 0;
    phys.animTargetTop = null;
    phys.isCruising = false;
    phys.lastTs = 0;
    if (clearHolds) {
      phys.holdKeys.clear();
      phys.holdDir = 0;
      phys.boundaryBlockedDir = 0;
      phys.shiftHeld = false;
    }
  }, []);

  const restoreToBaseScale = useCallback(() => {
    if (baseScaleCommitTimerRef.current !== null) {
      window.clearTimeout(baseScaleCommitTimerRef.current);
      baseScaleCommitTimerRef.current = null;
    }
    // 若当前停留在 ≤100% 缩小态，直接视作最新舒适基础画幅并保持；若 >100% 临时放大则回落基础画幅
    if (zoomRef.current <= 1.001) {
      const target = Math.max(
        0.5,
        Math.min(1, Number(zoomRef.current.toFixed(2))),
      );
      if (Math.abs(target - baseScaleRef.current) > 0.001) {
        commitBaseScale(target);
      }
      zoomRef.current = target;
      setZoom(target);
    } else {
      const target = baseScaleRef.current;
      zoomRef.current = target;
      setZoom(target);
    }
    panRef.current = { x: 0, y: 0 };
    setPan({ x: 0, y: 0 });
    dragRef.current.active = false;
    dragRef.current.moved = false;
    setIsDragging(false);
  }, [commitBaseScale]);

  const inspectRemoteChapterProgress = useCallback((remote: ChapterItem) => {
    patchPreloadedChapterMeta(remote);
    setWorkChapters((prev) =>
      prev.map((c) => (c.id === remote.id ? remote : c)),
    );
    if (remote.id !== activeChapterIdRef.current) return;
    const baseline = serverBaselineRef.current;
    if (
      baseline &&
      baseline.chapterId === remote.id &&
      baseline.readPage === remote.read_page &&
      baseline.isRead === remote.is_read
    ) {
      return;
    }
    // 若对端推进的页码与当前已翻到的页码一致且均未读，静默对齐基线不打扰用户；
    // 若对端刚将已读撤回为未读（baseline.isRead === true），必须同步复位内存中的阅读会话与 payload。
    if (
      !remote.is_read &&
      remote.read_page === latestReportedPageRef.current
    ) {
      if (baseline?.isRead) {
        setPayload((prev) => {
          if (!prev || prev.chapter.id !== remote.id) return prev;
          readingSessionRef.current = new ChapterReadingSession(
            prev.pages.length,
            false,
            "direct",
            remote.read_page,
          );
          return { ...prev, chapter: remote };
        });
      }
      serverBaselineRef.current = {
        chapterId: remote.id,
        readPage: remote.read_page,
        isRead: remote.is_read,
      };
      setRemoteProgressPrompt(null);
      return;
    }
    // H6 修复：弹出跨端进度轻提示时绝不提前覆写 serverBaselineRef！
    // 只有用户显式点击「前往」或「关闭/保持当前页」时才对齐基线；
    // 在此之前继续翻页仍携旧基线提交，由后端 CAS 保护对端进度不被覆盖（仅安全落盘本次阅读时长）。
    setRemoteProgressPrompt(remote);
  }, []);

  const enqueueProgressWrite = useCallback(
    (
      cid: number,
      readPage: number,
      opts: {
        completed?: boolean;
        sessionDurationMs?: number;
        durationOnly?: boolean;
      },
    ): Promise<void> => {
      const run = async () => {
        const baseline = serverBaselineRef.current;
        const guardOpts =
          !opts.durationOnly && baseline && baseline.chapterId === cid
            ? {
                expectedReadPage: baseline.readPage,
                expectedIsRead: baseline.isRead,
              }
            : {};
        try {
          const updated = await updateChapterProgress(cid, readPage, {
            ...opts,
            ...guardOpts,
          });
          CHAPTER_PRELOAD_CACHE.delete(cid);
          patchPreloadedChapterMeta(updated);
          setWorkChapters((prev) =>
            prev.map((c) => (c.id === updated.id ? updated : c)),
          );
          if (updated.stale_rejected) {
            inspectRemoteChapterProgress(updated);
          } else if (!opts.durationOnly && updated.id === activeChapterIdRef.current) {
            serverBaselineRef.current = {
              chapterId: updated.id,
              readPage: updated.read_page,
              isRead: updated.is_read,
            };
            setRemoteProgressPrompt(null);
          }
        } catch {
          // 忽略偶发网络抖动
        }
      };
      const next = progressWriteChainRef.current.then(run, run);
      progressWriteChainRef.current = next;
      return next;
    },
    [inspectRemoteChapterProgress],
  );

  const recordChapterOpenedOnce = useCallback(
    (cid: number) => {
      if (cid <= 0 || openedRecordedChapterRef.current === cid) return;
      openedRecordedChapterRef.current = cid;
      void openChapter(cid)
        .then((opened) => {
          inspectRemoteChapterProgress(opened);
        })
        .catch(() => {});
    },
    [inspectRemoteChapterProgress],
  );

  const flushCheckpointProgress = useCallback(async () => {
    if (progressTimerRef.current) {
      window.clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    pauseDurationClock();
    const durationMs =
      pendingDurationMsRef.current >= 1000
        ? Math.floor(pendingDurationMsRef.current)
        : undefined;
    pendingDurationMsRef.current = 0;

    const session = readingSessionRef.current;
    const cid = activeChapterIdRef.current;
    const decision =
      session && session.hasInteracted()
        ? session.onSettled(latestReportedPageRef.current)
        : null;

    if (decision && cid > 0) {
      openedRecordedChapterRef.current = cid;
      await enqueueProgressWrite(cid, decision.pageIndex, {
        completed: decision.completed,
        sessionDurationMs: durationMs,
      });
    } else if (durationMs !== undefined && cid > 0) {
      if (durationMs >= 1500 || openedRecordedChapterRef.current === cid) {
        openedRecordedChapterRef.current = cid;
        await enqueueProgressWrite(cid, latestReportedPageRef.current, {
          durationOnly: true,
          sessionDurationMs: durationMs,
        });
      }
    }
  }, [pauseDurationClock, enqueueProgressWrite]);

  const flushExitProgress = useCallback(async () => {
    if (progressTimerRef.current) {
      window.clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    pauseDurationClock();
    const durationMs =
      pendingDurationMsRef.current >= 1000
        ? Math.floor(pendingDurationMsRef.current)
        : undefined;
    pendingDurationMsRef.current = 0;

    const session = readingSessionRef.current;
    const cid = activeChapterIdRef.current;
    const decision = session?.onExit(latestReportedPageRef.current) ?? null;

    if (decision && cid > 0) {
      openedRecordedChapterRef.current = cid;
      await enqueueProgressWrite(cid, decision.pageIndex, {
        completed: decision.completed,
        sessionDurationMs: durationMs,
      });
    } else if (durationMs !== undefined && cid > 0) {
      // 未发生真实翻页交互时，退出仅落盘阅读时长（durationOnly=true），绝不以旧内存覆写 read_page 或时间戳
      if (durationMs >= 1500 || openedRecordedChapterRef.current === cid) {
        openedRecordedChapterRef.current = cid;
        await enqueueProgressWrite(cid, latestReportedPageRef.current, {
          durationOnly: true,
          sessionDurationMs: durationMs,
        });
      }
    }
  }, [pauseDurationClock, enqueueProgressWrite]);

  // 暴露给 App.tsx：直接关窗 / 最小化到托盘退出前等待阅读器落盘，不丢防抖窗内的末页进度与时长
  useEffect(() => {
    if (!flushExitRef) return;
    flushExitRef.current = flushExitProgress;
    return () => {
      if (flushExitRef.current === flushExitProgress) {
        flushExitRef.current = null;
      }
    };
  }, [flushExitRef, flushExitProgress]);

  // 窗口隐藏或页面即将卸载时主动冲刷检查点（不触发收尾区完结，防止切后台误标已读）
  useEffect(() => {
    const onVisHidden = () => {
      if (document.visibilityState === "hidden") {
        void flushCheckpointProgress();
      }
    };
    const onPageHide = () => {
      void flushExitProgress();
    };
    document.addEventListener("visibilitychange", onVisHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [flushCheckpointProgress, flushExitProgress]);

  useEffect(() => {
    let cancelled = false;
    episodeSwitchingRef.current = false;
    const preloaded = takePreloadedChapter(chapterId);
    if (!preloaded) {
      loadingRef.current = true;
      setLoading(true);
    }
    setError(null);
    restoreToBaseScale();
    stopWebtoonMotion(true);
    setPageVisuals({});
    setContextMenu(null);
    setOverviewOpen(false);
    setOverviewSelectMode(false);
    setOverviewSelectedEntries(new Set());
    overviewAnchorRef.current = null;
    readingSessionRef.current = null;
    serverBaselineRef.current = null;
    setRemoteProgressPrompt(null);
    activeChapterIdRef.current = chapterId;
    openedRecordedChapterRef.current = null;
    webtoonSuppressObserverRef.current = true;
    webtoonHudScrollOriginRef.current = null;

    const flushEpisodeToast = (resolvedPage: number, isAutoResume: boolean) => {
      const pending = pendingEpisodeToastRef.current;
      if (!pending || pending.chapterId !== chapterId) return;
      pendingEpisodeToastRef.current = null;
      const parts = [...pending.prefixParts];
      if (isAutoResume && resolvedPage > 0) {
        parts.push(`续读第 ${resolvedPage + 1} 页`);
      } else if (pending.fallbackLabel) {
        parts.push(pending.fallbackLabel);
      }
      if (parts.length > 0) {
        showToast(parts.join(" · "));
      }
    };

    const applyLoaded = (res: ChapterPagesResponse, fromPreload: boolean) => {
      if (cancelled) return;
      const mergedWorkChapters = fromPreload
        ? mergeWorkChaptersFromPreload(
            workChaptersRef.current,
            res.work_chapters,
            res.chapter.work_id,
          )
        : res.work_chapters;
      const effectiveChapter =
        mergedWorkChapters.find((c) => c.id === res.chapter.id) ?? res.chapter;
      const effectivePayload: ChapterPagesResponse = {
        ...res,
        chapter: effectiveChapter,
        work_chapters: mergedWorkChapters,
      };

      setPayload(effectivePayload);
      setMode(res.work_reading_mode || "smart_spread");
      setSpreadOffset(res.work_spread_offset);
      setIsGoodDoujin(effectiveChapter.is_good_doujin);
      setInPersonalLists(Boolean(res.in_personal_lists));
      workChaptersRef.current = mergedWorkChapters;
      setWorkChapters(mergedWorkChapters);
      serverBaselineRef.current = {
        chapterId: effectiveChapter.id,
        readPage: effectiveChapter.read_page,
        isRead: effectiveChapter.is_read,
      };

      const startPage =
        initialPage !== undefined
          ? initialPage
          : resolveResumePageIndex(effectiveChapter, res.pages.length);
      const clamped = Math.max(
        0,
        Math.min(startPage, Math.max(0, res.pages.length - 1)),
      );
      setCurrentPage(clamped);
      latestReportedPageRef.current = clamped;
      readingSessionRef.current = new ChapterReadingSession(
        res.pages.length,
        effectiveChapter.is_read,
        entryDirection,
        effectiveChapter.read_page,
      );
      pendingDurationMsRef.current = 0;
      activeSinceRef.current =
        document.visibilityState === "visible" && document.hasFocus()
          ? Date.now()
          : null;
      loadingRef.current = false;
      setLoading(false);
      flushEpisodeToast(clamped, initialPage === undefined);

      // 命中跨篇预加载时，后台静默核对一次数据库最新进度（单行 SQL < 1ms），防止预加载后跨端同步或延迟落盘导致的进度偏差
      if (fromPreload) {
        void fetchChapter(effectiveChapter.id)
          .then((latest) => {
            if (cancelled || activeChapterIdRef.current !== latest.id) return;
            patchPreloadedChapterMeta(latest);
            setWorkChapters((prev) =>
              prev.map((c) => (c.id === latest.id ? latest : c)),
            );
            const changed =
              latest.is_read !== effectiveChapter.is_read ||
              latest.read_page !== effectiveChapter.read_page;
            if (!changed) return;

            const session = readingSessionRef.current;
            if (initialPage === undefined && (!session || !session.hasInteracted())) {
              const latestStart = resolveResumePageIndex(latest, res.pages.length);
              const latestClamped = Math.max(
                0,
                Math.min(latestStart, Math.max(0, res.pages.length - 1)),
              );
              serverBaselineRef.current = {
                chapterId: latest.id,
                readPage: latest.read_page,
                isRead: latest.is_read,
              };
              setPayload((prev) =>
                prev && prev.chapter.id === latest.id
                  ? { ...prev, chapter: latest }
                  : prev,
              );
              readingSessionRef.current = new ChapterReadingSession(
                res.pages.length,
                latest.is_read,
                entryDirection,
                latest.read_page,
              );
              if (latestClamped !== latestReportedPageRef.current) {
                setCurrentPage(latestClamped);
                latestReportedPageRef.current = latestClamped;
                if (latestClamped > 0) {
                  showToast(`续读第 ${latestClamped + 1} 页`);
                }
              }
            } else {
              inspectRemoteChapterProgress(latest);
            }
          })
          .catch(() => {});
      }
    };

    if (preloaded) {
      applyLoaded(preloaded, true);
    } else {
      void fetchChapterPages(chapterId)
        .then((res) => applyLoaded(res, false))
        .catch((err) => {
          if (!cancelled) {
            loadingRef.current = false;
            setError(err instanceof Error ? err.message : String(err));
            setLoading(false);
          }
        });
    }

    // 仅在停留满 1.5 秒且窗口可见时才补记打开历史，快速连按随机扫过绝不污染历史
    const openTimer = window.setTimeout(() => {
      if (!cancelled && document.visibilityState === "visible") {
        recordChapterOpenedOnce(chapterId);
      }
    }, 1500);

    return () => {
      cancelled = true;
      window.clearTimeout(openTimer);
    };
  }, [
    chapterId,
    initialPage,
    entryDirection,
    inspectRemoteChapterProgress,
    recordChapterOpenedOnce,
    restoreToBaseScale,
    showToast,
    stopWebtoonMotion,
  ]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (zoomBadgeTimerRef.current) {
        window.clearTimeout(zoomBadgeTimerRef.current);
      }
      if (baseScaleCommitTimerRef.current) {
        window.clearTimeout(baseScaleCommitTimerRef.current);
      }
      if (modePatchTimerRef.current !== null) {
        window.clearTimeout(modePatchTimerRef.current);
        modePatchTimerRef.current = null;
      }
      if (pendingModePatchRef.current) {
        const pending = pendingModePatchRef.current;
        pendingModePatchRef.current = null;
        void patchWork(pending.workId, { reading_mode: pending.mode }).catch(
          () => {},
        );
      }
      stopWebtoonMotion(true);
      clearPreloadedChapters();
      void flushExitProgress();
    };
  }, [flushExitProgress, stopWebtoonMotion]);

  // 5 秒撤销窗期满原子落盘后，若当前仍在阅读该篇目，则无感刷新页表与新版本号
  const lastDeletionTokenRef = useRef<number>(0);
  useEffect(() => {
    if (
      !committedPageDeletion ||
      committedPageDeletion.token === lastDeletionTokenRef.current
    ) {
      return;
    }
    lastDeletionTokenRef.current = committedPageDeletion.token;
    const { chapterId: cid, resp } = committedPageDeletion;
    CHAPTER_PRELOAD_CACHE.delete(cid);
    patchPreloadedChapterMeta(resp.chapter);
    setWorkChapters((prev) =>
      prev.map((c) => (c.id === cid ? resp.chapter : c)),
    );
    if (cid === chapterId) {
      serverBaselineRef.current = {
        chapterId: resp.chapter.id,
        readPage: resp.chapter.read_page,
        isRead: resp.chapter.is_read,
      };
      setPayload((prev) =>
        prev
          ? {
              ...prev,
              chapter: resp.chapter,
              pages: resp.pages,
              can_delete_pages: resp.can_delete_pages,
            }
          : prev,
      );
      setPageVisuals({});
    }
  }, [committedPageDeletion, chapterId]);

  const pendingDeletedSet = useMemo(
    () => new Set(pendingDeletedEntryNames),
    [pendingDeletedEntryNames],
  );

  // 可见页列表：在 5 秒待删撤销窗口内立刻隐藏对应页，并保留后端真实索引 backendIndex 供准确拉图/设封面/导出
  const pages = useMemo(() => {
    const raw = payload?.pages ?? [];
    if (pendingDeletedSet.size === 0) {
      return raw.map((p, idx) => ({
        ...p,
        backendIndex: p.index,
        index: idx,
      }));
    }
    const visible: Array<(typeof raw)[number] & { backendIndex: number }> = [];
    for (const p of raw) {
      if (!pendingDeletedSet.has(p.entry_name)) {
        visible.push({
          ...p,
          backendIndex: p.index,
          index: visible.length,
        });
      }
    }
    return visible;
  }, [payload, pendingDeletedSet]);

  const pageVersion = payload?.chapter.file_mtime ?? 0;
  const canDeleteCurrentChapterPages = Boolean(
    payload?.can_delete_pages && getLibrarySourceMode() !== "remote",
  );

  // 删除页面后按被删页的原始位置精确回退当前页索引（对齐手机端 ReaderPageDeletionProgress.kt），绝不往后跳页
  const payloadChapterId = payload?.chapter.id ?? -1;
  const prevPageSnapshotRef = useRef<{ chapterId: number; names: string[] }>({
    chapterId: -1,
    names: [],
  });
  useEffect(() => {
    if (payloadChapterId !== chapterId || pages.length === 0) return;
    const currentNames = pages.map((p) => p.entry_name);
    const prevSnap = prevPageSnapshotRef.current;
    prevPageSnapshotRef.current = {
      chapterId: payloadChapterId,
      names: currentNames,
    };

    setCurrentPage((prevIdx) => {
      if (
        prevSnap.chapterId === payloadChapterId &&
        prevSnap.names.length > 0 &&
        prevSnap.names.length !== currentNames.length
      ) {
        const prevEntry = prevSnap.names[prevIdx];
        if (prevEntry) {
          const exactIdx = currentNames.indexOf(prevEntry);
          if (exactIdx >= 0) return exactIdx;
        }
        const surviving = new Set(currentNames);
        let removedBefore = 0;
        for (let i = 0; i < Math.min(prevIdx, prevSnap.names.length); i++) {
          if (!surviving.has(prevSnap.names[i])) {
            removedBefore++;
          }
        }
        return Math.max(0, Math.min(prevIdx - removedBefore, pages.length - 1));
      }
      return Math.min(prevIdx, pages.length - 1);
    });
    setOverviewSelectedEntries((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(currentNames);
      let changed = false;
      const next = new Set<string>();
      for (const name of prev) {
        if (valid.has(name)) next.add(name);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [pages, chapterId, payloadChapterId]);

  const spreads = useMemo(
    () => buildSpreads(pages, spreadOffset),
    [pages, spreadOffset],
  );

  const currentSpreadIndex = useMemo(
    () => findSpreadIndexForPage(spreads, currentPage),
    [spreads, currentPage],
  );
  const activeSpread = spreads[currentSpreadIndex];

  const reportedPage = useMemo(
    () =>
      mode === "smart_spread" && activeSpread
        ? progressPageForSpread(activeSpread)
        : currentPage,
    [mode, activeSpread, currentPage],
  );

  useEffect(() => {
    latestReportedPageRef.current = reportedPage;
  }, [reportedPage]);

  const currentEpisodeIndex = useMemo(
    () => workChapters.findIndex((c) => c.id === chapterId),
    [workChapters, chapterId],
  );
  const readEpisodesCount = useMemo(
    () => workChapters.filter((c) => c.is_read).length,
    [workChapters],
  );
  // 对齐手机端 `ReaderViewModel.chapterList`：开启「跳过已读」时，阅读器切篇链表只保留当前篇与所有未读篇目
  const navigableChapters = useMemo(() => {
    if (!skipRead) return workChapters;
    return workChapters.filter((c) => c.id === chapterId || !c.is_read);
  }, [workChapters, skipRead, chapterId]);
  const navigableIndex = useMemo(
    () => navigableChapters.findIndex((c) => c.id === chapterId),
    [navigableChapters, chapterId],
  );
  const prevEpisode =
    navigableIndex > 0 ? navigableChapters[navigableIndex - 1] : null;
  const nextEpisode =
    navigableIndex >= 0 && navigableIndex + 1 < navigableChapters.length
      ? navigableChapters[navigableIndex + 1]
      : null;
  // 用于后台预加载的目标下一篇 / 上一篇（含合集首尾循环）
  const prefetchNextEpisode = useMemo(() => {
    if (nextEpisode) return nextEpisode;
    if (navigableChapters.length > 1) {
      const first = navigableChapters[0];
      if (first && first.id !== chapterId) return first;
    }
    return null;
  }, [nextEpisode, navigableChapters, chapterId]);

  const prefetchPrevEpisode = useMemo(() => {
    if (prevEpisode) return prevEpisode;
    if (navigableChapters.length > 1) {
      const last = navigableChapters[navigableChapters.length - 1];
      if (last && last.id !== chapterId) return last;
    }
    return null;
  }, [prevEpisode, navigableChapters, chapterId]);

  // 对齐手机端 #167：多篇合集从未全读完跃迁至全部读完时，底部短暂提示一次
  const prevAllReadRef = useRef<{ workId: number; allRead: boolean } | null>(
    null,
  );
  useEffect(() => {
    const workId = payload?.chapter.work_id;
    if (!workId || workChapters.length <= 1) {
      prevAllReadRef.current = workId ? { workId, allRead: false } : null;
      return;
    }
    const allRead = readEpisodesCount === workChapters.length;
    const prev = prevAllReadRef.current;
    if (!prev || prev.workId !== workId) {
      prevAllReadRef.current = { workId, allRead };
      return;
    }
    if (!prev.allRead && allRead) {
      showToast("本合集已全部读完");
    }
    prevAllReadRef.current = { workId, allRead };
  }, [payload?.chapter.work_id, readEpisodesCount, workChapters.length, showToast]);

  const drawerChapters = useMemo(() => {
    if (!episodesUnreadOnly) return workChapters;
    return workChapters.filter((c) => c.id === chapterId || !c.is_read);
  }, [workChapters, episodesUnreadOnly, chapterId]);

  // 监听后台多端同步落库事件：清空跨篇旧预加载缓存，并静默检查当前篇目是否被另一端推进
  useEffect(() => {
    if (syncAppliedRev === handledSyncRevRef.current) return;
    handledSyncRevRef.current = syncAppliedRev;
    CHAPTER_PRELOAD_CACHE.clear();
    if (!payload || payload.chapter.id !== chapterId) return;
    let cancelled = false;
    void fetchChapter(chapterId)
      .then((latest) => {
        if (!cancelled) {
          inspectRemoteChapterProgress(latest);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [syncAppliedRev, chapterId, payload, inspectRemoteChapterProgress]);

  const handleAcceptRemoteProgress = useCallback(() => {
    const remote = remoteProgressPrompt;
    if (!remote || pages.length === 0) {
      setRemoteProgressPrompt(null);
      return;
    }
    if (remote.is_read) {
      serverBaselineRef.current = {
        chapterId: remote.id,
        readPage: remote.read_page,
        isRead: remote.is_read,
      };
      readingSessionRef.current = new ChapterReadingSession(
        pages.length,
        true,
        "direct",
        remote.read_page,
      );
      setPayload((prev) =>
        prev && prev.chapter.id === remote.id ? { ...prev, chapter: remote } : prev,
      );
      setRemoteProgressPrompt(null);
      return;
    }
    const targetPage = Math.max(0, Math.min(remote.read_page, pages.length - 1));
    serverBaselineRef.current = {
      chapterId: remote.id,
      readPage: remote.read_page,
      isRead: remote.is_read,
    };
    readingSessionRef.current = new ChapterReadingSession(
      pages.length,
      false,
      "direct",
      remote.read_page,
    );
    setPayload((prev) =>
      prev && prev.chapter.id === remote.id ? { ...prev, chapter: remote } : prev,
    );
    webtoonSuppressObserverRef.current = false;
    stopWebtoonMotion(true);
    setCurrentPage(targetPage);
    latestReportedPageRef.current = targetPage;
    restoreToBaseScale();
    if (mode === "webtoon" && webtoonContainerRef.current) {
      const target = webtoonContainerRef.current.querySelector(
        `[data-page-index="${targetPage}"]`,
      );
      target?.scrollIntoView({ behavior: "smooth" });
    }
    setRemoteProgressPrompt(null);
  }, [
    remoteProgressPrompt,
    pages.length,
    mode,
    stopWebtoonMotion,
    restoreToBaseScale,
  ]);

  const handleKeepCurrentPage = useCallback(() => {
    const remote = remoteProgressPrompt;
    if (remote && remote.id === activeChapterIdRef.current) {
      serverBaselineRef.current = {
        chapterId: remote.id,
        readPage: remote.read_page,
        isRead: remote.is_read,
      };
      // 若对端变更了已读态（尤其是把已读撤回为未读），必须同步复位内存中的阅读会话，
      // 防止旧 alreadyRead=true 锁死后续翻页与完结判定。
      if (pages.length > 0 && payload && payload.chapter.id === remote.id) {
        if (payload.chapter.is_read !== remote.is_read) {
          const hadInteracted =
            readingSessionRef.current?.hasInteracted() ?? false;
          const nextSession = new ChapterReadingSession(
            pages.length,
            remote.is_read,
            "direct",
            latestReportedPageRef.current,
          );
          if (hadInteracted) {
            nextSession.markUserInteraction(latestReportedPageRef.current);
          }
          readingSessionRef.current = nextSession;
        }
        setPayload((prev) =>
          prev && prev.chapter.id === remote.id
            ? { ...prev, chapter: remote }
            : prev,
        );
      }
    }
    setRemoteProgressPrompt(null);
  }, [remoteProgressPrompt, pages.length, payload]);

  useEffect(() => {
    if (!payload || pages.length === 0) return;
    const session = readingSessionRef.current;
    if (!session || !session.hasInteracted()) return;

    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => {
      const decision = session.onSettled(reportedPage);
      if (!decision) return;
      const sessionDurationMs = drainSessionDurationMs();
      void enqueueProgressWrite(payload.chapter.id, decision.pageIndex, {
        completed: decision.completed,
        sessionDurationMs,
      });
    }, 280);

    return () => {
      if (progressTimerRef.current)
        window.clearTimeout(progressTimerRef.current);
    };
  }, [payload, pages.length, reportedPage, drainSessionDurationMs, enqueueProgressWrite]);

  useEffect(() => {
    if (episodesOpen) {
      window.setTimeout(() => {
        activeEpisodeRef.current?.scrollIntoView({
          block: "center",
          behavior: "smooth",
        });
      }, 60);
    }
  }, [episodesOpen, chapterId]);

  // 双向预加载队列
  useEffect(() => {
    if (!payload || pages.length === 0) return;
    const toPreload = new Set<number>();

    if (mode === "smart_spread") {
      for (let delta = -4; delta <= 4; delta++) {
        const s = spreads[currentSpreadIndex + delta];
        if (s) {
          for (const p of s.pages) toPreload.add(p);
        }
      }
    } else {
      for (let delta = -4; delta <= 4; delta++) {
        const idx = currentPage + delta;
        if (idx >= 0 && idx < pages.length) toPreload.add(idx);
      }
    }

    const preloadedImages: HTMLImageElement[] = [];
    for (const pIdx of toPreload) {
      const target = pages[pIdx];
      if (!target) continue;
      const img = new Image();
      img.decoding = "async";
      img.src = chapterPageUrl(
        payload.chapter.id,
        target.backendIndex,
        false,
        pageVersion,
      );
      if (typeof img.decode === "function") {
        void img.decode().catch(() => {});
      }
      preloadedImages.push(img);
    }

    return () => {
      preloadedImages.length = 0;
    };
  }, [payload, pages, pageVersion, mode, spreads, currentSpreadIndex, currentPage]);

  // 跨篇预加载（对齐手机端：距当前篇末尾 <= 4 页时提前静默拉取下一未读篇及其目标落点页，切篇零等待）
  useEffect(() => {
    if (!payload || pages.length === 0 || !prefetchNextEpisode) return;
    if (pages.length - 1 - reportedPage > 4) return;
    const targetId = prefetchNextEpisode.id;
    if (CHAPTER_PRELOAD_CACHE.has(targetId)) return;

    let cancelled = false;
    void fetchChapterPages(targetId)
      .then((res) => {
        if (cancelled) return;
        putPreloadedChapter(res);
        const startIdx = resolveResumePageIndex(res.chapter, res.pages.length);
        const version = res.chapter.file_mtime ?? 0;
        for (let offset = 0; offset <= 2; offset++) {
          const p = res.pages[startIdx + offset];
          if (!p) continue;
          const img = new Image();
          img.decoding = "async";
          img.src = chapterPageUrl(res.chapter.id, p.index, false, version);
          if (typeof img.decode === "function") {
            void img.decode().catch(() => {});
          }
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [payload, pages.length, reportedPage, prefetchNextEpisode]);

  // 反向跨篇预加载：处于篇首 <= 2 页时静默预热上一篇（或首篇循环至末篇）及其目标落点页
  useEffect(() => {
    if (!payload || pages.length === 0 || !prefetchPrevEpisode) return;
    if (currentPage > 2) return;
    const targetId = prefetchPrevEpisode.id;
    if (CHAPTER_PRELOAD_CACHE.has(targetId)) return;

    let cancelled = false;
    void fetchChapterPages(targetId)
      .then((res) => {
        if (cancelled) return;
        putPreloadedChapter(res);
        const startIdx = resolveResumePageIndex(res.chapter, res.pages.length);
        const version = res.chapter.file_mtime ?? 0;
        for (let offset = 0; offset <= 2; offset++) {
          const p = res.pages[startIdx + offset];
          if (!p) continue;
          const img = new Image();
          img.decoding = "async";
          img.src = chapterPageUrl(res.chapter.id, p.index, false, version);
          if (typeof img.decode === "function") {
            void img.decode().catch(() => {});
          }
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [payload, pages.length, currentPage, prefetchPrevEpisode]);

  // 条漫模式：在首帧绘制前同步对齐至目标页（配合每页精确 aspectRatio，彻底消除切入条漫时的首帧回顶与塌陷闪烁）
  useLayoutEffect(() => {
    if (
      mode !== "webtoon" ||
      loading ||
      !payload ||
      !webtoonContainerRef.current ||
      pages.length === 0
    ) {
      return;
    }
    const container = webtoonContainerRef.current;
    const targetIdx = Math.max(
      0,
      Math.min(latestReportedPageRef.current, pages.length - 1),
    );
    webtoonSuppressObserverRef.current = true;
    webtoonHudScrollOriginRef.current = null;

    if (targetIdx === 0) {
      container.scrollTop = 0;
      webtoonHudScrollOriginRef.current = 0;
    } else {
      const node = container.querySelector<HTMLElement>(
        `[data-page-index="${targetIdx}"]`,
      );
      if (node) {
        const cRect = container.getBoundingClientRect();
        const nRect = node.getBoundingClientRect();
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        const nextTop = Math.max(
          0,
          Math.min(maxTop, container.scrollTop + (nRect.top - cRect.top)),
        );
        container.scrollTop = nextTop;
        webtoonHudScrollOriginRef.current = nextTop;
      }
    }
  }, [mode, loading, payload, pages.length, chapterId]);

  // 条漫模式：绑定交互解锁、HUD 自动收起与 IntersectionObserver 页码追踪
  useEffect(() => {
    if (
      mode !== "webtoon" ||
      loading ||
      !payload ||
      !webtoonContainerRef.current ||
      pages.length === 0
    ) {
      return;
    }
    const container = webtoonContainerRef.current;
    const targetIdx = Math.max(
      0,
      Math.min(latestReportedPageRef.current, pages.length - 1),
    );
    const hasUnknownDimensions = pages.some((p) => p.width <= 0 || p.height <= 0);
    const alignToTarget = () => {
      const node = container.querySelector<HTMLElement>(
        `[data-page-index="${targetIdx}"]`,
      );
      if (node) {
        const cRect = container.getBoundingClientRect();
        const nRect = node.getBoundingClientRect();
        const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
        container.scrollTop = Math.max(
          0,
          Math.min(maxTop, container.scrollTop + (nRect.top - cRect.top)),
        );
      }
    };

    const settleTimer = hasUnknownDimensions
      ? window.setTimeout(() => {
          if (webtoonSuppressObserverRef.current) {
            alignToTarget();
          }
        }, 220)
      : null;

    const releaseInitialLock = () => {
      if (webtoonSuppressObserverRef.current) {
        webtoonSuppressObserverRef.current = false;
      }
      readingSessionRef.current?.markUserInteraction(latestReportedPageRef.current);
      recordChapterOpenedOnce(payload.chapter.id);
    };

    const onScroll = () => {
      if (webtoonSuppressObserverRef.current) return;
      readingSessionRef.current?.markUserInteraction(latestReportedPageRef.current);
      recordChapterOpenedOnce(payload.chapter.id);
      if (webtoonHudScrollOriginRef.current === null) {
        webtoonHudScrollOriginRef.current = container.scrollTop;
      } else if (Math.abs(container.scrollTop - webtoonHudScrollOriginRef.current) > 40) {
        setHudVisible(false);
        webtoonHudScrollOriginRef.current = container.scrollTop;
      }
    };

    container.addEventListener("wheel", releaseInitialLock, { passive: true });
    container.addEventListener("pointerdown", releaseInitialLock, { passive: true });
    container.addEventListener("scroll", onScroll, { passive: true });

    const observer = new IntersectionObserver(
      (entries) => {
        if (webtoonSuppressObserverRef.current) return;
        let bestIdx = -1;
        let bestRatio = 0;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
            const idx = Number(
              (entry.target as HTMLElement).dataset.pageIndex,
            );
            if (!Number.isNaN(idx)) {
              bestRatio = entry.intersectionRatio;
              bestIdx = idx;
            }
          }
        }
        if (bestIdx >= 0) {
          readingSessionRef.current?.onUserPageSelected(bestIdx);
          setCurrentPage(bestIdx);
        }
      },
      { root: container, threshold: [0.25, 0.5, 0.75] },
    );

    const nodes = container.querySelectorAll("[data-page-index]");
    nodes.forEach((n) => observer.observe(n));
    return () => {
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      container.removeEventListener("wheel", releaseInitialLock);
      container.removeEventListener("pointerdown", releaseInitialLock);
      container.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [mode, loading, payload, pages, chapterId, recordChapterOpenedOnce]);

  // 条漫宽度变化时在绘制前同帧精准还原视口中心分镜位置，彻底零闪烁零跳页
  useLayoutEffect(() => {
    if (mode !== "webtoon") {
      webtoonPendingAnchorRef.current = null;
      return;
    }
    const anchor = webtoonPendingAnchorRef.current;
    const container = webtoonContainerRef.current;
    if (!anchor || !container) return;
    webtoonPendingAnchorRef.current = null;

    const node = container.querySelector<HTMLElement>(
      `[data-page-index="${anchor.pageIndex}"]`,
    );
    if (!node) return;

    const cRect = container.getBoundingClientRect();
    const nRect = node.getBoundingClientRect();
    const viewportCenterY = cRect.top + container.clientHeight / 2;
    const desiredPointY = nRect.top + nRect.height * anchor.ratio;
    const delta = desiredPointY - viewportCenterY;
    if (Math.abs(delta) > 0.5) {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const nextTop = Math.max(0, Math.min(maxTop, container.scrollTop + delta));
      container.scrollTop = nextTop;
      webtoonHudScrollOriginRef.current = nextTop;
    }
  }, [webtoonWidthPct, mode]);

  const applyWebtoonWidthPct = useCallback(
    (nextPct: number, withBadge = false) => {
      const clamped = Math.max(
        MIN_WEBTOON_WIDTH_PCT,
        Math.min(MAX_WEBTOON_WIDTH_PCT, Math.round(nextPct)),
      );
      const container = webtoonContainerRef.current;
      if (container && mode === "webtoon") {
        const cRect = container.getBoundingClientRect();
        const viewportCenterY = cRect.top + container.clientHeight / 2;
        const nodes = container.querySelectorAll<HTMLElement>("[data-page-index]");
        let bestNode: HTMLElement | null = null;
        let bestDist = Infinity;
        for (const node of nodes) {
          const r = node.getBoundingClientRect();
          if (r.top <= viewportCenterY && r.bottom >= viewportCenterY) {
            bestNode = node;
            break;
          }
          const dist = Math.min(
            Math.abs(r.top - viewportCenterY),
            Math.abs(r.bottom - viewportCenterY),
          );
          if (dist < bestDist) {
            bestDist = dist;
            bestNode = node;
          }
        }
        if (bestNode) {
          const idx = Number(bestNode.dataset.pageIndex);
          const r = bestNode.getBoundingClientRect();
          if (!Number.isNaN(idx) && r.height > 0) {
            webtoonPendingAnchorRef.current = {
              pageIndex: idx,
              ratio: Math.max(
                0,
                Math.min(1, (viewportCenterY - r.top) / r.height),
              ),
            };
          }
        }
      }
      setWebtoonWidthPct(clamped);
      try {
        localStorage.setItem(WEBTOON_WIDTH_PCT_STORAGE_KEY, String(clamped));
      } catch {
        // 忽略
      }
      if (withBadge) {
        showZoomBadge(`宽 ${clamped}%`);
      }
    },
    [mode, showZoomBadge],
  );

  const jumpToPageByUser = useCallback(
    (targetPageIndex: number) => {
      if (pages.length === 0) return;
      const clamped = Math.max(0, Math.min(pages.length - 1, targetPageIndex));
      webtoonSuppressObserverRef.current = false;
      stopWebtoonMotion(true);
      readingSessionRef.current?.markUserInteraction(clamped);
      if (payload) recordChapterOpenedOnce(payload.chapter.id);
      setCurrentPage(clamped);
      restoreToBaseScale();
      if (mode === "webtoon" && webtoonContainerRef.current) {
        const target = webtoonContainerRef.current.querySelector(
          `[data-page-index="${clamped}"]`,
        );
        target?.scrollIntoView({ behavior: "smooth" });
      }
    },
    [
      pages.length,
      mode,
      restoreToBaseScale,
      stopWebtoonMotion,
      payload,
      recordChapterOpenedOnce,
    ],
  );

  const countSkippedReadBetween = useCallback(
    (fromId: number, toId: number, dir: "forward" | "backward"): number => {
      if (!skipRead || workChapters.length <= 1) return 0;
      const fromIdx = workChapters.findIndex((c) => c.id === fromId);
      const toIdx = workChapters.findIndex((c) => c.id === toId);
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return 0;
      let skipped = 0;
      if (dir === "forward") {
        let i = (fromIdx + 1) % workChapters.length;
        while (i !== toIdx) {
          if (workChapters[i]?.is_read) skipped++;
          i = (i + 1) % workChapters.length;
        }
      } else {
        let i = (fromIdx - 1 + workChapters.length) % workChapters.length;
        while (i !== toIdx) {
          if (workChapters[i]?.is_read) skipped++;
          i = (i - 1 + workChapters.length) % workChapters.length;
        }
      }
      return skipped;
    },
    [skipRead, workChapters],
  );

  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const [showInitialLoadingHint, setShowInitialLoadingHint] = useState(false);

  useEffect(() => {
    if (!loading || payload) {
      setShowInitialLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => setShowInitialLoadingHint(true), 180);
    return () => window.clearTimeout(timer);
  }, [loading, payload]);

  const waitNextPaint = () =>
    new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => resolve());
      });
    });

  const handleCloseSafely = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    const wid = payload?.chapter.work_id;
    const lastPos: RandomHistoryEntry | undefined =
      wid !== undefined && !loadingRef.current && payload?.chapter.id === chapterId
        ? {
            workId: wid,
            chapterId,
            pageIndex: latestReportedPageRef.current,
          }
        : undefined;
    const fadeDelay = window.matchMedia("(prefers-reduced-motion: reduce)")
      .matches
      ? 0
      : 145;

    void (async () => {
      try {
        // 先在阅读器仍 100% 不透明覆盖时落盘进度并备齐底层目标页（避免露出旧作者/历史页中间态）
        await Promise.all([
          flushExitProgress(),
          Promise.resolve(onPrepareClose?.(wid, lastPos)).catch(() => {}),
        ]);
        if (fadeDelay > 0) {
          await waitNextPaint();
          setClosing(true);
          await new Promise<void>((resolve) =>
            window.setTimeout(resolve, fadeDelay),
          );
        }
      } finally {
        onClose(wid, lastPos);
      }
    })();
  }, [chapterId, flushExitProgress, onClose, onPrepareClose, payload]);

  const handleOpenWorkDetailSafely = useCallback(() => {
    if (!payload || closingRef.current) return;
    closingRef.current = true;
    const wid = payload.chapter.work_id;
    const lastPos: RandomHistoryEntry | undefined =
      !loadingRef.current && payload.chapter.id === chapterId
        ? {
            workId: wid,
            chapterId,
            pageIndex: latestReportedPageRef.current,
          }
        : undefined;
    const fadeDelay = window.matchMedia("(prefers-reduced-motion: reduce)")
      .matches
      ? 0
      : 145;

    void (async () => {
      try {
        // 先在阅读器背后预取详情数据并挂好目标详情页，等底层首帧绘完再淡出揭幕（零历史中间态、零空白帧）
        await Promise.all([
          flushExitProgress(),
          Promise.resolve(onPrepareWorkDetail?.(wid, lastPos)).catch(() => {}),
        ]);
        if (fadeDelay > 0) {
          await waitNextPaint();
          setClosing(true);
          await new Promise<void>((resolve) =>
            window.setTimeout(resolve, fadeDelay),
          );
        }
      } finally {
        onOpenWorkDetail(wid, lastPos);
      }
    })();
  }, [
    chapterId,
    payload,
    flushExitProgress,
    onOpenWorkDetail,
    onPrepareWorkDetail,
  ]);

  const handleSwitchEpisode = useCallback(
    (
      target: ChapterItem,
      entryDir: ChapterEntryDirection = "direct",
      overrideInitialPage?: number,
    ) => {
      if (target.id === chapterId) {
        setEpisodesOpen(false);
        return;
      }
      if (episodeSwitchingRef.current) return;
      episodeSwitchingRef.current = true;
      const departingPos: RandomHistoryEntry | undefined =
        payload && !loadingRef.current && payload.chapter.id === chapterId
          ? {
              workId: payload.chapter.work_id,
              chapterId,
              pageIndex: latestReportedPageRef.current,
            }
          : undefined;
      setEpisodesOpen(false);
      void flushExitProgress().finally(() => {
        onSelectChapter(
          target.id,
          overrideInitialPage,
          entryDir,
          departingPos,
        );
      });
    },
    [chapterId, flushExitProgress, onSelectChapter, payload],
  );

  const handleGoNextEpisode = useCallback(
    (fromBoundary = false) => {
      if (nextEpisode) {
        const skipped = countSkippedReadBetween(
          chapterId,
          nextEpisode.id,
          "forward",
        );
        const prefixParts: string[] = [];
        if (skipped > 0) prefixParts.push(`已跳过 ${skipped} 篇已读`);
        pendingEpisodeToastRef.current = {
          chapterId: nextEpisode.id,
          prefixParts,
          fallbackLabel: fromBoundary
            ? `下一篇：${nextEpisode.display_title}`
            : undefined,
        };
        handleSwitchEpisode(
          nextEpisode,
          fromBoundary ? "forward" : "direct",
        );
        return;
      }
      // 对齐 Mihon #137：本地多篇合集最后一篇向后默认回环至首篇（遵循跳过已读）
      if (navigableChapters.length > 1) {
        const first = navigableChapters[0];
        if (first && first.id !== chapterId) {
          pendingEpisodeToastRef.current = {
            chapterId: first.id,
            prefixParts: [skipRead ? "已循环至首篇未读" : "已循环至首篇"],
          };
          handleSwitchEpisode(first, fromBoundary ? "forward" : "direct");
          return;
        }
      }
      if (skipRead && workChapters.length > 1) {
        setHudVisible(true);
        showToast("本合集已全部读完");
      } else {
        setHudVisible(true);
        showToast("已是最后一篇");
      }
    },
    [
      nextEpisode,
      navigableChapters,
      workChapters.length,
      skipRead,
      chapterId,
      countSkippedReadBetween,
      handleSwitchEpisode,
      showToast,
    ],
  );

  const handleGoPrevEpisode = useCallback(
    (fromBoundary = false) => {
      if (prevEpisode) {
        const skipped = countSkippedReadBetween(
          chapterId,
          prevEpisode.id,
          "backward",
        );
        const prefixParts: string[] = [];
        if (skipped > 0) prefixParts.push(`已跳过 ${skipped} 篇已读`);
        pendingEpisodeToastRef.current = {
          chapterId: prevEpisode.id,
          prefixParts,
          fallbackLabel: fromBoundary
            ? `上一篇：${prevEpisode.display_title}`
            : undefined,
        };
        // 统一衔尾蛇跨篇手感：向前跨篇一律落到第 1 页（有中途进度则由加载后的最新状态续读），不落末页避免剧透
        handleSwitchEpisode(prevEpisode, "direct");
        return;
      }
      if (navigableChapters.length > 1) {
        const last = navigableChapters[navigableChapters.length - 1];
        if (last && last.id !== chapterId) {
          pendingEpisodeToastRef.current = {
            chapterId: last.id,
            prefixParts: [skipRead ? "已循环至末篇未读" : "已循环至末篇"],
          };
          handleSwitchEpisode(last, "direct");
          return;
        }
      }
      showToast("已是第一篇");
    },
    [
      prevEpisode,
      navigableChapters,
      skipRead,
      chapterId,
      countSkippedReadBetween,
      handleSwitchEpisode,
      showToast,
    ],
  );

  const stepPage = useCallback(
    (delta: number) => {
      if (pages.length === 0 || delta === 0) return;

      // 单/双页边界无缝跨篇（无过渡页，防滚轮惯性 420ms 连跳）：
      // 只有「已经处于末页/首页」时继续翻页才跨篇；一次大步跳转（Shift+→）先停在末页不跳过
      if (mode === "smart_spread") {
        if (delta > 0 && currentSpreadIndex >= spreads.length - 1) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current < 420) return;
          chapterSwitchLockRef.current = now;
          handleGoNextEpisode(true);
          return;
        }
        if (delta < 0 && currentSpreadIndex <= 0) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current < 420) return;
          chapterSwitchLockRef.current = now;
          handleGoPrevEpisode(true);
          return;
        }
      } else {
        if (delta > 0 && currentPage >= pages.length - 1) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current < 420) return;
          chapterSwitchLockRef.current = now;
          handleGoNextEpisode(true);
          return;
        }
        if (delta < 0 && currentPage <= 0) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current < 420) return;
          chapterSwitchLockRef.current = now;
          handleGoPrevEpisode(true);
          return;
        }
      }

      // 首次真实翻页自动收起上下 HUD（对标手机端 PagerViewer 沉浸手感）
      setHudVisible(false);
      if (payload) recordChapterOpenedOnce(payload.chapter.id);
      restoreToBaseScale();

      if (mode === "smart_spread") {
        const nextIdx = Math.max(
          0,
          Math.min(spreads.length - 1, currentSpreadIndex + delta),
        );
        const targetSpread = spreads[nextIdx];
        if (targetSpread) {
          const nextPage = targetSpread.pages[0];
          const progressPage = progressPageForSpread(targetSpread);
          readingSessionRef.current?.markUserInteraction(progressPage);
          setCurrentPage(nextPage);
        }
      } else {
        const nextPage = Math.max(
          0,
          Math.min(pages.length - 1, currentPage + delta),
        );
        readingSessionRef.current?.markUserInteraction(nextPage);
        setCurrentPage(nextPage);
      }
    },
    [
      pages.length,
      mode,
      spreads,
      currentSpreadIndex,
      currentPage,
      restoreToBaseScale,
      payload,
      recordChapterOpenedOnce,
      handleGoNextEpisode,
      handleGoPrevEpisode,
    ],
  );

  const toggleAutoRead = useCallback(() => {
    if (autoReadActiveRef.current) {
      stopAutoRead(false);
      return;
    }
    if (!payload || pages.length === 0) return;
    setHudVisible(false);
    setSettingsOpen(false);
    setEpisodesOpen(false);
    setOverviewOpen(false);
    setContextMenu(null);
    if (zoomRef.current > 1.01) {
      restoreToBaseScale();
    }
    autoReadActiveRef.current = true;
    setAutoReadActive(true);
    if (mode === "webtoon") {
      showToast(`自动滚动 · ${autoScrollLevel} 档（Shift+Q/E 调速）`);
    } else {
      showToast(
        `自动翻页 · ${(autoPageTenths / 10).toFixed(1)} 秒（Shift+Q/E 调速）`,
      );
    }
  }, [
    payload,
    pages.length,
    mode,
    autoScrollLevel,
    autoPageTenths,
    restoreToBaseScale,
    stopAutoRead,
    showToast,
  ]);

  const advanceAutoPage = useCallback(() => {
    if (pages.length === 0) return;
    if (mode === "smart_spread") {
      if (currentSpreadIndex >= spreads.length - 1) {
        if (nextEpisode) {
          pendingEpisodeToastRef.current = {
            chapterId: nextEpisode.id,
            prefixParts: [],
            fallbackLabel: `下一篇：${nextEpisode.display_title}`,
          };
          handleSwitchEpisode(nextEpisode, "forward");
        } else {
          stopAutoRead(true);
          showToast("已读完本作品");
        }
        return;
      }
      if (payload) recordChapterOpenedOnce(payload.chapter.id);
      const targetSpread = spreads[currentSpreadIndex + 1];
      if (targetSpread) {
        const nextPage = targetSpread.pages[0];
        const progressPage = progressPageForSpread(targetSpread);
        readingSessionRef.current?.markUserInteraction(progressPage);
        setCurrentPage(nextPage);
      }
      return;
    }

    if (currentPage >= pages.length - 1) {
      if (nextEpisode) {
        pendingEpisodeToastRef.current = {
          chapterId: nextEpisode.id,
          prefixParts: [],
          fallbackLabel: `下一篇：${nextEpisode.display_title}`,
        };
        handleSwitchEpisode(nextEpisode, "forward");
      } else {
        stopAutoRead(true);
        showToast("已读完本作品");
      }
      return;
    }
    if (payload) recordChapterOpenedOnce(payload.chapter.id);
    const nextPage = currentPage + 1;
    readingSessionRef.current?.markUserInteraction(nextPage);
    setCurrentPage(nextPage);
  }, [
    pages.length,
    mode,
    currentSpreadIndex,
    spreads,
    currentPage,
    nextEpisode,
    payload,
    recordChapterOpenedOnce,
    handleSwitchEpisode,
    stopAutoRead,
    showToast,
  ]);

  // 自动阅读安全围栏：切后台 / 失焦 / 打开浮层或放大图片时立即「一碰即停」
  useEffect(() => {
    if (!autoReadActive) return;
    if (
      overviewOpen ||
      episodesOpen ||
      settingsOpen ||
      listPickerOpen ||
      contextMenu !== null ||
      zoom > 1.01
    ) {
      stopAutoRead(true);
    }
  }, [
    autoReadActive,
    overviewOpen,
    episodesOpen,
    settingsOpen,
    listPickerOpen,
    contextMenu,
    zoom,
    stopAutoRead,
  ]);

  useEffect(() => {
    if (!autoReadActive) return;
    const onHide = () => {
      if (document.visibilityState === "hidden") stopAutoRead(true);
    };
    const onBlur = () => stopAutoRead(true);
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("blur", onBlur);
    };
  }, [autoReadActive, stopAutoRead]);

  // 自动阅读主驱动引擎：翻页模式 rAF 驱动顶边 2px 倒计时丝线；条漫模式 rAF 亚像素匀速滚动
  useEffect(() => {
    if (!autoReadActive || loading || !payload || pages.length === 0) {
      if (autoPageBarRef.current) {
        autoPageBarRef.current.style.transform = "scaleX(0)";
      }
      return;
    }

    if (mode === "webtoon") {
      let rafId = 0;
      let lastTs = performance.now();
      let subpixel = 0;
      let bottomHoldStart: number | null = null;
      const pxPerSec =
        AUTO_SCROLL_PX_PER_SEC[
          Math.max(0, Math.min(AUTO_SCROLL_PX_PER_SEC.length - 1, autoScrollLevel - 1))
        ];

      const tick = (now: number) => {
        if (!autoReadActiveRef.current) return;
        const dt = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
        lastTs = now;
        const el = webtoonContainerRef.current;
        if (el) {
          webtoonSuppressObserverRef.current = false;
          const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
          if (el.scrollTop >= maxTop - 2) {
            if (bottomHoldStart === null) {
              bottomHoldStart = now;
            } else if (now - bottomHoldStart >= 650) {
              if (nextEpisode) {
                pendingEpisodeToastRef.current = {
                  chapterId: nextEpisode.id,
                  prefixParts: [],
                  fallbackLabel: `下一篇：${nextEpisode.display_title}`,
                };
                handleSwitchEpisode(nextEpisode, "forward");
              } else {
                stopAutoRead(true);
                showToast("已读完本作品");
              }
              return;
            }
          } else {
            bottomHoldStart = null;
            subpixel += pxPerSec * dt;
            const stepPx = Math.floor(subpixel);
            if (stepPx >= 1) {
              subpixel -= stepPx;
              el.scrollTop = Math.min(maxTop, el.scrollTop + stepPx);
            }
          }
        }
        rafId = window.requestAnimationFrame(tick);
      };

      rafId = window.requestAnimationFrame(tick);
      return () => {
        window.cancelAnimationFrame(rafId);
      };
    }

    // 单页 / 智能双页模式：rAF 丝滑推进顶边 2px 倒计时丝线（零 React 重渲染）
    let rafId = 0;
    const durationMs = autoPageTenths * 100;
    const startTs = performance.now();

    const tick = (now: number) => {
      if (!autoReadActiveRef.current) return;
      const ratio = Math.min(1, Math.max(0, (now - startTs) / durationMs));
      if (autoPageBarRef.current) {
        autoPageBarRef.current.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
      if (ratio >= 1) {
        if (autoPageBarRef.current) {
          autoPageBarRef.current.style.transform = "scaleX(0)";
        }
        advanceAutoPage();
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
      if (autoPageBarRef.current) {
        autoPageBarRef.current.style.transform = "scaleX(0)";
      }
    };
  }, [
    autoReadActive,
    loading,
    payload,
    pages.length,
    mode,
    autoScrollLevel,
    autoPageTenths,
    currentPage,
    currentSpreadIndex,
    nextEpisode,
    advanceAutoPage,
    handleSwitchEpisode,
    stopAutoRead,
    showToast,
  ]);

  const handleTriggerRandom = useCallback(
    (pool: RandomPoolKind) => {
      stopAutoRead(true);
      if (
        !payload ||
        loadingRef.current ||
        payload.chapter.id !== chapterId ||
        episodeSwitchingRef.current
      ) {
        return;
      }
      episodeSwitchingRef.current = true;
      const wid = payload.chapter.work_id;
      const cid = payload.chapter.id;
      const page = latestReportedPageRef.current;
      void flushExitProgress().finally(() => {
        void Promise.resolve(onRandomNext(pool, wid, cid, page))
          .then((switched) => {
            if (switched === false && activeChapterIdRef.current === cid) {
              episodeSwitchingRef.current = false;
            }
          })
          .catch(() => {
            if (activeChapterIdRef.current === cid) {
              episodeSwitchingRef.current = false;
            }
          });
      });
    },
    [chapterId, payload, flushExitProgress, onRandomNext, stopAutoRead],
  );

  const handleTriggerRandomBack = useCallback(() => {
    if (episodeSwitchingRef.current) return;
    episodeSwitchingRef.current = true;
    const cid = activeChapterIdRef.current;
    void flushExitProgress().finally(() => {
      const switched = onRandomBack();
      if (switched === false && activeChapterIdRef.current === cid) {
        episodeSwitchingRef.current = false;
      }
    });
  }, [flushExitProgress, onRandomBack]);

  const updateMode = useCallback(
    (next: ReadingMode) => {
      setMode(next);
      restoreToBaseScale();
      stopWebtoonMotion(true);
      if (payload) {
        const workId = payload.chapter.work_id;
        pendingModePatchRef.current = { workId, mode: next };
        if (modePatchTimerRef.current !== null) {
          window.clearTimeout(modePatchTimerRef.current);
        }
        modePatchTimerRef.current = window.setTimeout(() => {
          modePatchTimerRef.current = null;
          const pending = pendingModePatchRef.current;
          if (!pending) return;
          pendingModePatchRef.current = null;
          void patchWork(pending.workId, { reading_mode: pending.mode }).catch(
            () => {},
          );
        }, 180);
      }
    },
    [payload, restoreToBaseScale, stopWebtoonMotion],
  );

  const cycleMode = useCallback(() => {
    const order: ReadingMode[] = ["smart_spread", "single", "webtoon"];
    const next = order[(order.indexOf(mode) + 1) % order.length];
    updateMode(next);
    showToast(
      next === "smart_spread" ? "双页" : next === "single" ? "单页" : "条漫",
    );
  }, [mode, updateMode, showToast]);

  const toggleSpreadOffset = useCallback(() => {
    const next = spreadOffset === 1 ? 0 : 1;
    setSpreadOffset(next);
    if (payload) {
      void patchWork(payload.chapter.work_id, { spread_offset: next });
    }
    showToast(next === 1 ? "封面单页" : "首图配对");
  }, [spreadOffset, payload, showToast]);

  const updateDirection = useCallback((next: ReadingDirection) => {
    setDirection(next);
    try {
      localStorage.setItem(DIRECTION_STORAGE_KEY, next);
    } catch {
      // 忽略
    }
  }, []);

  const updateSpreadGap = (next: SpreadGapPx) => {
    setSpreadGapPx(next);
    try {
      localStorage.setItem(GAP_STORAGE_KEY, String(next));
    } catch {
      // 忽略
    }
  };

  const handleToggleFullscreen = useCallback(async () => {
    try {
      const next = await toggleAppFullscreen();
      setIsFullscreen(next);
      window.dispatchEvent(
        new CustomEvent<boolean>("mienna:fullscreen-changed", {
          detail: next,
        }),
      );
    } catch {
      // 忽略
    }
  }, []);

  // 挂载时读取窗口真实全屏态，并同步全局快捷键（F / \ / F11 / Num*）切换后的全屏状态
  useEffect(() => {
    let cancelled = false;
    void isAppFullscreen()
      .then((fs) => {
        if (!cancelled) setIsFullscreen(fs);
      })
      .catch(() => {});
    const onFsChanged = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      if (typeof detail === "boolean") {
        setIsFullscreen(detail);
      }
    };
    window.addEventListener("mienna:fullscreen-changed", onFsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener("mienna:fullscreen-changed", onFsChanged);
    };
  }, []);

  const handleToggleEpisodesOrHud = useCallback(() => {
    if (workChapters.length > 1) {
      setOverviewOpen(false);
      setSettingsOpen(false);
      setEpisodesOpen((v) => !v);
    } else {
      setHudVisible((v) => !v);
    }
  }, [workChapters.length]);

  // 选集抽屉单手键盘导航（WASD / 方向键 / Num8426 + Space/Enter/Num5 确认切集）
  useKeyboardGridNav({
    containerRef: episodesScrollRef,
    itemCount: drawerChapters.length,
    shortcuts,
    disabled: !episodesOpen || !payload || listPickerOpen,
    layout: "list",
    initialIndex: Math.max(
      0,
      drawerChapters.findIndex((c) => c.id === chapterId),
    ),
    initiallyActive: true,
    resetKey: episodesOpen
      ? `ep-${chapterId}-${episodesUnreadOnly ? "u" : "a"}`
      : "ep-closed",
    onConfirm: (idx) => {
      const ch = drawerChapters[idx];
      if (ch) handleSwitchEpisode(ch);
    },
  });

  // 缩略页总览单手键盘导航（WASD / 方向键 / Num8426 + Space/Enter/Num5 跳页或勾选）
  useKeyboardGridNav({
    containerRef: overviewScrollRef,
    itemCount: pages.length,
    shortcuts,
    disabled: !overviewOpen || !payload || pages.length === 0 || listPickerOpen,
    layout: "grid",
    initialIndex: currentPage,
    initiallyActive: true,
    resetKey: overviewOpen ? `ov-${chapterId}` : "ov-closed",
    onConfirm: (idx) => {
      const p = pages[idx];
      if (!p) return;
      if (!overviewSelectMode) {
        jumpToPageByUser(p.index);
        setOverviewOpen(false);
      } else {
        overviewAnchorRef.current = p.index;
        setOverviewSelectedEntries((prev) => {
          const next = new Set(prev);
          if (next.has(p.entry_name)) next.delete(p.entry_name);
          else next.add(p.entry_name);
          return next;
        });
      }
    },
  });

  const handleToggleGoodDoujin = useCallback(async () => {
    if (!payload) return;
    const next = !isGoodDoujin;
    setIsGoodDoujin(next);
    try {
      const updated = await setChapterGoodDoujin(payload.chapter.id, next);
      patchPreloadedChapterMeta(updated);
      setWorkChapters((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      showToast(next ? "已加入珍藏" : "已移出珍藏");
    } catch {
      setIsGoodDoujin(!next);
    }
  }, [payload, isGoodDoujin, showToast]);

  const applyCanvasWheelZoom = useCallback(
    (deltaY: number, clientX: number, clientY: number) => {
      const prevZoom = zoomRef.current;
      const zoomingIn = deltaY < 0;
      let rawNext: number;
      if (zoomingIn) {
        if (prevZoom < 1) {
          rawNext = prevZoom + 0.05;
          if (rawNext > 1) rawNext = 1;
        } else {
          rawNext = prevZoom + 0.15;
        }
      } else {
        if (prevZoom > 1) {
          rawNext = prevZoom - 0.15;
          if (rawNext < 1) rawNext = 1;
        } else {
          rawNext = prevZoom - 0.05;
        }
      }
      const nextZoom = Math.max(0.5, Math.min(4, Number(rawNext.toFixed(2))));

      if (Math.abs(nextZoom - prevZoom) < 0.001) {
        showZoomBadge(`${Math.round(nextZoom * 100)}%`);
        return;
      }

      let nextPan = { x: 0, y: 0 };
      if (nextZoom > 1.01) {
        const rect = viewportRef.current?.getBoundingClientRect();
        const centerX = rect ? rect.left + rect.width / 2 : window.innerWidth / 2;
        const centerY = rect ? rect.top + rect.height / 2 : window.innerHeight / 2;
        const cx = clientX - centerX;
        const cy = clientY - centerY;
        const prevPan = panRef.current;
        const localX = (cx - prevPan.x) / prevZoom;
        const localY = (cy - prevPan.y) / prevZoom;
        nextPan = clampPan(
          cx - localX * nextZoom,
          cy - localY * nextZoom,
          nextZoom,
        );
      }

      zoomRef.current = nextZoom;
      setZoom(nextZoom);
      panRef.current = nextPan;
      setPan(nextPan);

      if (baseScaleCommitTimerRef.current !== null) {
        window.clearTimeout(baseScaleCommitTimerRef.current);
        baseScaleCommitTimerRef.current = null;
      }
      // 停留在 ≤100% 时短防抖落盘为基础画幅，连滚冲过 100% 临时放大不会覆盖原有基础画幅
      if (nextZoom <= 1.001) {
        baseScaleCommitTimerRef.current = window.setTimeout(() => {
          baseScaleCommitTimerRef.current = null;
          if (zoomRef.current <= 1.001) {
            commitBaseScale(zoomRef.current);
          }
        }, 450);
      }

      showZoomBadge(`${Math.round(nextZoom * 100)}%`);
    },
    [clampPan, commitBaseScale, showZoomBadge],
  );

  // 启动条漫 60/120fps rAF 物理滚动引擎（消除原生 smooth 打断卡顿与连发延迟）
  const ensureWebtoonRaf = useCallback(() => {
    const phys = webtoonPhysRef.current;
    if (phys.rafId !== null) return;

    const tick = (now: number) => {
      const el = webtoonContainerRef.current;
      if (!el || mode !== "webtoon") {
        phys.rafId = null;
        phys.lastTs = 0;
        return;
      }

      const dt =
        phys.lastTs > 0
          ? Math.min(0.05, Math.max(0.001, (now - phys.lastTs) / 1000))
          : 1 / 60;
      phys.lastTs = now;

      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      let keepRunning = false;

      // 1. 持续按住超过阈值无缝进入恒速巡航滚动
      if (
        phys.holdDir !== 0 &&
        !phys.isCruising &&
        now - phys.holdStartedAt >= WEBTOON_HOLD_CRUISE_DELAY_MS
      ) {
        phys.isCruising = true;
        phys.animTargetTop = null;
      }

      if (phys.isCruising && phys.holdDir !== 0) {
        const targetSpeed =
          el.clientHeight * (phys.shiftHeld ? 3.0 : 1.5) * phys.holdDir;
        const accelFactor = 1 - Math.exp(-dt * 18);
        phys.velocity += (targetSpeed - phys.velocity) * accelFactor;
        const nextTop = el.scrollTop + phys.velocity * dt;

        if (phys.holdDir > 0 && nextTop >= maxTop - 0.5) {
          el.scrollTop = maxTop;
          phys.velocity = 0;
          phys.boundaryBlockedDir = 1;
        } else if (phys.holdDir < 0 && nextTop <= 0.5) {
          el.scrollTop = 0;
          phys.velocity = 0;
          phys.boundaryBlockedDir = -1;
        } else {
          el.scrollTop = nextTop;
        }
        keepRunning = true;
      } else if (phys.animTargetTop !== null) {
        // 2. 短按微调（25% 屏）或左右键翻屏（85% 屏），可连按叠加目标平滑到位
        const clampedTarget = Math.max(0, Math.min(maxTop, phys.animTargetTop));
        const diff = clampedTarget - el.scrollTop;
        if (Math.abs(diff) <= 1) {
          el.scrollTop = clampedTarget;
          phys.animTargetTop = null;
        } else {
          const step = diff * (1 - Math.exp(-dt * 16));
          el.scrollTop = el.scrollTop + step;
          keepRunning = true;
        }
        if (phys.holdDir !== 0) {
          keepRunning = true;
        }
      } else if (Math.abs(phys.velocity) > 12) {
        // 3. 松手极短柔和刹停（~120ms）
        phys.velocity *= Math.exp(-dt * 18);
        const nextTop = el.scrollTop + phys.velocity * dt;
        if (nextTop <= 0.5) {
          el.scrollTop = 0;
          phys.velocity = 0;
        } else if (nextTop >= maxTop - 0.5) {
          el.scrollTop = maxTop;
          phys.velocity = 0;
        } else {
          el.scrollTop = nextTop;
          keepRunning = true;
        }
      } else {
        phys.velocity = 0;
        if (phys.holdDir !== 0) {
          keepRunning = true;
        }
      }

      if (keepRunning) {
        phys.rafId = window.requestAnimationFrame(tick);
      } else {
        phys.rafId = null;
        phys.lastTs = 0;
      }
    };

    phys.lastTs = 0;
    phys.rafId = window.requestAnimationFrame(tick);
  }, [mode]);

  // 窗口尺寸变化或全屏切换时重新钳制平移边界，防止放大态画布偏出视口
  useEffect(() => {
    const onResize = () => {
      if (zoomRef.current <= 1.01) return;
      const clamped = clampPan(
        panRef.current.x,
        panRef.current.y,
        zoomRef.current,
      );
      if (clamped.x !== panRef.current.x || clamped.y !== panRef.current.y) {
        panRef.current = clamped;
        setPan(clamped);
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampPan]);

  // 阻止阅读器内 Ctrl+滚轮触发 WebView 浏览器原生页面缩放
  useEffect(() => {
    const preventBrowserZoom = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    };
    window.addEventListener("wheel", preventBrowserZoom, { passive: false });
    return () => {
      window.removeEventListener("wheel", preventBrowserZoom);
    };
  }, []);

  // 打开抽屉/弹窗或切换模式时停止条漫键盘惯性，彻底防粘键
  useEffect(() => {
    if (
      mode !== "webtoon" ||
      overviewOpen ||
      episodesOpen ||
      settingsOpen ||
      listPickerOpen
    ) {
      stopWebtoonMotion(true);
    }
  }, [
    mode,
    overviewOpen,
    episodesOpen,
    settingsOpen,
    listPickerOpen,
    stopWebtoonMotion,
  ]);

  // 窗口失焦或标签隐藏时清理条漫键盘持键态
  useEffect(() => {
    const onReleaseAll = () => stopWebtoonMotion(true);
    const onVisChange = () => {
      if (document.visibilityState === "hidden") stopWebtoonMotion(true);
    };
    window.addEventListener("blur", onReleaseAll);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("blur", onReleaseAll);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [stopWebtoonMotion]);

  // 监听 keyup 同步条漫连续滚动松手刹停与 Shift 加速切换
  useEffect(() => {
    const onKeyUp = (e: KeyboardEvent) => {
      const phys = webtoonPhysRef.current;
      if (e.key === "Shift") {
        phys.shiftHeld = false;
        return;
      }
      if (!phys.holdKeys.has(e.code)) return;
      phys.holdKeys.delete(e.code);

      if (phys.holdKeys.size === 0) {
        phys.holdDir = 0;
        phys.isCruising = false;
        phys.boundaryBlockedDir = 0;
      } else {
        // 若还按着另一方向键，切回该方向继续
        let lastDir: -1 | 1 = 1;
        for (const d of phys.holdKeys.values()) lastDir = d;
        phys.holdDir = lastDir;
        phys.boundaryBlockedDir = 0;
      }
    };

    window.addEventListener("keyup", onKeyUp);
    return () => window.removeEventListener("keyup", onKeyUp);
  }, []);

  // 三态同构键盘快捷键（左手热区 / 右手主区 / 小键盘同时生效、零冲突）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (closingRef.current || isEditableElement(e.target)) {
        return;
      }

      // 1. 高频返回 / 逐层退出（Tab / Backspace / Num0 永不退全屏；仅 Esc 可在无浮层时退出全屏）
      const isEscape = e.key === "Escape";
      const isGoBack = matchesShortcut(e, shortcuts.goBack);
      if (isEscape || isGoBack) {
        e.preventDefault();
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        if (overviewOpen) {
          if (overviewSelectMode) {
            setOverviewSelectMode(false);
            setOverviewSelectedEntries(new Set());
            overviewAnchorRef.current = null;
          } else {
            setOverviewOpen(false);
          }
          return;
        }
        if (episodesOpen) {
          setEpisodesOpen(false);
          return;
        }
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (listPickerOpen) {
          setListPickerOpen(false);
          return;
        }
        if (isEscape && remoteProgressPrompt) {
          handleKeepCurrentPage();
          return;
        }
        if (isEscape && isFullscreen) {
          void handleToggleFullscreen();
          return;
        }
        handleCloseSafely();
        return;
      }

      if (listPickerOpen) return;

      // 实时同步 Shift 按下态供条漫巡航加速使用
      if (e.key === "Shift") {
        webtoonPhysRef.current.shiftHeld = true;
        return;
      }

      // 2. 全模式稳定肩键：上一集 / 下一集（Q/E、[/]、Num7/Num9）
      if (matchesShortcut(e, shortcuts.prevEpisode)) {
        e.preventDefault();
        stopAutoRead(false);
        handleGoPrevEpisode();
        return;
      }
      if (matchesShortcut(e, shortcuts.nextEpisode)) {
        e.preventDefault();
        stopAutoRead(false);
        handleGoNextEpisode();
        return;
      }

      // 4. 随机三连（Z X C ↔ , . / ↔ Num1 Num3 Num.）+ 同作者内随机（Shift+Z / Shift+,）
      if (matchesShortcut(e, shortcuts.randomInWork)) {
        e.preventDefault();
        handleTriggerRandom("in_work");
        return;
      }
      if (matchesShortcut(e, shortcuts.randomFiltered)) {
        e.preventDefault();
        handleTriggerRandom("filtered");
        return;
      }
      if (matchesShortcut(e, shortcuts.randomGoodDoujin)) {
        e.preventDefault();
        handleTriggerRandom("good_doujin");
        return;
      }
      if (
        matchesShortcut(e, shortcuts.randomBack) ||
        (e.key === "R" && e.shiftKey)
      ) {
        e.preventDefault();
        if (canStepBackRandom) {
          handleTriggerRandomBack();
        } else {
          showToast("已是本轮最早阅读记录");
        }
        return;
      }

      // 5. 收藏、清单与阅读工具快捷键
      if (matchesShortcut(e, shortcuts.toggleAutoRead)) {
        e.preventDefault();
        if (e.repeat) return;
        toggleAutoRead();
        return;
      }
      // 自动阅读期间支持 Shift+Q 减慢 / Shift+E 加快（不触发一碰即停）
      if (
        autoReadActiveRef.current &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.code === "KeyQ" || e.code === "KeyE")
      ) {
        e.preventDefault();
        adjustAutoReadSpeed(e.code === "KeyE" ? 1 : -1);
        return;
      }
      if (
        !overviewOpen &&
        !episodesOpen &&
        !settingsOpen &&
        matchesContextMenuShortcut(e, shortcuts)
      ) {
        const targetPage = pages[currentPage];
        if (targetPage) {
          e.preventDefault();
          stopAutoRead(true);
          setContextMenu({
            x: Math.round(window.innerWidth * 0.54),
            y: Math.round(window.innerHeight * 0.36),
            visibleIndex: targetPage.index,
            backendIndex: targetPage.backendIndex,
            entryName: targetPage.entry_name,
          });
        }
        return;
      }
      if (matchesShortcut(e, shortcuts.toggleGoodDoujin)) {
        e.preventDefault();
        void handleToggleGoodDoujin();
        return;
      }
      if (matchesShortcut(e, shortcuts.toggleFlag)) {
        e.preventDefault();
        setSettingsOpen(false);
        setListPickerOpen(true);
        return;
      }
      if (matchesShortcut(e, shortcuts.toggleOverview)) {
        e.preventDefault();
        setEpisodesOpen(false);
        setSettingsOpen(false);
        setOverviewOpen((v) => !v);
        return;
      }
      if (matchesShortcut(e, shortcuts.toggleHud)) {
        e.preventDefault();
        setHudVisible((v) => !v);
        return;
      }
      if (matchesShortcut(e, shortcuts.toggleOffset)) {
        e.preventDefault();
        if (e.repeat) return;
        toggleSpreadOffset();
        return;
      }
      if (matchesShortcut(e, shortcuts.cycleMode)) {
        e.preventDefault();
        if (e.repeat) return;
        cycleMode();
        return;
      }

      // 选集/缩略页/设置打开时，方向键与确认键交给对应列表导航 Hook 处理
      if (overviewOpen || episodesOpen || settingsOpen) {
        return;
      }

      // 6. 阅读正文确认键（Space / Enter / Num5）：打开/关闭选集抽屉（单篇时切换 HUD）
      if (matchesShortcut(e, shortcuts.confirm)) {
        e.preventDefault();
        handleToggleEpisodesOrHud();
        return;
      }

      // 7. 阅读正文十字键（WASD / ↑←↓→ / Num8426；按住 Shift 加速）
      const navDir = resolveNavDirection(e);
      if (!navDir) return;
      e.preventDefault();
      stopAutoRead(false);

      if (mode === "webtoon") {
        const el = webtoonContainerRef.current;
        if (!el) return;
        webtoonSuppressObserverRef.current = false;
        const phys = webtoonPhysRef.current;
        phys.shiftHeld = e.shiftKey;

        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const atBottom = el.scrollTop >= maxTop - 16;
        const atTop = el.scrollTop <= 12;

        // 上/下键：短按微调 25% 屏，按住无缝切入 60/120fps 恒速巡航（防冲破边界）
        if (navDir === "down" || navDir === "up") {
          const dir: -1 | 1 = navDir === "down" ? 1 : -1;
          if (e.repeat) {
            return;
          }
          if (
            (dir === 1 && atBottom && phys.boundaryBlockedDir !== 1) ||
            (dir === -1 && atTop && phys.boundaryBlockedDir !== -1)
          ) {
            const now = performance.now();
            if (now - chapterSwitchLockRef.current >= 420) {
              chapterSwitchLockRef.current = now;
              stopWebtoonMotion(true);
              if (dir === 1) handleGoNextEpisode(true);
              else handleGoPrevEpisode(true);
            }
            return;
          }

          phys.holdKeys.set(e.code, dir);
          phys.holdDir = dir;
          phys.holdStartedAt = performance.now();
          phys.isCruising = false;
          phys.boundaryBlockedDir = 0;

          const microStep = Math.max(
            120,
            Math.round(el.clientHeight * (e.shiftKey ? 0.45 : 0.25)),
          );
          const baseTop = phys.animTargetTop ?? el.scrollTop;
          phys.animTargetTop = Math.max(
            0,
            Math.min(maxTop, baseTop + microStep * dir),
          );
          ensureWebtoonRaf();
          return;
        }

        // 左/右键：平滑整屏翻页（85% 屏高，留 15% 重叠防漏台词；连按叠加目标）
        const dir: -1 | 1 = navDir === "right" ? 1 : -1;
        if (
          !e.repeat &&
          ((dir === 1 && atBottom) || (dir === -1 && atTop))
        ) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current >= 420) {
            chapterSwitchLockRef.current = now;
            stopWebtoonMotion(true);
            if (dir === 1) handleGoNextEpisode(true);
            else handleGoPrevEpisode(true);
          }
          return;
        }
        if (e.repeat && ((dir === 1 && atBottom) || (dir === -1 && atTop))) {
          return;
        }

        const pageStep = Math.max(
          260,
          Math.round(el.clientHeight * (e.shiftKey ? 1.45 : 0.85)),
        );
        const baseTop = phys.animTargetTop ?? el.scrollTop;
        phys.animTargetTop = Math.max(
          0,
          Math.min(maxTop, baseTop + pageStep * dir),
        );
        ensureWebtoonRaf();
        return;
      }

      // 单双页（任意缩放倍率下都不锁翻页）：左/右翻页（Shift 一次跳 5 页），上/下快捷切集
      if (navDir === "left") {
        stepPage(e.shiftKey ? -5 : -1);
      } else if (navDir === "right") {
        stepPage(e.shiftKey ? 5 : 1);
      } else if (navDir === "up") {
        handleGoPrevEpisode();
      } else if (navDir === "down") {
        handleGoNextEpisode();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    shortcuts,
    contextMenu,
    overviewOpen,
    overviewSelectMode,
    episodesOpen,
    settingsOpen,
    listPickerOpen,
    remoteProgressPrompt,
    handleKeepCurrentPage,
    isFullscreen,
    mode,
    canStepBackRandom,
    stepPage,
    ensureWebtoonRaf,
    stopWebtoonMotion,
    showToast,
    handleToggleFullscreen,
    toggleSpreadOffset,
    cycleMode,
    handleGoPrevEpisode,
    handleGoNextEpisode,
    handleToggleEpisodesOrHud,
    handleToggleGoodDoujin,
    handleCloseSafely,
    handleTriggerRandom,
    handleTriggerRandomBack,
    toggleAutoRead,
    adjustAutoReadSpeed,
    stopAutoRead,
    pages,
    currentPage,
  ]);

  // 阅读器全局鼠标侧键（上一集/下一集）、中键（选集）与左右键抬起清理
  useEffect(() => {
    const onWinMouseDown = (e: MouseEvent) => {
      if (e.button === 2) {
        rightHoldRef.current = {
          down: true,
          wheelUsed: false,
          lastTriggerAt: rightHoldRef.current.lastTriggerAt,
        };
      } else if (e.button === 1) {
        // 阻止浏览器默认中键自动滚屏图标
        const target = e.target as HTMLElement | null;
        if (!target?.closest("input, textarea, select")) {
          e.preventDefault();
        }
      } else if (e.button === 3 || e.button === 4) {
        e.preventDefault();
      }
    };

    const onWinMouseUp = (e: MouseEvent) => {
      if (e.button === 2) {
        if (rightHoldRef.current.wheelUsed) {
          suppressNextContextMenuUntilRef.current = performance.now() + 320;
        }
        rightHoldRef.current.down = false;
        rightHoldRef.current.wheelUsed = false;
      } else if (e.button === 0) {
        if (dragRef.current.moved) {
          suppressNextClickUntilRef.current = performance.now() + 260;
        }
        dragRef.current.active = false;
        dragRef.current.moved = false;
        setIsDragging(false);
      } else if (e.button === 1 && !listPickerOpen && !contextMenu) {
        const target = e.target as HTMLElement | null;
        if (!target?.closest("button, input, textarea, select, a")) {
          e.preventDefault();
          handleToggleEpisodesOrHud();
        }
      } else if (
        !listPickerOpen &&
        !contextMenu &&
        !overviewOpen &&
        !episodesOpen &&
        !settingsOpen
      ) {
        if (e.button === 3) {
          e.preventDefault();
          handleGoPrevEpisode();
        } else if (e.button === 4) {
          e.preventDefault();
          handleGoNextEpisode();
        }
      }
    };

    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 1 || e.button === 3 || e.button === 4) {
        e.preventDefault();
      }
    };

    window.addEventListener("mousedown", onWinMouseDown, true);
    window.addEventListener("mouseup", onWinMouseUp, true);
    window.addEventListener("auxclick", onAuxClick, true);
    return () => {
      window.removeEventListener("mousedown", onWinMouseDown, true);
      window.removeEventListener("mouseup", onWinMouseUp, true);
      window.removeEventListener("auxclick", onAuxClick, true);
    };
  }, [
    listPickerOpen,
    contextMenu,
    overviewOpen,
    episodesOpen,
    settingsOpen,
    handleToggleEpisodesOrHud,
    handleGoPrevEpisode,
    handleGoNextEpisode,
  ]);

  const handleWheel = (e: React.WheelEvent) => {
    if (listPickerOpen) return;
    stopAutoRead(false);

    // 1. 按住右键 + 滚轮上/下 = 普通随机 / 珍藏随机（复刻手机端双向随机手势）
    if (rightHoldRef.current.down || (e.buttons & 2) !== 0) {
      e.preventDefault();
      e.stopPropagation();
      rightHoldRef.current.wheelUsed = true;
      suppressNextContextMenuUntilRef.current = performance.now() + 450;
      const now = performance.now();
      if (now - rightHoldRef.current.lastTriggerAt < 320) return;
      if (Math.abs(e.deltaY) < 8) return;
      rightHoldRef.current.lastTriggerAt = now;
      if (e.deltaY < 0) {
        handleTriggerRandom("filtered");
      } else {
        handleTriggerRandom("good_doujin");
      }
      return;
    }

    if (overviewOpen || episodesOpen) return;

    // 2. 唯一快捷缩放入口：Ctrl + 滚轮（单双页光标中心缩放；条漫调整视口宽度占比并锚定分镜）
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (Math.abs(e.deltaY) < 4) return;
      if (mode === "webtoon") {
        stopWebtoonMotion(false);
        applyWebtoonWidthPct(
          webtoonWidthPct + (e.deltaY < 0 ? 5 : -5),
          true,
        );
      } else {
        applyCanvasWheelZoom(e.deltaY, e.clientX, e.clientY);
      }
      return;
    }

    if (mode === "webtoon") {
      // 用户手动滚轮立即让出键盘惯性控制权
      stopWebtoonMotion(false);
      const el = webtoonContainerRef.current;
      if (el && Math.abs(e.deltaY) >= 18) {
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
        const atTop = el.scrollTop <= 8;
        if (e.deltaY > 0 && atBottom) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current >= 520) {
            chapterSwitchLockRef.current = now;
            handleGoNextEpisode(true);
          }
        } else if (e.deltaY < 0 && atTop) {
          const now = performance.now();
          if (now - chapterSwitchLockRef.current >= 520) {
            chapterSwitchLockRef.current = now;
            handleGoPrevEpisode(true);
          }
        }
      }
      return;
    }

    const now = performance.now();
    if (now - wheelLockRef.current < 160) return;
    if (Math.abs(e.deltaY) < 12) return;
    wheelLockRef.current = now;
    stepPage(e.deltaY > 0 ? 1 : -1);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || zoomRef.current <= 1.01) return;
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: panRef.current.x,
      originY: panRef.current.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (!dragRef.current.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      dragRef.current.moved = true;
      setIsDragging(true);
    }
    const clamped = clampPan(
      dragRef.current.originX + dx,
      dragRef.current.originY + dy,
      zoomRef.current,
    );
    panRef.current = clamped;
    setPan(clamped);
  };

  const handleMouseUp = () => {
    if (dragRef.current.moved) {
      suppressNextClickUntilRef.current = performance.now() + 260;
    }
    dragRef.current.active = false;
    dragRef.current.moved = false;
    setIsDragging(false);
  };

  const handlePageImageLoad = (
    pageIndex: number,
    url: string,
    img: HTMLImageElement,
  ) => {
    if (!autoCrop && bgMode !== "adaptive") return;
    const analysis = analyzeImageElement(url, img);
    if (analysis) {
      setPageVisuals((prev) =>
        prev[pageIndex] ? prev : { ...prev, [pageIndex]: analysis },
      );
    }
  };

  const openPageContextMenu = (
    e: React.MouseEvent,
    visibleIndex: number,
    backendIndex: number,
    entryName: string,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    // 若刚才执行了「按住右键 + 滚轮随机」，松手时静默吞掉右键菜单
    if (
      rightHoldRef.current.wheelUsed ||
      performance.now() < suppressNextContextMenuUntilRef.current
    ) {
      return;
    }
    const menuHeight =
      canDeleteCurrentChapterPages && pages.length > 1 ? 236 : 190;
    setContextMenu({
      x: Math.min(e.clientX, window.innerWidth - 200),
      y: Math.min(e.clientY, window.innerHeight - menuHeight),
      visibleIndex,
      backendIndex,
      entryName,
    });
  };

  const handleSetCover = async (target: "work" | "folder" | "chapter") => {
    if (!payload || !contextMenu) return;
    const pageIdx = contextMenu.backendIndex;
    setContextMenu(null);
    try {
      await setChapterPageAsCover(payload.chapter.id, pageIdx, target);
      onCoverUpdated();
      showToast(
        target === "work"
          ? "已设为作者封面"
          : target === "folder"
            ? "已设为作品文件夹封面"
            : "已设为本篇封面",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : "设置封面失败");
    }
  };

  const handleExportPage = async () => {
    if (!payload || !contextMenu) return;
    const { visibleIndex, backendIndex, entryName } = contextMenu;
    setContextMenu(null);
    const baseName =
      entryName.split(/[\\/]/).pop() || `page_${visibleIndex + 1}.png`;
    try {
      const saved = await exportChapterPageWithDialog(
        payload.chapter.id,
        backendIndex,
        baseName,
      );
      if (saved) showToast("已导出原图");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "导出失败");
    }
  };

  const handleCopyPage = async () => {
    if (!payload || !contextMenu) return;
    const url = chapterPageUrl(
      payload.chapter.id,
      contextMenu.backendIndex,
      false,
      pageVersion,
    );
    setContextMenu(null);
    try {
      await copyImageUrlToClipboard(url);
      showToast("已复制到剪贴板");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "复制失败");
    }
  };

  const handleDeleteSinglePage = () => {
    if (!payload || !contextMenu) return;
    if (!canDeleteCurrentChapterPages) return;
    if (pages.length <= 1) {
      setContextMenu(null);
      showToast("至少需保留 1 页，不能删除全部页面");
      return;
    }
    const { entryName } = contextMenu;
    setContextMenu(null);
    onQueueDeletePages(payload.chapter.id, [entryName]);
  };

  const handleOverviewCardClick = (
    e: React.MouseEvent,
    visibleIdx: number,
    entryName: string,
  ) => {
    const wantsSelect =
      overviewSelectMode ||
      (canDeleteCurrentChapterPages &&
        pages.length > 1 &&
        (e.ctrlKey || e.metaKey || e.shiftKey));
    if (!wantsSelect) {
      jumpToPageByUser(visibleIdx);
      setOverviewOpen(false);
      return;
    }
    if (!overviewSelectMode) {
      setOverviewSelectMode(true);
    }
    if (e.shiftKey && overviewAnchorRef.current !== null) {
      const from = Math.min(overviewAnchorRef.current, visibleIdx);
      const to = Math.max(overviewAnchorRef.current, visibleIdx);
      setOverviewSelectedEntries((prev) => {
        const next = new Set(prev);
        for (let i = from; i <= to; i++) {
          const item = pages[i];
          if (item) next.add(item.entry_name);
        }
        return next;
      });
      return;
    }
    overviewAnchorRef.current = visibleIdx;
    setOverviewSelectedEntries((prev) => {
      const next = new Set(prev);
      if (next.has(entryName)) next.delete(entryName);
      else next.add(entryName);
      return next;
    });
  };

  const handleBatchDeleteOverviewSelected = () => {
    if (!payload || !canDeleteCurrentChapterPages) return;
    const names = Array.from(overviewSelectedEntries);
    if (names.length === 0) return;
    if (names.length >= pages.length) {
      showToast("至少需保留 1 页，不能删除全部页面");
      return;
    }
    onQueueDeletePages(payload.chapter.id, names);
    setOverviewSelectedEntries(new Set());
    setOverviewSelectMode(false);
    overviewAnchorRef.current = null;
  };

  const adaptiveColor = pageVisuals[currentPage]?.edgeColorCss;
  const bgClass =
    bgMode === "black"
      ? "bg-reader-black"
      : bgMode === "gray"
        ? "bg-reader-gray"
        : "bg-reader-black";

  const imageFilterStyle = useMemo(() => {
    const parts: string[] = [];
    if (brightness !== 100) parts.push(`brightness(${brightness}%)`);
    if (warmth > 0) parts.push(`sepia(${warmth}%)`);
    return parts.length > 0 ? parts.join(" ") : undefined;
  }, [brightness, warmth]);

  const getCropStyle = (pageIndex: number): React.CSSProperties => {
    const style: React.CSSProperties = { filter: imageFilterStyle };
    if (!autoCrop) return style;
    const crop = pageVisuals[pageIndex]?.crop;
    if (!crop) return style;
    const hasCrop =
      crop.topPct > 0.5 ||
      crop.bottomPct > 0.5 ||
      crop.leftPct > 0.5 ||
      crop.rightPct > 0.5;
    if (!hasCrop) return style;

    style.clipPath = `inset(${crop.topPct}% ${crop.rightPct}% ${crop.bottomPct}% ${crop.leftPct}%)`;
    const scaleX = 100 / Math.max(60, 100 - crop.leftPct - crop.rightPct);
    const scaleY = 100 / Math.max(60, 100 - crop.topPct - crop.bottomPct);
    const autoScale = Math.min(1.22, Math.min(scaleX, scaleY));
    style.transform = `scale(${autoScale.toFixed(3)})`;
    return style;
  };

  const updateBgMode = (next: CanvasBgMode) => {
    setBgMode(next);
    try {
      localStorage.setItem(BG_STORAGE_KEY, next);
    } catch {
      // 忽略
    }
  };

  const updateAutoCrop = (next: boolean) => {
    setAutoCrop(next);
    try {
      localStorage.setItem(CROP_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 忽略
    }
  };

  const updateSkipRead = (next: boolean) => {
    setSkipRead(next);
    try {
      localStorage.setItem(SKIP_READ_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // 忽略
    }
  };

  const visibleSpreadPages =
    mode === "smart_spread" && activeSpread
      ? visualOrderForSpread(activeSpread, direction)
      : [currentPage];

  const isDualSpreadActive =
    mode === "smart_spread" && visibleSpreadPages.length === 2;

  return (
    <div
      className={`animate-reader-enter fixed inset-0 z-50 flex flex-col overflow-hidden text-on-surface select-none transition-opacity duration-[140ms] ease-out will-change-[opacity] ${bgClass} ${
        closing ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
      style={
        bgMode === "adaptive" && adaptiveColor
          ? {
              backgroundColor: adaptiveColor,
              // 同时保留 opacity 与 background-color 过渡，避免自适应背景下覆盖淡出变成 0ms 瞬隐
              transition:
                "opacity 140ms cubic-bezier(0.2, 0, 0, 1), background-color 280ms ease",
            }
          : undefined
      }
      onClick={() => {
        setContextMenu(null);
        setSettingsOpen(false);
      }}
      onContextMenu={(e) => {
        if (
          rightHoldRef.current.wheelUsed ||
          performance.now() < suppressNextContextMenuUntilRef.current
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onWheel={handleWheel}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      {/* 极简顶栏：对齐 Mihon ReaderTopBar（大号可点击 2 行标题直达作品详情 + 双骰子 + 个人清单指示点） */}
      <header
        onClick={(e) => e.stopPropagation()}
        className={`absolute top-0 right-0 left-0 z-30 flex h-14 items-center justify-between gap-3 bg-surface-container-lowest/86 px-4 backdrop-blur-md transition-transform duration-200 ${
          hudVisible || overviewOpen || episodesOpen
            ? "translate-y-0"
            : "-translate-y-full"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={handleCloseSafely}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface hover:bg-surface-container-high"
            title={`返回 (${formatShortcutLabel(shortcuts.goBack)} / Esc)`}
          >
            <ArrowLeft className="h-4 w-4" />
          </button>

          {payload && (
            <button
              type="button"
              onClick={handleOpenWorkDetailSafely}
              title={`查看作品详情：${payload.chapter.work_title}`}
              className="group flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-xl px-2.5 py-1 text-left transition-colors hover:bg-surface-container-high/80"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] leading-snug font-medium text-on-surface">
                  {payload.chapter.folder_display_title
                    ? `${payload.chapter.folder_display_title} · ${payload.chapter.display_title}`
                    : payload.chapter.display_title}
                </div>
                <div className="flex items-center gap-1 text-[11px] leading-tight text-on-surface-variant">
                  <span className="min-w-0 truncate">
                    {payload.chapter.work_title}
                  </span>
                  {workChapters.length > 1 && (
                    <>
                      <span className="shrink-0 opacity-60">·</span>
                      <span className="shrink-0 whitespace-nowrap font-mono opacity-80">
                        {readEpisodesCount}/{workChapters.length}
                      </span>
                    </>
                  )}
                </div>
              </div>
              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-on-surface-variant/75 transition-transform group-hover:translate-x-0.5 group-hover:text-on-surface" />
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* 固定槽位布局：按钮各司其职且位置恒定，单篇/无历史时静音禁用，绝不挤动骰子坐标 */}
          <button
            type="button"
            disabled={!payload}
            onClick={() => void handleToggleGoodDoujin()}
            title={`${isGoodDoujin ? "移出珍藏" : "标为珍藏"} (${formatShortcutLabel(shortcuts.toggleGoodDoujin)})`}
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              !payload
                ? "cursor-default text-on-surface-variant/30"
                : isGoodDoujin
                  ? "cursor-pointer text-good-doujin"
                  : "cursor-pointer text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <Heart
              className="h-4 w-4"
              fill={isGoodDoujin ? "currentColor" : "none"}
            />
          </button>

          <button
            type="button"
            disabled={!payload}
            onClick={() => {
              setSettingsOpen(false);
              setListPickerOpen(true);
            }}
            title={inPersonalLists ? "已加入清单（点击管理）" : "加入清单…"}
            className={`relative flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              !payload
                ? "cursor-default text-on-surface-variant/30"
                : inPersonalLists
                  ? "cursor-pointer text-primary hover:bg-surface-container-high"
                  : "cursor-pointer text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            {inPersonalLists ? (
              <ListChecks className="h-4 w-4" />
            ) : (
              <ListPlus className="h-4 w-4" />
            )}
            {payload && inPersonalLists && (
              <span className="absolute right-1.5 bottom-1.5 h-1.5 w-1.5 rounded-full bg-primary" />
            )}
          </button>

          <div className="mx-1 h-4 w-px bg-outline-variant/40" />

          {/* 随机组（固定三槽：上一随机 / 普通随机 / 好本子随机） */}
          <button
            type="button"
            disabled={!canStepBackRandom}
            onClick={handleTriggerRandomBack}
            title={
              canStepBackRandom
                ? `上一本 (${formatShortcutLabel(shortcuts.randomBack)})`
                : "已是本轮最早阅读记录"
            }
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              canStepBackRandom
                ? "cursor-pointer text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                : "cursor-default text-on-surface-variant/30"
            }`}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            disabled={!payload}
            onClick={() => handleTriggerRandom("filtered")}
            title={`随机下一本 (${formatShortcutLabel(shortcuts.randomFiltered)})`}
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              payload
                ? "cursor-pointer text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                : "cursor-default text-on-surface-variant/30"
            }`}
          >
            <DiceIcon className="h-[18px] w-[18px]" />
          </button>

          <button
            type="button"
            disabled={!payload}
            onClick={() => handleTriggerRandom("good_doujin")}
            title={`珍藏随机 (${formatShortcutLabel(shortcuts.randomGoodDoujin)})`}
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              payload
                ? "cursor-pointer text-good-doujin/90 hover:bg-surface-container-high hover:text-good-doujin"
                : "cursor-default text-on-surface-variant/30"
            }`}
          >
            <DiceHeartIcon className="h-[18px] w-[18px]" />
          </button>

          {/* 固定槽位：选集抽屉（单篇时保持原位静音禁用） */}
          <button
            type="button"
            disabled={workChapters.length <= 1}
            onClick={() => {
              setOverviewOpen(false);
              setSettingsOpen(false);
              setEpisodesOpen((v) => !v);
            }}
            title={
              workChapters.length > 1
                ? `选集 (${formatShortcutLabel(shortcuts.confirm)})`
                : "当前作品仅 1 篇"
            }
            className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              workChapters.length <= 1
                ? "cursor-default text-on-surface-variant/30"
                : episodesOpen
                  ? "cursor-pointer bg-secondary-container text-on-secondary-container"
                  : "cursor-pointer text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <List className="h-4 w-4" />
          </button>

          {/* 所有低频阅读参数集中收纳 */}
          <button
            type="button"
            onClick={() => {
              setOverviewOpen(false);
              setEpisodesOpen(false);
              setSettingsOpen((v) => !v);
            }}
            title="阅读设置"
            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
              settingsOpen
                ? "bg-secondary-container text-on-secondary-container"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <SlidersHorizontal className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* 收纳设置面板（模式、双页纯间距、偏移、方向、背景、裁边、亮度、暖色、缩放、全屏） */}
      {settingsOpen && (
        <aside
          onClick={(e) => e.stopPropagation()}
          className="absolute top-14 right-4 z-40 flex w-72 flex-col gap-3.5 rounded-2xl border border-outline-variant/60 bg-surface-container-high/96 p-4 text-xs shadow-2xl backdrop-blur-md"
        >
          <div>
            <div className="mb-1.5 text-on-surface-variant">阅读模式</div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "smart_spread", label: "双页" },
                  { id: "single", label: "单页" },
                  { id: "webtoon", label: "条漫" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => updateMode(opt.id)}
                  className={`cursor-pointer rounded-lg py-1.5 font-medium transition-colors ${
                    mode === opt.id
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {mode === "smart_spread" && (
            <>
              <div>
                <div className="mb-1.5 text-on-surface-variant">双页间距</div>
                <div className="grid grid-cols-4 gap-1.5">
                  {(
                    [
                      { id: 0, label: "无" },
                      { id: 6, label: "窄" },
                      { id: 12, label: "中" },
                      { id: 20, label: "宽" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateSpreadGap(opt.id)}
                      className={`cursor-pointer rounded-lg py-1.5 font-medium transition-colors ${
                        spreadGapPx === opt.id
                          ? "bg-secondary-container text-on-secondary-container"
                          : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={toggleSpreadOffset}
                  className="cursor-pointer rounded-lg bg-surface-container py-1.5 font-medium text-on-surface hover:bg-surface-container-highest"
                >
                  {spreadOffset === 1 ? "封面单页" : "首图配对"}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateDirection(direction === "rtl" ? "ltr" : "rtl")
                  }
                  title="仅改变双页左右拼版顺序，不反转翻页方向"
                  className="cursor-pointer rounded-lg bg-surface-container py-1.5 font-medium text-on-surface hover:bg-surface-container-highest"
                >
                  {direction === "rtl" ? "右→左拼版" : "左→右拼版"}
                </button>
              </div>
            </>
          )}

          {mode === "single" && (
            <div>
              <div className="mb-1.5 text-on-surface-variant">单页适配</div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: "height", label: "适应高" },
                    { id: "width", label: "适应宽" },
                    { id: "original", label: "原尺寸" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setSingleFit(opt.id);
                      try {
                        localStorage.setItem(SINGLE_FIT_STORAGE_KEY, opt.id);
                      } catch {
                        // 忽略
                      }
                      restoreToBaseScale();
                    }}
                    className={`cursor-pointer rounded-lg py-1.5 font-medium transition-colors ${
                      singleFit === opt.id
                        ? "bg-secondary-container text-on-secondary-container"
                        : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {mode === "webtoon" && (
            <div>
              <div className="mb-1 flex justify-between text-on-surface-variant">
                <span>条漫宽度</span>
                <span className="font-mono text-on-surface">
                  {webtoonWidthPct}%
                </span>
              </div>
              <input
                type="range"
                min={MIN_WEBTOON_WIDTH_PCT}
                max={MAX_WEBTOON_WIDTH_PCT}
                step={5}
                value={webtoonWidthPct}
                onChange={(e) => applyWebtoonWidthPct(Number(e.target.value))}
                className="w-full accent-primary"
              />
            </div>
          )}

          <div>
            <div className="mb-1.5 text-on-surface-variant">画布背景</div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "black", label: "纯黑" },
                  { id: "gray", label: "深灰" },
                  { id: "adaptive", label: "取色" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => updateBgMode(opt.id)}
                  className={`cursor-pointer rounded-lg py-1.5 font-medium transition-colors ${
                    bgMode === opt.id
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-on-surface-variant">自动裁白边</span>
            <button
              type="button"
              onClick={() => updateAutoCrop(!autoCrop)}
              className={`cursor-pointer rounded-full px-3 py-1 font-medium transition-colors ${
                autoCrop
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container text-on-surface-variant"
              }`}
            >
              {autoCrop ? "开" : "关"}
            </button>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-on-surface-variant">跳过已读篇目</span>
            <button
              type="button"
              onClick={() => updateSkipRead(!skipRead)}
              className={`cursor-pointer rounded-full px-3 py-1 font-medium transition-colors ${
                skipRead
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container text-on-surface-variant"
              }`}
            >
              {skipRead ? "开" : "关"}
            </button>
          </div>

          <div>
            <div className="mb-1 flex justify-between text-on-surface-variant">
              <span>亮度</span>
              <span className="font-mono text-on-surface">{brightness}%</span>
            </div>
            <input
              type="range"
              min={60}
              max={115}
              value={brightness}
              onChange={(e) => {
                const next = Number(e.target.value);
                setBrightness(next);
                try {
                  localStorage.setItem(BRIGHTNESS_STORAGE_KEY, String(next));
                } catch {
                  // 忽略
                }
              }}
              className="w-full accent-primary"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between text-on-surface-variant">
              <span>暖色</span>
              <span className="font-mono text-on-surface">{warmth}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={45}
              value={warmth}
              onChange={(e) => {
                const next = Number(e.target.value);
                setWarmth(next);
                try {
                  localStorage.setItem(WARMTH_STORAGE_KEY, String(next));
                } catch {
                  // 忽略
                }
              }}
              className="w-full accent-primary"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between text-on-surface-variant">
              <span>{mode === "webtoon" ? "自动滚动速度" : "自动翻页间隔"}</span>
              <span className="font-mono text-on-surface">
                {mode === "webtoon"
                  ? `${autoScrollLevel} 档`
                  : `${(autoPageTenths / 10).toFixed(1)} 秒`}
              </span>
            </div>
            {mode === "webtoon" ? (
              <input
                type="range"
                min={1}
                max={10}
                step={1}
                value={autoScrollLevel}
                onChange={(e) => updateAutoScrollLevel(Number(e.target.value))}
                className="w-full accent-primary"
              />
            ) : (
              <input
                type="range"
                min={15}
                max={150}
                step={5}
                value={autoPageTenths}
                onChange={(e) => updateAutoPageTenths(Number(e.target.value))}
                className="w-full accent-primary"
              />
            )}
          </div>

          <div className="border-t border-outline-variant/40 pt-3">
            <button
              type="button"
              onClick={() => void handleToggleFullscreen()}
              title={`全屏 (${formatShortcutLabel(shortcuts.toggleFullscreen)})`}
              className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-surface-container px-2.5 text-on-surface hover:bg-surface-container-highest"
            >
              {isFullscreen ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )}
              <span>{isFullscreen ? "退出全屏" : "全屏"}</span>
            </button>
          </div>
        </aside>
      )}

      {/* 选集侧滑抽屉 */}
      {episodesOpen && payload && (
        <div
          {...backdropCloseProps(() => setEpisodesOpen(false))}
          className="fixed inset-0 top-14 z-40 flex justify-end bg-surface-container-lowest/55 backdrop-blur-xs"
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="flex h-full w-92 max-w-full flex-col border-l border-outline-variant/50 bg-surface-container/98 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2 border-b border-outline-variant/40 px-4 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-on-surface">
                  {payload.chapter.work_title}
                </div>
                <div className="font-mono text-[11px] text-on-surface-variant">
                  第 {currentEpisodeIndex + 1}/{workChapters.length} 篇 · 已读{" "}
                  {readEpisodesCount}/{workChapters.length}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setEpisodesUnreadOnly((v) => !v)}
                  className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    episodesUnreadOnly
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container-high text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  仅未读
                </button>
                <button
                  type="button"
                  onClick={() => setEpisodesOpen(false)}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div
              ref={episodesScrollRef}
              className="min-h-0 flex-1 overflow-y-auto p-2.5"
            >
              <div className="flex flex-col gap-1.5">
                {drawerChapters.map((ch, idx) => {
                  const fullIdx = workChapters.findIndex((item) => item.id === ch.id);
                  const active = ch.id === chapterId;
                  const prevFolder =
                    idx > 0 ? drawerChapters[idx - 1]?.folder_rel_path ?? null : null;
                  const curFolder = ch.folder_rel_path ?? null;
                  const showFolderHeader = Boolean(curFolder && curFolder !== prevFolder);
                  const folderCount = showFolderHeader
                    ? drawerChapters.filter((item) => item.folder_rel_path === curFolder)
                        .length
                    : 0;
                  const prog = computeChapterProgressUi(
                    ch.read_page,
                    ch.page_count,
                    ch.is_read,
                    Boolean(ch.last_read_at),
                  );
                  return (
                    <div key={ch.id} className="flex flex-col gap-1.5">
                      {showFolderHeader && (
                        <div className="mt-1.5 flex items-center gap-1.5 px-2 pt-1 text-[11px] font-medium text-on-surface-variant">
                          <FolderOpen className="h-3.5 w-3.5 shrink-0 text-primary" />
                          <span className="truncate">
                            {ch.folder_display_title || curFolder}
                          </span>
                          <span className="ml-auto shrink-0 font-mono text-[10px] opacity-75">
                            {folderCount} 话
                          </span>
                        </div>
                      )}
                      <button
                        ref={active ? activeEpisodeRef : undefined}
                        type="button"
                        data-kb-nav-index={idx}
                        onClick={() => handleSwitchEpisode(ch)}
                        className={`flex w-full cursor-pointer items-center gap-3 rounded-xl p-2 text-left transition-colors ${
                          curFolder ? "pl-3" : ""
                        } ${
                          active
                            ? "bg-secondary-container/80 ring-1 ring-primary"
                            : "bg-surface-container-low hover:bg-surface-container-high"
                        }`}
                      >
                        <div className="relative h-15 w-10 shrink-0 overflow-hidden rounded">
                          <CoverImage
                            src={chapterCoverUrl(ch.id, ch.cover_version)}
                            alt={ch.display_title}
                            className={`h-full w-full ${
                              ch.is_read && !active ? "opacity-55" : ""
                            }`}
                          />
                          <span className="absolute top-0.5 left-0.5 rounded bg-cover-badge-bg px-1 font-mono text-[9px] text-cover-badge-fg">
                            {(fullIdx >= 0 ? fullIdx : idx) + 1}
                          </span>
                        </div>

                        <div className="min-w-0 flex-1">
                          <div
                            className={`line-clamp-2 text-xs leading-snug font-medium ${
                              ch.is_read && !active
                                ? "text-on-surface-variant"
                                : "text-on-surface"
                            }`}
                          >
                            {ch.display_title}
                          </div>

                          <div className="mt-1 flex items-center gap-2 text-[10px] text-on-surface-variant">
                            {prog && (
                              <span className="font-mono">
                                {prog.readPages}/{prog.totalPages}
                              </span>
                            )}
                            {ch.is_read && (
                              <CheckCircle2 className="h-3 w-3 text-tertiary" />
                            )}
                            {ch.is_good_doujin && (
                              <Heart
                                className="h-3 w-3 text-good-doujin"
                                fill="currentColor"
                              />
                            )}
                            {ch.is_flagged && (
                              <Flag
                                className="h-3 w-3 text-flag"
                                fill="currentColor"
                              />
                            )}
                          </div>
                        </div>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* 独立「缩略页」全局网格页面（支持单页跳转与多选批量删页） */}
      {overviewOpen && payload && pages.length > 0 && (
        <div
          onClick={() => {
            if (!overviewSelectMode) setOverviewOpen(false);
          }}
          className="fixed inset-0 top-14 z-40 flex flex-col bg-background/97 backdrop-blur-md"
        >
          {/* 顶部极简总览操作栏 */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex shrink-0 items-center justify-between border-b border-outline-variant/40 px-6 py-2.5 text-xs"
          >
            <div className="flex items-center gap-2.5 text-on-surface-variant">
              <span className="font-medium text-on-surface">页面总览</span>
              <span className="font-mono">{pages.length} 页</span>
            </div>
            <div className="flex items-center gap-2">
              {canDeleteCurrentChapterPages && pages.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setOverviewSelectMode((v) => {
                      const next = !v;
                      if (!next) {
                        setOverviewSelectedEntries(new Set());
                        overviewAnchorRef.current = null;
                      }
                      return next;
                    });
                  }}
                  className={`flex h-7.5 cursor-pointer items-center gap-1.5 rounded-full px-3 font-medium transition-colors ${
                    overviewSelectMode
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                  }`}
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  <span>{overviewSelectMode ? "完成管理" : "批量删页"}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setOverviewSelectMode(false);
                  setOverviewSelectedEntries(new Set());
                  setOverviewOpen(false);
                }}
                title="关闭总览 (Esc)"
                className="flex h-7.5 w-7.5 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div
            ref={overviewScrollRef}
            onClick={(e) => e.stopPropagation()}
            className="min-h-0 flex-1 overflow-y-auto p-6 pb-24"
          >
            <div className="mx-auto grid max-w-7xl grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-3.5">
              {pages.map((p) => {
                const isActive =
                  mode === "smart_spread" && activeSpread
                    ? activeSpread.pages.includes(p.index)
                    : p.index === currentPage;
                const isSelected = overviewSelectedEntries.has(p.entry_name);
                return (
                  <button
                    key={p.entry_name}
                    type="button"
                    data-kb-nav-index={p.index}
                    onClick={(e) =>
                      handleOverviewCardClick(e, p.index, p.entry_name)
                    }
                    onContextMenu={(e) =>
                      openPageContextMenu(e, p.index, p.backendIndex, p.entry_name)
                    }
                    className={`group relative flex cursor-pointer flex-col overflow-hidden rounded-lg bg-surface-container p-1 transition-all ${
                      overviewSelectMode && isSelected
                        ? "ring-2 ring-error"
                        : isActive
                          ? "ring-2 ring-primary/70"
                          : "hover:bg-surface-container-high"
                    }`}
                  >
                    <div className="relative flex aspect-[2/3] w-full items-center justify-center overflow-hidden rounded bg-surface-container-lowest">
                      <img
                        src={chapterPageUrl(
                          payload.chapter.id,
                          p.backendIndex,
                          true,
                          pageVersion,
                        )}
                        alt={`第 ${p.index + 1} 页`}
                        loading="lazy"
                        className={`h-full w-full object-contain transition-opacity ${
                          overviewSelectMode && isSelected ? "opacity-65" : ""
                        }`}
                      />
                      <span className="absolute top-1 left-1 rounded bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] font-medium text-cover-badge-fg">
                        {p.index + 1}
                      </span>
                      {overviewSelectMode && (
                        <span
                          className={`absolute top-1 right-1 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                            isSelected
                              ? "border-error bg-error text-on-error"
                              : "border-cover-badge-fg/75 bg-cover-badge-bg/80"
                          }`}
                        >
                          {isSelected && (
                            <Check className="h-3 w-3" strokeWidth={3} />
                          )}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 缩略页多选批量删页底栏 */}
          {overviewSelectMode && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="fixed bottom-5 left-1/2 z-50 flex w-max -translate-x-1/2 flex-nowrap items-center gap-1.5 rounded-2xl border border-outline-variant/60 bg-surface-container-high/96 px-3 py-1.5 text-xs shadow-2xl backdrop-blur-md"
            >
              <span className="whitespace-nowrap rounded-xl bg-primary/14 px-2.5 py-1 font-mono font-semibold text-primary">
                已选 {overviewSelectedEntries.size} 页
              </span>
              <button
                type="button"
                onClick={() => {
                  // 全选时自动保留第 1 页或未勾选的最后一页，避免整本清空
                  const next = new Set(
                    pages.slice(1).map((p) => p.entry_name),
                  );
                  setOverviewSelectedEntries(next);
                }}
                className="h-8 cursor-pointer whitespace-nowrap rounded-xl px-2.5 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                全选其余页
              </button>
              <button
                type="button"
                onClick={() => {
                  setOverviewSelectedEntries((prev) => {
                    const next = new Set<string>();
                    for (const p of pages) {
                      if (!prev.has(p.entry_name)) next.add(p.entry_name);
                    }
                    return next;
                  });
                }}
                className="h-8 cursor-pointer whitespace-nowrap rounded-xl px-2.5 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                反选
              </button>
              <div className="mx-1 h-4 w-px bg-outline-variant/50" />
              <button
                type="button"
                disabled={
                  overviewSelectedEntries.size === 0 ||
                  overviewSelectedEntries.size >= pages.length
                }
                title={
                  overviewSelectedEntries.size >= pages.length
                    ? "至少需保留 1 页"
                    : "删除所选页面（5 秒内可撤销）"
                }
                onClick={handleBatchDeleteOverviewSelected}
                className="flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl px-3 font-medium text-error transition-colors hover:bg-error-container hover:text-on-error-container disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>删除所选 ({overviewSelectedEntries.size})</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setOverviewSelectMode(false);
                  setOverviewSelectedEntries(new Set());
                  overviewAnchorRef.current = null;
                }}
                className="h-8 cursor-pointer whitespace-nowrap rounded-xl px-2.5 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                取消
              </button>
            </div>
          )}
        </div>
      )}

      {/* 主画布区域：切章时保留旧画面直到新章就绪，仅首次无内容且超 180ms 才显轻提示 */}
      {loading && !payload && (
        <div className="flex flex-1 items-center justify-center text-xs text-on-surface-variant">
          {showInitialLoadingHint ? "加载中…" : null}
        </div>
      )}

      {!loading && error && (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          <div className="max-w-lg rounded-2xl bg-error-container/70 px-5 py-4 text-sm text-on-error-container">
            {error}
          </div>
          <button
            type="button"
            onClick={handleCloseSafely}
            className="cursor-pointer rounded-full bg-surface-container-high px-4 py-1.5 text-xs text-on-surface"
          >
            返回
          </button>
        </div>
      )}

      {!error && payload && pages.length > 0 && mode !== "webtoon" && (
        <div
          ref={viewportRef}
          className={`relative flex flex-1 items-center justify-center overflow-hidden ${
            zoom > 1.01 ? "cursor-grab active:cursor-grabbing" : "cursor-default"
          }`}
          onMouseDown={handleMouseDown}
          onDoubleClick={() => void handleToggleFullscreen()}
          onClick={(e) => {
            if (
              performance.now() < suppressNextClickUntilRef.current ||
              contextMenu ||
              settingsOpen
            ) {
              return;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = (e.clientX - rect.left) / rect.width;
            // 点击翻页与阅读拼版顺序解耦：左侧上一页，右侧下一页
            if (ratio < 0.3) {
              stopAutoRead(false);
              stepPage(-1);
            } else if (ratio > 0.7) {
              stopAutoRead(false);
              stepPage(1);
            } else {
              stopAutoRead(false);
              setHudVisible((v) => !v);
            }
          }}
        >
          <div
            className="flex h-full w-full items-center justify-center"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: "center center",
              transition: isDragging
                ? "none"
                : "transform 110ms ease-out",
            }}
          >
            {isDualSpreadActive ? (
              /* 纯净物理间距隔阂，绝不对原图叠加任何阴影/滤镜/遮罩 */
              <div
                className="flex h-full w-full items-center justify-center"
                style={{ gap: `${spreadGapPx}px` }}
              >
                {visibleSpreadPages.map((pageIdx, pos) => {
                  const pageMeta = pages[pageIdx];
                  if (!pageMeta) return null;
                  const url = chapterPageUrl(
                    payload.chapter.id,
                    pageMeta.backendIndex,
                    false,
                    pageVersion,
                  );
                  return (
                    <div
                      key={`${payload.chapter.id}-${pageMeta.entry_name}`}
                      className={`flex h-full items-center overflow-hidden ${
                        pos === 0 ? "justify-end" : "justify-start"
                      }`}
                      style={{
                        maxWidth: `calc(50% - ${spreadGapPx / 2}px)`,
                      }}
                    >
                      <img
                        src={url}
                        alt={pageMeta.entry_name || `第 ${pageIdx + 1} 页`}
                        decoding="sync"
                        crossOrigin="anonymous"
                        draggable={false}
                        onLoad={(e) =>
                          handlePageImageLoad(pageIdx, url, e.currentTarget)
                        }
                        onContextMenu={(e) =>
                          openPageContextMenu(
                            e,
                            pageIdx,
                            pageMeta.backendIndex,
                            pageMeta.entry_name,
                          )
                        }
                        className="max-h-full max-w-full object-contain"
                        style={getCropStyle(pageIdx)}
                      />
                    </div>
                  );
                })}
              </div>
            ) : (
              (() => {
                const pageIdx = visibleSpreadPages[0] ?? currentPage;
                const pageMeta = pages[pageIdx];
                if (!pageMeta) return null;
                const url = chapterPageUrl(
                  payload.chapter.id,
                  pageMeta.backendIndex,
                  false,
                  pageVersion,
                );
                const fitClass =
                  mode === "single"
                    ? singleFit === "height"
                      ? "max-h-full w-auto object-contain"
                      : singleFit === "width"
                        ? "w-full h-auto max-w-full object-contain"
                        : "max-w-none max-h-none"
                    : "max-h-full max-w-full object-contain";

                return (
                  <div className="flex h-full w-full items-center justify-center overflow-auto">
                    <img
                      key={`${payload.chapter.id}-${pageMeta.entry_name}`}
                      src={url}
                      alt={pageMeta.entry_name || `第 ${pageIdx + 1} 页`}
                      decoding="sync"
                      crossOrigin="anonymous"
                      draggable={false}
                      onLoad={(e) =>
                        handlePageImageLoad(pageIdx, url, e.currentTarget)
                      }
                      onContextMenu={(e) =>
                        openPageContextMenu(
                          e,
                          pageIdx,
                          pageMeta.backendIndex,
                          pageMeta.entry_name,
                        )
                      }
                      className={fitClass}
                      style={getCropStyle(pageIdx)}
                    />
                  </div>
                );
              })()
            )}
          </div>
        </div>
      )}

      {/* 条漫无缝纵向滚屏模式 */}
      {!error && payload && pages.length > 0 && mode === "webtoon" && (
        <div
          ref={webtoonContainerRef}
          className="flex-1 overflow-y-auto px-4 py-14"
          onDoubleClick={() => void handleToggleFullscreen()}
          onClick={() => {
            stopAutoRead(false);
            setHudVisible((v) => !v);
          }}
        >
          <div
            className="mx-auto flex flex-col items-center"
            style={{ width: `${webtoonWidthPct}%` }}
          >
            {pages.map((p) => {
              const url = chapterPageUrl(
                payload.chapter.id,
                p.backendIndex,
                false,
                pageVersion,
              );
              const isNearCurrent = Math.abs(p.index - currentPage) <= 3;
              const hasDims = p.width > 0 && p.height > 0;
              return (
                <div
                  key={p.entry_name}
                  data-page-index={p.index}
                  className="w-full overflow-hidden"
                  style={
                    hasDims
                      ? { aspectRatio: `${p.width} / ${p.height}` }
                      : undefined
                  }
                >
                  <img
                    src={url}
                    alt={p.entry_name}
                    loading={isNearCurrent ? "eager" : "lazy"}
                    decoding={isNearCurrent ? "sync" : "async"}
                    crossOrigin="anonymous"
                    draggable={false}
                    onLoad={(e) =>
                      handlePageImageLoad(p.index, url, e.currentTarget)
                    }
                    onContextMenu={(e) =>
                      openPageContextMenu(e, p.index, p.backendIndex, p.entry_name)
                    }
                    className={hasDims ? "block h-full w-full" : "block w-full"}
                    style={getCropStyle(p.index)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 自动阅读翻页模式：屏幕最顶边 2px 极细倒计时丝线（完全不挡画，不与底边章节进度线冲突） */}
      {autoReadActive &&
        mode !== "webtoon" &&
        !error &&
        payload &&
        pages.length > 0 && (
          <div
            aria-hidden="true"
            className="pointer-events-none fixed inset-x-0 top-0 z-20 h-[2px] bg-surface-container-highest/25"
          >
            <div
              ref={autoPageBarRef}
              className="h-full w-full origin-left bg-primary/85"
              style={{ transform: "scaleX(0)" }}
            />
          </div>
        )}

      {/* HUD 隐藏时的 Mihon 同款右下角常驻页码 + 底部 2px 进度细线（自然落位横屏边缘，不遮图） */}
      {!error &&
        payload &&
        pages.length > 0 &&
        !hudVisible &&
        !overviewOpen &&
        !episodesOpen && (
          <>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                stopAutoRead(false);
                setHudVisible(true);
              }}
              title={
                autoReadActive
                  ? "自动阅读中（点击停止并唤出控制栏）"
                  : "点击唤出阅读控制栏"
              }
              className="fixed right-4 bottom-3 z-20 inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-0.5 font-mono text-xs font-bold tracking-wider text-cover-badge-fg/85 transition-opacity hover:text-cover-badge-fg [text-shadow:0_1px_3px_var(--color-reader-black),0_0_2px_var(--color-reader-black)]"
            >
              {autoReadActive && (
                <span
                  aria-label="自动阅读中"
                  className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse shadow-[0_0_6px_var(--md-primary)]"
                />
              )}
              <span>
                {mode === "smart_spread" && activeSpread
                  ? `${formatSpreadLabel(activeSpread)} / ${pages.length}`
                  : `${currentPage + 1} / ${pages.length}`}
              </span>
            </button>

            <div
              aria-hidden="true"
              className="pointer-events-none fixed inset-x-0 bottom-0 z-20 h-[2px] bg-surface-container-highest/30"
            >
              <div
                className="h-full bg-primary/75 transition-[width] duration-150"
                style={{
                  width: `${Math.min(
                    100,
                    Math.max(
                      0,
                      ((reportedPage + 1) / Math.max(1, pages.length)) * 100,
                    ),
                  ).toFixed(2)}%`,
                }}
              />
            </div>
          </>
        )}

      {/* 极简底栏：独立缩略页纯图标 + 细进度条 + 页码数字，零多余文字与拥挤控件 */}
      {payload && pages.length > 0 && (
        <footer
          onClick={(e) => e.stopPropagation()}
          className={`absolute right-0 bottom-0 left-0 z-30 flex h-11 items-center gap-4 bg-surface-container-lowest/82 px-5 backdrop-blur-md transition-transform duration-200 ${
            hudVisible && !overviewOpen ? "translate-y-0" : "translate-y-full"
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setEpisodesOpen(false);
              setSettingsOpen(false);
              setOverviewOpen(true);
            }}
            title={`缩略页 (${formatShortcutLabel(shortcuts.toggleOverview)})`}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
          >
            <Grid2x2 className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={toggleAutoRead}
            title={
              autoReadActive
                ? `停止自动阅读 (${formatShortcutLabel(shortcuts.toggleAutoRead)})`
                : `自动阅读 (${formatShortcutLabel(shortcuts.toggleAutoRead)})`
            }
            className={`flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
              autoReadActive
                ? "bg-primary/15 text-primary hover:bg-primary/25"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            {autoReadActive ? (
              <Pause className="h-4 w-4" />
            ) : (
              <Play className="h-4 w-4" />
            )}
          </button>

          <input
            type="range"
            min={0}
            max={
              mode === "smart_spread"
                ? Math.max(0, spreads.length - 1)
                : Math.max(0, pages.length - 1)
            }
            value={mode === "smart_spread" ? currentSpreadIndex : currentPage}
            onChange={(e) => {
              stopAutoRead(false);
              const v = Number(e.target.value);
              if (mode === "smart_spread") {
                const target = spreads[v];
                if (target) jumpToPageByUser(target.pages[0]);
              } else {
                jumpToPageByUser(v);
              }
            }}
            className="flex-1 accent-primary"
          />

          <span className="shrink-0 font-mono text-xs text-on-surface-variant">
            {mode === "smart_spread" && activeSpread
              ? `${formatSpreadLabel(activeSpread)} / ${pages.length}`
              : `${currentPage + 1} / ${pages.length}`}
          </span>
        </footer>
      )}

      {/* 单页右键工具菜单（复用统一 ContextMenu，支持鼠标与全键盘 W/S/↑↓ + Space/Enter 选取） */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          header={`第 ${contextMenu.visibleIndex + 1} 页`}
          onClose={() => setContextMenu(null)}
          entries={(() => {
            const items: ContextMenuEntry[] = [
              {
                type: "item",
                id: "cover-work",
                label: "设为作者封面",
                icon: ImageIcon,
                iconClassName: "text-primary",
                onSelect: () => void handleSetCover("work"),
              },
            ];
            if (payload?.chapter.folder_id) {
              items.push({
                type: "item",
                id: "cover-folder",
                label: "设为作品文件夹封面",
                icon: FolderOpen,
                iconClassName: "text-primary",
                onSelect: () => void handleSetCover("folder"),
              });
            }
            items.push(
              {
                type: "item",
                id: "cover-chapter",
                label: "设为本篇封面",
                icon: ImageIcon,
                onSelect: () => void handleSetCover("chapter"),
              },
              {
                type: "item",
                id: "copy-page",
                label: "复制图片",
                icon: Copy,
                onSelect: () => void handleCopyPage(),
              },
              {
                type: "item",
                id: "export-page",
                label: "导出原图",
                icon: Download,
                onSelect: () => void handleExportPage(),
              },
            );
            if (canDeleteCurrentChapterPages && pages.length > 1) {
              items.push(
                { type: "divider", id: "div-delete" },
                {
                  type: "item",
                  id: "delete-page",
                  label: "删除此页",
                  icon: Trash2,
                  danger: true,
                  onSelect: handleDeleteSinglePage,
                },
              );
            }
            return items;
          })()}
        />
      )}

      {/* 加入个人清单弹窗 */}
      {listPickerOpen && payload && (
        <PersonalListPickerModal
          target={{
            kind: "chapter",
            chapterId: payload.chapter.id,
            title: payload.chapter.display_title,
          }}
          onSaved={() => {
            setListPickerOpen(false);
            showToast("已更新清单");
            void Promise.all([
              fetchChapterPersonalLists(payload.chapter.id),
              fetchWorkPersonalLists(payload.chapter.work_id),
            ])
              .then(([chLists, workLists]) => {
                setInPersonalLists(
                  chLists.list_ids.length > 0 || workLists.list_ids.length > 0,
                );
              })
              .catch(() => {});
          }}
          onClose={() => setListPickerOpen(false)}
        />
      )}

      {/* 轻量缩放比例浮标（仅在 Ctrl + 滚轮调节时短暂显示后自动淡出） */}
      {zoomBadge && (
        <div className="pointer-events-none fixed top-16 left-1/2 z-40 -translate-x-1/2 rounded-full bg-surface-container-highest/90 px-3 py-1 font-mono text-xs font-medium text-on-surface shadow-lg backdrop-blur-sm">
          {zoomBadge}
        </div>
      )}

      {/* 跨端新进度轻提示胶囊：一键前往或点 × / Esc 关闭，不打断当前画面 */}
      {remoteProgressPrompt && pages.length > 0 && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="fixed bottom-16 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full border border-outline-variant/60 bg-surface-container-high/95 py-1 pr-1 pl-3.5 text-xs text-on-surface shadow-xl backdrop-blur-md"
        >
          <span className="whitespace-nowrap">
            {remoteProgressPrompt.is_read
              ? "另一端已读完"
              : `另一端读到 ${Math.min(remoteProgressPrompt.read_page + 1, pages.length)}/${pages.length}`}
          </span>
          <button
            type="button"
            onClick={handleAcceptRemoteProgress}
            className="cursor-pointer rounded-full bg-primary px-2.5 py-0.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
          >
            {remoteProgressPrompt.is_read ? "已读" : "前往"}
          </button>
          <button
            type="button"
            aria-label="关闭"
            title="关闭 (Esc)"
            onClick={handleKeepCurrentPage}
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* 极简轻提示 */}
      {toast && (
        <div className="pointer-events-none fixed bottom-14 left-1/2 z-50 -translate-x-1/2 rounded-full bg-surface-container-highest/95 px-3.5 py-1 text-xs text-on-surface shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}
