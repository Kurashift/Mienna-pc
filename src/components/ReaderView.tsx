import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Crop,
  Dices,
  Download,
  Flag,
  Grid2x2,
  Heart,
  Image as ImageIcon,
  Images,
  ListVideo,
  Maximize2,
  Minimize2,
  RotateCcw,
  ScrollText,
  Shuffle,
  SlidersHorizontal,
  Square,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  chapterCoverUrl,
  chapterPageUrl,
  exportChapterPageWithDialog,
  fetchChapterPages,
  openChapter,
  patchWork,
  setChapterFlag,
  setChapterGoodDoujin,
  setChapterPageAsCover,
  toggleAppFullscreen,
  updateChapterProgress,
  type ChapterItem,
  type ChapterPagesResponse,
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
import { CoverImage } from "./CoverImage";

export interface RandomHistoryEntry {
  chapterId: number;
  pageIndex: number;
}

type CanvasBgMode = "black" | "gray" | "adaptive";
type SingleFitMode = "height" | "width" | "original";
type SpreadDividerMode = "spine" | "line" | "none";

interface ReaderViewProps {
  chapterId: number;
  initialPage?: number;
  canStepBackRandom: boolean;
  onClose: () => void;
  onSelectChapter: (chapterId: number, initialPage?: number) => void;
  onRandomNext: (
    pool: RandomPoolKind,
    currentWorkId: number,
    currentChapterId: number,
    currentPage: number,
  ) => void;
  onRandomBack: () => void;
  onCoverUpdated: () => void;
}

interface PageContextMenuState {
  x: number;
  y: number;
  pageIndex: number;
  entryName: string;
}

const DIRECTION_STORAGE_KEY = "mienna.reader.direction";
const BG_STORAGE_KEY = "mienna.reader.bg";
const CROP_STORAGE_KEY = "mienna.reader.autoCrop";
const DIVIDER_STORAGE_KEY = "mienna.reader.spreadDivider";
const THUMB_PINNED_STORAGE_KEY = "mienna.reader.thumbStripPinned";

function loadStored<T extends string>(key: string, fallback: T): T {
  try {
    const val = localStorage.getItem(key);
    return (val as T) || fallback;
  } catch {
    return fallback;
  }
}

export function ReaderView({
  chapterId,
  initialPage,
  canStepBackRandom,
  onClose,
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
  const [dividerMode, setDividerMode] = useState<SpreadDividerMode>(() =>
    loadStored<SpreadDividerMode>(DIVIDER_STORAGE_KEY, "spine"),
  );

  // 当前篇目好本子 / 标记状态（随切篇同步）
  const [isGoodDoujin, setIsGoodDoujin] = useState(false);
  const [isFlagged, setIsFlagged] = useState(false);
  const [workChapters, setWorkChapters] = useState<ChapterItem[]>([]);

  const [currentPage, setCurrentPage] = useState<number>(initialPage ?? 0);
  const [singleFit, setSingleFit] = useState<SingleFitMode>("height");
  const [webtoonMaxWidth, setWebtoonMaxWidth] = useState<number>(960);

  // 缩放与拖拽平移
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ active: false, startX: 0, startY: 0, originX: 0, originY: 0 });

  // 视觉微调：背景、自动裁白边、亮度、暖色护眼
  const [bgMode, setBgMode] = useState<CanvasBgMode>(() =>
    loadStored<CanvasBgMode>(BG_STORAGE_KEY, "black"),
  );
  const [autoCrop, setAutoCrop] = useState<boolean>(
    () => loadStored<"0" | "1">(CROP_STORAGE_KEY, "0") === "1",
  );
  const [brightness, setBrightness] = useState<number>(100);
  const [warmth, setWarmth] = useState<number>(0);
  const [pageVisuals, setPageVisuals] = useState<
    Record<number, PageVisualAnalysis>
  >({});

  // 浮层、缩略图条（可锁定）、全局缩略页网格、选集抽屉、设置面板、右键菜单与轻提示
  const [hudVisible, setHudVisible] = useState(true);
  const [thumbStripPinned, setThumbStripPinned] = useState<boolean>(
    () => loadStored<"0" | "1">(THUMB_PINNED_STORAGE_KEY, "1") === "1",
  );
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [contextMenu, setContextMenu] = useState<PageContextMenuState | null>(
    null,
  );
  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const wheelLockRef = useRef<number>(0);
  const progressTimerRef = useRef<number | null>(null);
  const webtoonContainerRef = useRef<HTMLDivElement>(null);
  const thumbStripRef = useRef<HTMLDivElement>(null);
  const activeEpisodeRef = useRef<HTMLButtonElement>(null);

  // Mihon Vienna 严格阅读会话机（防刚打开就误标已读/在看）
  const readingSessionRef = useRef<ChapterReadingSession | null>(null);
  const latestReportedPageRef = useRef<number>(0);
  const activeChapterIdRef = useRef<number>(chapterId);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1800);
  }, []);

  // 结算当前篇退出进度（遵循 Mihon 末尾收尾区完结判定）
  const flushExitProgress = useCallback(() => {
    if (progressTimerRef.current) {
      window.clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
    const session = readingSessionRef.current;
    if (!session) return;
    const decision = session.onExit(latestReportedPageRef.current);
    if (!decision) return;
    const cid = activeChapterIdRef.current;
    void updateChapterProgress(cid, decision.pageIndex, {
      completed: decision.completed,
    }).catch(() => {});
  }, []);

  // 加载篇目页尺寸列表与同作品选集列表
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setPageVisuals({});
    setContextMenu(null);
    setOverviewOpen(false);
    readingSessionRef.current = null;
    activeChapterIdRef.current = chapterId;

    void fetchChapterPages(chapterId)
      .then((res) => {
        if (cancelled) return;
        setPayload(res);
        setMode(res.work_reading_mode || "smart_spread");
        setSpreadOffset(res.work_spread_offset);
        setIsGoodDoujin(res.chapter.is_good_doujin);
        setIsFlagged(res.chapter.is_flagged);
        setWorkChapters(res.work_chapters);

        const startPage =
          initialPage !== undefined
            ? initialPage
            : res.chapter.is_read
              ? 0
              : res.chapter.read_page;
        const clamped = Math.max(
          0,
          Math.min(startPage, Math.max(0, res.pages.length - 1)),
        );
        setCurrentPage(clamped);
        latestReportedPageRef.current = clamped;
        readingSessionRef.current = new ChapterReadingSession(
          res.pages.length,
          res.chapter.is_read,
        );

        // 仅记录最近打开时间（绝不提前标记已读或在看）
        void openChapter(res.chapter.id).catch(() => {});
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chapterId, initialPage]);

  // 组件卸载时兜底结算退出进度
  useEffect(() => {
    return () => {
      flushExitProgress();
    };
  }, [flushExitProgress]);

  const pages = useMemo(() => payload?.pages ?? [], [payload]);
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

  // 当前篇目在作品选集中的位置（支持上一集 / 下一集）
  const currentEpisodeIndex = useMemo(
    () => workChapters.findIndex((c) => c.id === chapterId),
    [workChapters, chapterId],
  );
  const prevEpisode =
    currentEpisodeIndex > 0 ? workChapters[currentEpisodeIndex - 1] : null;
  const nextEpisode =
    currentEpisodeIndex >= 0 && currentEpisodeIndex + 1 < workChapters.length
      ? workChapters[currentEpisodeIndex + 1]
      : null;

  // 防抖提交已交互的翻页停稳进度（走 ChapterReadingSession 严格门禁）
  useEffect(() => {
    if (!payload || pages.length === 0) return;
    const session = readingSessionRef.current;
    if (!session || !session.hasInteracted()) return;

    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => {
      const decision = session.onSettled(reportedPage);
      if (!decision) return;
      void updateChapterProgress(payload.chapter.id, decision.pageIndex, {
        completed: decision.completed,
      })
        .then((updated) => {
          setWorkChapters((prev) =>
            prev.map((c) => (c.id === updated.id ? updated : c)),
          );
        })
        .catch(() => {});
    }, 280);

    return () => {
      if (progressTimerRef.current)
        window.clearTimeout(progressTimerRef.current);
    };
  }, [payload, pages.length, reportedPage]);

  // 打开选集抽屉时自动将当前集滚入视野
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

  // 底部缩略图条自动追踪当前页居中
  useEffect(() => {
    if (!thumbStripPinned || !thumbStripRef.current) return;
    const activeNode = thumbStripRef.current.querySelector(
      '[data-thumb-active="1"]',
    );
    activeNode?.scrollIntoView({
      inline: "center",
      block: "nearest",
      behavior: "smooth",
    });
  }, [thumbStripPinned, currentSpreadIndex, currentPage, mode]);

  // 双向预加载队列（始终维持当前屏前后各 4 屏预解码）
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
      const img = new Image();
      img.decoding = "async";
      img.src = chapterPageUrl(payload.chapter.id, pIdx, false);
      if (typeof img.decode === "function") {
        void img.decode().catch(() => {});
      }
      preloadedImages.push(img);
    }

    return () => {
      preloadedImages.length = 0;
    };
  }, [payload, pages.length, mode, spreads, currentSpreadIndex, currentPage]);

  // 条漫模式监听当前可视页（仅在用户真实滚动后标记交互）
  useEffect(() => {
    if (
      mode !== "webtoon" ||
      !webtoonContainerRef.current ||
      pages.length === 0
    ) {
      return;
    }
    const container = webtoonContainerRef.current;
    const onScroll = () => {
      readingSessionRef.current?.markUserInteraction();
    };
    container.addEventListener("scroll", onScroll, { passive: true });

    const observer = new IntersectionObserver(
      (entries) => {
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
          setCurrentPage(bestIdx);
        }
      },
      { root: container, threshold: [0.25, 0.5, 0.75] },
    );

    const nodes = container.querySelectorAll("[data-page-index]");
    nodes.forEach((n) => observer.observe(n));
    return () => {
      container.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [mode, pages.length, chapterId]);

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const jumpToPageByUser = useCallback(
    (targetPageIndex: number) => {
      if (pages.length === 0) return;
      const clamped = Math.max(0, Math.min(pages.length - 1, targetPageIndex));
      readingSessionRef.current?.markUserInteraction();
      setCurrentPage(clamped);
      resetZoom();
      if (mode === "webtoon" && webtoonContainerRef.current) {
        const target = webtoonContainerRef.current.querySelector(
          `[data-page-index="${clamped}"]`,
        );
        target?.scrollIntoView({ behavior: "smooth" });
      }
    },
    [pages.length, mode, resetZoom],
  );

  const stepPage = useCallback(
    (delta: 1 | -1) => {
      if (pages.length === 0) return;
      readingSessionRef.current?.markUserInteraction();
      resetZoom();

      if (mode === "smart_spread") {
        const nextIdx = Math.max(
          0,
          Math.min(spreads.length - 1, currentSpreadIndex + delta),
        );
        const targetSpread = spreads[nextIdx];
        if (targetSpread) {
          setCurrentPage(targetSpread.pages[0]);
        }
      } else {
        setCurrentPage((prev) =>
          Math.max(0, Math.min(pages.length - 1, prev + delta)),
        );
      }
    },
    [pages.length, mode, spreads, currentSpreadIndex, resetZoom],
  );

  const handleCloseSafely = useCallback(() => {
    flushExitProgress();
    onClose();
  }, [flushExitProgress, onClose]);

  const handleSwitchEpisode = useCallback(
    (target: ChapterItem) => {
      if (target.id === chapterId) {
        setEpisodesOpen(false);
        return;
      }
      flushExitProgress();
      setEpisodesOpen(false);
      onSelectChapter(target.id, target.is_read ? 0 : target.read_page);
    },
    [chapterId, flushExitProgress, onSelectChapter],
  );

  const handleTriggerRandom = useCallback(
    (pool: RandomPoolKind) => {
      if (!payload) return;
      flushExitProgress();
      onRandomNext(
        pool,
        payload.chapter.work_id,
        payload.chapter.id,
        latestReportedPageRef.current,
      );
    },
    [payload, flushExitProgress, onRandomNext],
  );

  const handleTriggerRandomBack = useCallback(() => {
    flushExitProgress();
    onRandomBack();
  }, [flushExitProgress, onRandomBack]);

  const cycleMode = useCallback(() => {
    const order: ReadingMode[] = ["smart_spread", "single", "webtoon"];
    const next = order[(order.indexOf(mode) + 1) % order.length];
    setMode(next);
    resetZoom();
    if (payload) {
      void patchWork(payload.chapter.work_id, { reading_mode: next });
    }
    const label =
      next === "smart_spread"
        ? "双页智能跨页"
        : next === "single"
          ? "单页模式"
          : "条漫长图";
    showToast(label);
  }, [mode, payload, resetZoom, showToast]);

  const toggleSpreadOffset = useCallback(() => {
    const next = spreadOffset === 1 ? 0 : 1;
    setSpreadOffset(next);
    if (payload) {
      void patchWork(payload.chapter.work_id, { spread_offset: next });
    }
    showToast(next === 1 ? "封面单独成页" : "首图直接配对");
  }, [spreadOffset, payload, showToast]);

  const toggleDirection = useCallback(() => {
    const next: ReadingDirection = direction === "rtl" ? "ltr" : "rtl";
    setDirection(next);
    try {
      localStorage.setItem(DIRECTION_STORAGE_KEY, next);
    } catch {
      // 忽略
    }
    showToast(next === "rtl" ? "从右到左 (日漫 RTL)" : "从左到右 (LTR)");
  }, [direction, showToast]);

  const updateDividerMode = (next: SpreadDividerMode) => {
    setDividerMode(next);
    try {
      localStorage.setItem(DIVIDER_STORAGE_KEY, next);
    } catch {
      // 忽略
    }
  };

  const toggleThumbStripPinned = useCallback(() => {
    setThumbStripPinned((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(THUMB_PINNED_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // 忽略
      }
      return next;
    });
  }, []);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      const next = await toggleAppFullscreen();
      setIsFullscreen(next);
    } catch {
      // 忽略
    }
  }, []);

  const handleToggleGoodDoujin = useCallback(async () => {
    if (!payload) return;
    const next = !isGoodDoujin;
    setIsGoodDoujin(next);
    try {
      const updated = await setChapterGoodDoujin(payload.chapter.id, next);
      setWorkChapters((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      showToast(next ? "已加入「好本子」" : "已移出「好本子」");
    } catch {
      setIsGoodDoujin(!next);
    }
  }, [payload, isGoodDoujin, showToast]);

  const handleToggleFlag = useCallback(async () => {
    if (!payload) return;
    const next = !isFlagged;
    setIsFlagged(next);
    try {
      const updated = await setChapterFlag(payload.chapter.id, next);
      setWorkChapters((prev) =>
        prev.map((c) => (c.id === updated.id ? updated : c)),
      );
      showToast(next ? "已添加标记" : "已取消标记");
    } catch {
      setIsFlagged(!next);
    }
  }, [payload, isFlagged, showToast]);

  // 全键鼠快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }

      if (e.key === "Escape") {
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        if (overviewOpen) {
          setOverviewOpen(false);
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
        if (isFullscreen) {
          void handleToggleFullscreen();
          return;
        }
        handleCloseSafely();
        return;
      }

      if (!overviewOpen && mode !== "webtoon") {
        const goNext = () => stepPage(1);
        const goPrev = () => stepPage(-1);

        if (e.key === "ArrowLeft" || e.key === "a" || e.key === "A") {
          e.preventDefault();
          if (direction === "rtl") goNext();
          else goPrev();
          return;
        }
        if (e.key === "ArrowRight" || e.key === "d" || e.key === "D") {
          e.preventDefault();
          if (direction === "rtl") goPrev();
          else goNext();
          return;
        }
        if (e.key === " ") {
          e.preventDefault();
          if (e.shiftKey) goPrev();
          else goNext();
          return;
        }
      }

      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
      } else if (e.key === "-") {
        e.preventDefault();
        setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))));
      } else if (e.key === "0") {
        e.preventDefault();
        resetZoom();
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        void handleToggleFullscreen();
      } else if (e.key === "h" || e.key === "H") {
        e.preventDefault();
        setHudVisible((v) => !v);
      } else if (e.key === "o" || e.key === "O") {
        e.preventDefault();
        toggleSpreadOffset();
      } else if (e.key === "m" || e.key === "M") {
        e.preventDefault();
        cycleMode();
      } else if (e.key === "t" || e.key === "T") {
        e.preventDefault();
        toggleThumbStripPinned();
      } else if (e.key === "v" || e.key === "V") {
        e.preventDefault();
        setOverviewOpen((v) => !v);
      } else if (e.key === "c" || e.key === "C") {
        e.preventDefault();
        setEpisodesOpen((v) => !v);
      } else if (e.key === "[" && prevEpisode) {
        e.preventDefault();
        handleSwitchEpisode(prevEpisode);
      } else if (e.key === "]" && nextEpisode) {
        e.preventDefault();
        handleSwitchEpisode(nextEpisode);
      } else if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        void handleToggleGoodDoujin();
      } else if (e.key === "k" || e.key === "K") {
        e.preventDefault();
        void handleToggleFlag();
      } else if (e.key === "r" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        handleTriggerRandom("filtered");
      } else if (e.key === "g" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        handleTriggerRandom("good_doujin");
      } else if ((e.key === "R" && e.shiftKey) || e.key === "Backspace") {
        if (canStepBackRandom) {
          e.preventDefault();
          handleTriggerRandomBack();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    contextMenu,
    overviewOpen,
    episodesOpen,
    settingsOpen,
    isFullscreen,
    mode,
    direction,
    prevEpisode,
    nextEpisode,
    canStepBackRandom,
    stepPage,
    resetZoom,
    handleToggleFullscreen,
    toggleSpreadOffset,
    cycleMode,
    toggleThumbStripPinned,
    handleSwitchEpisode,
    handleToggleGoodDoujin,
    handleToggleFlag,
    handleCloseSafely,
    handleTriggerRandom,
    handleTriggerRandomBack,
  ]);

  // 滚轮翻页 & Ctrl+滚轮缩放
  const handleWheel = (e: React.WheelEvent) => {
    if (overviewOpen || episodesOpen) return;

    if (e.ctrlKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 0.15 : -0.15;
      setZoom((z) =>
        Math.max(0.5, Math.min(4, Number((z + factor).toFixed(2)))),
      );
      return;
    }

    if (mode === "webtoon" || zoom > 1.01) return;

    const now = performance.now();
    if (now - wheelLockRef.current < 160) return;
    if (Math.abs(e.deltaY) < 12) return;
    wheelLockRef.current = now;
    stepPage(e.deltaY > 0 ? 1 : -1);
  };

  // 拖拽平移（仅在放大态激活）
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || zoom <= 1.01) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!dragRef.current.active) return;
    setPan({
      x: dragRef.current.originX + (e.clientX - dragRef.current.startX),
      y: dragRef.current.originY + (e.clientY - dragRef.current.startY),
    });
  };

  const handleMouseUp = () => {
    dragRef.current.active = false;
  };

  // 边缘采样与裁白边分析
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

  // 右键单页工具处理
  const openPageContextMenu = (
    e: React.MouseEvent,
    pageIndex: number,
    entryName: string,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: Math.min(e.clientX, window.innerWidth - 200),
      y: Math.min(e.clientY, window.innerHeight - 190),
      pageIndex,
      entryName,
    });
  };

  const handleSetCover = async (target: "work" | "chapter") => {
    if (!payload || !contextMenu) return;
    const pageIdx = contextMenu.pageIndex;
    setContextMenu(null);
    try {
      await setChapterPageAsCover(payload.chapter.id, pageIdx, target);
      onCoverUpdated();
      showToast(target === "work" ? "已设为作品封面" : "已设为篇目封面");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "设置封面失败");
    }
  };

  const handleExportPage = async () => {
    if (!payload || !contextMenu) return;
    const { pageIndex, entryName } = contextMenu;
    setContextMenu(null);
    const baseName =
      entryName.split(/[\\/]/).pop() || `page_${pageIndex + 1}.png`;
    try {
      const saved = await exportChapterPageWithDialog(
        payload.chapter.id,
        pageIndex,
        baseName,
      );
      if (saved) showToast("已导出原图");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "导出失败");
    }
  };

  const handleCopyPage = async () => {
    if (!payload || !contextMenu) return;
    const url = chapterPageUrl(payload.chapter.id, contextMenu.pageIndex, false);
    setContextMenu(null);
    try {
      await copyImageUrlToClipboard(url);
      showToast("已复制到剪贴板");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "复制失败");
    }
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

  const visibleSpreadPages =
    mode === "smart_spread" && activeSpread
      ? visualOrderForSpread(activeSpread, direction)
      : [currentPage];

  const isDualSpreadActive =
    mode === "smart_spread" && visibleSpreadPages.length === 2;

  return (
    <div
      className={`fixed inset-0 z-50 flex flex-col overflow-hidden text-on-surface select-none ${bgClass}`}
      style={
        bgMode === "adaptive" && adaptiveColor
          ? {
              backgroundColor: adaptiveColor,
              transition: "background-color 280ms ease",
            }
          : undefined
      }
      onClick={() => setContextMenu(null)}
      onWheel={handleWheel}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      {/* 顶部悬浮工具栏 */}
      <header
        className={`absolute top-0 right-0 left-0 z-30 flex h-13 items-center justify-between gap-3 bg-surface-container-lowest/88 px-4 backdrop-blur-md transition-transform duration-200 ${
          hudVisible || overviewOpen || episodesOpen
            ? "translate-y-0"
            : "-translate-y-full"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={handleCloseSafely}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface hover:bg-surface-container-high"
            title="返回 (Esc)"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>

          {payload && (
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-on-surface">
                {payload.chapter.display_title}
              </div>
              {payload.chapter.work_title !== payload.chapter.display_title && (
                <div className="truncate text-[11px] text-on-surface-variant">
                  {payload.chapter.work_title}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {/* 选集 + 上/下一集（多篇时显示快捷翻集） */}
          {workChapters.length > 0 && (
            <div className="flex items-center rounded-full bg-surface-container p-0.5">
              {workChapters.length > 1 && (
                <button
                  type="button"
                  disabled={!prevEpisode}
                  onClick={() => prevEpisode && handleSwitchEpisode(prevEpisode)}
                  title="上一集 ([)"
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setOverviewOpen(false);
                  setSettingsOpen(false);
                  setEpisodesOpen((v) => !v);
                }}
                title="选集目录 (C)"
                className={`flex h-7 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors ${
                  episodesOpen
                    ? "bg-secondary-container text-on-secondary-container"
                    : "text-on-surface hover:bg-surface-container-high"
                }`}
              >
                <ListVideo className="h-3.5 w-3.5" />
                <span>
                  选集
                  {workChapters.length > 1 && currentEpisodeIndex >= 0
                    ? ` ${currentEpisodeIndex + 1}/${workChapters.length}`
                    : ""}
                </span>
              </button>
              {workChapters.length > 1 && (
                <button
                  type="button"
                  disabled={!nextEpisode}
                  onClick={() => nextEpisode && handleSwitchEpisode(nextEpisode)}
                  title="下一集 (])"
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:text-on-surface disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {/* 全局缩略页网格总览开关 */}
          {pages.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setEpisodesOpen(false);
                setSettingsOpen(false);
                setOverviewOpen((v) => !v);
              }}
              title="全局缩略页网格总览 (V)"
              className={`flex h-8 cursor-pointer items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors ${
                overviewOpen
                  ? "bg-secondary-container text-on-secondary-container"
                  : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
              }`}
            >
              <Grid2x2 className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">缩略页</span>
            </button>
          )}

          {/* 模式切换 */}
          <div className="flex items-center rounded-full bg-surface-container p-0.5">
            {(
              [
                { id: "smart_spread", icon: Columns2, label: "双页" },
                { id: "single", icon: Square, label: "单页" },
                { id: "webtoon", icon: ScrollText, label: "条漫" },
              ] as const
            ).map(({ id, icon: Icon, label }) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setMode(id);
                  resetZoom();
                  if (payload) {
                    void patchWork(payload.chapter.work_id, {
                      reading_mode: id,
                    });
                  }
                }}
                className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                  mode === id
                    ? "bg-secondary-container text-on-secondary-container"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="hidden xl:inline">{label}</span>
              </button>
            ))}
          </div>

          {mode === "smart_spread" && (
            <>
              <button
                type="button"
                onClick={toggleSpreadOffset}
                title="切换封面单独成页 / 修正跨页错位 (O)"
                className={`cursor-pointer rounded-full px-2 py-1 text-xs font-medium transition-colors ${
                  spreadOffset === 1
                    ? "bg-surface-container-high text-on-surface"
                    : "bg-primary-container text-on-primary-container"
                }`}
              >
                偏移:{spreadOffset}
              </button>

              <button
                type="button"
                onClick={toggleDirection}
                title="切换翻页方向 RTL / LTR"
                className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-2 py-1 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
                {direction.toUpperCase()}
              </button>
            </>
          )}

          {/* Mihon 章节级 ❤️ 好本子 / 🚩 标记 */}
          <button
            type="button"
            onClick={() => void handleToggleGoodDoujin()}
            title={isGoodDoujin ? "移出好本子 (B)" : "标为好本子 (B)"}
            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
              isGoodDoujin
                ? "bg-surface-container-highest text-good-doujin"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <Heart
              className="h-4 w-4"
              fill={isGoodDoujin ? "currentColor" : "none"}
            />
          </button>

          <button
            type="button"
            onClick={() => void handleToggleFlag()}
            title={isFlagged ? "取消标记 (K)" : "添加标记 (K)"}
            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
              isFlagged
                ? "bg-surface-container-highest text-flag"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <Flag
              className="h-3.5 w-3.5"
              fill={isFlagged ? "currentColor" : "none"}
            />
          </button>

          {/* 双随机池：普通筛选池 (R) + 好本子池 (G) + 回退 */}
          {canStepBackRandom && (
            <button
              type="button"
              onClick={handleTriggerRandomBack}
              title="退回上一随机 (Shift+R / Backspace)"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}

          {payload && (
            <>
              <button
                type="button"
                onClick={() => handleTriggerRandom("filtered")}
                title="普通筛选池随机下一本 (R)"
                className="flex h-8 cursor-pointer items-center gap-1 rounded-full bg-primary px-2.5 text-xs font-medium text-on-primary hover:opacity-90"
              >
                <Shuffle className="h-3.5 w-3.5" />
                <span className="hidden md:inline">换本</span>
              </button>
              <button
                type="button"
                onClick={() => handleTriggerRandom("good_doujin")}
                title="好本子随机池下一本 (G)"
                className="flex h-8 cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-2.5 text-xs font-medium text-good-doujin hover:bg-surface-container-highest"
              >
                <Dices className="h-3.5 w-3.5" />
                <span className="hidden lg:inline">好本</span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => {
              setOverviewOpen(false);
              setEpisodesOpen(false);
              setSettingsOpen((v) => !v);
            }}
            title="阅读显示与双页分界设置"
            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
              settingsOpen
                ? "bg-secondary-container text-on-secondary-container"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <SlidersHorizontal className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={() => void handleToggleFullscreen()}
            title="全屏 (F)"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
          </button>
        </div>
      </header>

      {/* 画质与显示微调面板 */}
      {settingsOpen && (
        <aside
          onClick={(e) => e.stopPropagation()}
          className="absolute top-15 right-4 z-40 flex w-72 flex-col gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high/95 p-4 text-xs shadow-xl backdrop-blur-md"
        >
          {mode === "smart_spread" && (
            <div>
              <div className="mb-2 text-on-surface-variant">双页中缝分界感</div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: "none", label: "无" },
                    { id: "line", label: "细线" },
                    { id: "spine", label: "书脊阴影" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => updateDividerMode(opt.id)}
                    className={`cursor-pointer rounded-lg py-1.5 font-medium transition-colors ${
                      dividerMode === opt.id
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

          <div>
            <div className="mb-2 text-on-surface-variant">画布背景</div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: "black", label: "纯黑" },
                  { id: "gray", label: "深灰" },
                  { id: "adaptive", label: "边缘取色" },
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

          {mode === "single" && (
            <div>
              <div className="mb-2 text-on-surface-variant">单页适配</div>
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
                      resetZoom();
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
              <div className="mb-1.5 flex justify-between text-on-surface-variant">
                <span>条漫最大宽度</span>
                <span className="font-mono text-on-surface">
                  {webtoonMaxWidth}px
                </span>
              </div>
              <input
                type="range"
                min={640}
                max={1600}
                step={80}
                value={webtoonMaxWidth}
                onChange={(e) => setWebtoonMaxWidth(Number(e.target.value))}
                className="w-full accent-primary"
              />
            </div>
          )}

          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-on-surface">
              <Crop className="h-3.5 w-3.5 text-primary" />
              自动裁白边 / 黑边
            </span>
            <button
              type="button"
              onClick={() => updateAutoCrop(!autoCrop)}
              className={`cursor-pointer rounded-full px-3 py-1 font-medium transition-colors ${
                autoCrop
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container text-on-surface-variant"
              }`}
            >
              {autoCrop ? "开启" : "关闭"}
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
              onChange={(e) => setBrightness(Number(e.target.value))}
              className="w-full accent-primary"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between text-on-surface-variant">
              <span>暖色护眼</span>
              <span className="font-mono text-on-surface">{warmth}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={45}
              value={warmth}
              onChange={(e) => setWarmth(Number(e.target.value))}
              className="w-full accent-primary"
            />
          </div>

          <div className="flex items-center justify-between border-t border-outline-variant/40 pt-3">
            <span className="text-on-surface-variant">
              缩放 {Math.round(zoom * 100)}%
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))
                }
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg bg-surface-container text-on-surface"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={resetZoom}
                className="cursor-pointer rounded-lg bg-surface-container px-2 py-1 text-on-surface"
              >
                100%
              </button>
              <button
                type="button"
                onClick={() =>
                  setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))
                }
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg bg-surface-container text-on-surface"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </aside>
      )}

      {/* 选集侧滑抽屉（作品内全部篇目，带缩略封面/进度/标记） */}
      {episodesOpen && payload && (
        <div
          onClick={() => setEpisodesOpen(false)}
          className="fixed inset-0 top-13 z-40 flex justify-end bg-surface-container-lowest/55 backdrop-blur-xs"
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="flex h-full w-96 max-w-full flex-col border-l border-outline-variant/60 bg-surface-container/98 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-outline-variant/50 px-4 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold text-on-surface">
                  选集（{workChapters.length}）
                </div>
                <div className="truncate text-[11px] text-on-surface-variant">
                  {payload.chapter.work_title}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEpisodesOpen(false)}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
              <div className="flex flex-col gap-1.5">
                {workChapters.map((ch, idx) => {
                  const active = ch.id === chapterId;
                  const prog = computeChapterProgressUi(
                    ch.read_page,
                    ch.page_count,
                    ch.is_read,
                    Boolean(ch.last_read_at),
                  );
                  return (
                    <button
                      key={ch.id}
                      ref={active ? activeEpisodeRef : undefined}
                      type="button"
                      onClick={() => handleSwitchEpisode(ch)}
                      className={`flex w-full cursor-pointer items-center gap-3 rounded-xl p-2 text-left transition-colors ${
                        active
                          ? "bg-secondary-container/80 ring-1 ring-primary"
                          : "bg-surface-container-low hover:bg-surface-container-high"
                      }`}
                    >
                      <div className="relative h-16 w-11 shrink-0 overflow-hidden rounded-md">
                        <CoverImage
                          src={chapterCoverUrl(ch.id, ch.updated_at)}
                          alt={ch.display_title}
                          className={`h-full w-full ${
                            ch.is_read && !active ? "opacity-55" : ""
                          }`}
                        />
                        <span className="absolute top-0.5 left-0.5 rounded bg-cover-badge-bg px-1 font-mono text-[9px] text-cover-badge-fg">
                          {idx + 1}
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
                          {prog ? (
                            <span className="font-mono">
                              {prog.readPages}/{prog.totalPages} 页
                            </span>
                          ) : (
                            <span className="uppercase">{ch.source_type}</span>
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

                        {prog && prog.percent > 0 && (
                          <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-surface-container-highest">
                            <div
                              className={`h-full ${
                                ch.is_read ? "bg-tertiary" : "bg-primary"
                              }`}
                              style={{ width: `${prog.percent}%` }}
                            />
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          </aside>
        </div>
      )}

      {/* 全局缩略页网格总览浮层（多列铺开全部页面，点击直达） */}
      {overviewOpen && payload && pages.length > 0 && (
        <div
          onClick={() => setOverviewOpen(false)}
          className="fixed inset-0 top-13 z-40 flex flex-col bg-surface-container-lowest/94 backdrop-blur-md"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex items-center justify-between border-b border-outline-variant/50 px-6 py-3"
          >
            <div className="flex items-center gap-3 text-xs">
              <span className="text-sm font-semibold text-on-surface">
                缩略页总览
              </span>
              <span className="font-mono text-on-surface-variant">
                当前第 {currentPage + 1} / {pages.length} 页
              </span>
            </div>
            <button
              type="button"
              onClick={() => setOverviewOpen(false)}
              className="flex h-8 cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 text-xs text-on-surface hover:bg-surface-container-highest"
            >
              <X className="h-3.5 w-3.5" />
              关闭 (V)
            </button>
          </div>

          <div
            onClick={(e) => e.stopPropagation()}
            className="min-h-0 flex-1 overflow-y-auto p-6"
          >
            <div className="mx-auto grid max-w-7xl grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-3.5">
              {pages.map((p) => {
                const isActive =
                  mode === "smart_spread" && activeSpread
                    ? activeSpread.pages.includes(p.index)
                    : p.index === currentPage;
                return (
                  <button
                    key={p.index}
                    type="button"
                    onClick={() => {
                      jumpToPageByUser(p.index);
                      setOverviewOpen(false);
                    }}
                    className={`group relative flex cursor-pointer flex-col overflow-hidden rounded-lg bg-surface-container p-1.5 transition-all ${
                      isActive
                        ? "bg-primary-container/60 ring-2 ring-primary"
                        : "hover:bg-surface-container-high"
                    }`}
                  >
                    <div className="relative flex aspect-[2/3] w-full items-center justify-center overflow-hidden rounded bg-surface-container-lowest">
                      <img
                        src={chapterPageUrl(payload.chapter.id, p.index, true)}
                        alt={`第 ${p.index + 1} 页`}
                        loading="lazy"
                        className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                      <span className="absolute top-1 left-1 rounded bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] font-medium text-cover-badge-fg">
                        {p.index + 1}
                      </span>
                      {p.is_landscape && (
                        <span className="absolute right-1 bottom-1 rounded bg-cover-badge-bg px-1 py-0.5 text-[9px] text-cover-badge-fg">
                          跨页
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 主画布区域 */}
      {loading && (
        <div className="flex flex-1 items-center justify-center text-xs text-on-surface-variant">
          正在加载页面尺寸…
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

      {!loading && !error && payload && pages.length > 0 && mode !== "webtoon" && (
        <div
          className={`relative flex flex-1 items-center justify-center overflow-hidden ${
            zoom > 1.01 ? "cursor-grab active:cursor-grabbing" : "cursor-default"
          }`}
          onMouseDown={handleMouseDown}
          onDoubleClick={() => void handleToggleFullscreen()}
          onClick={(e) => {
            if (zoom > 1.01 || contextMenu) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = (e.clientX - rect.left) / rect.width;
            if (ratio < 0.3) {
              stepPage(direction === "rtl" ? 1 : -1);
            } else if (ratio > 0.7) {
              stepPage(direction === "rtl" ? -1 : 1);
            } else {
              setHudVisible((v) => !v);
            }
          }}
        >
          <div
            className="flex h-full w-full items-center justify-center"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: "center center",
              transition: dragRef.current.active
                ? "none"
                : "transform 120ms ease-out",
            }}
          >
            {isDualSpreadActive ? (
              <div
                className={`flex h-full w-full items-center justify-center ${
                  dividerMode === "spine" ? "gap-[6px]" : "gap-0"
                }`}
              >
                {visibleSpreadPages.map((pageIdx, pos) => {
                  const pageMeta = pages[pageIdx];
                  const url = chapterPageUrl(payload.chapter.id, pageIdx, false);
                  return (
                    <div
                      key={`${payload.chapter.id}-${pageIdx}`}
                      className={`flex h-full max-w-[calc(50%-3px)] items-center overflow-hidden ${
                        pos === 0 ? "justify-end" : "justify-start"
                      }`}
                    >
                      {/* 包裹层贴合图片实际尺寸，以便书脊内侧微阴影精准贴在纸页边缘 */}
                      <div className="relative flex h-full max-h-full items-center">
                        <img
                          src={url}
                          alt={pageMeta?.entry_name ?? `第 ${pageIdx + 1} 页`}
                          crossOrigin="anonymous"
                          draggable={false}
                          onLoad={(e) =>
                            handlePageImageLoad(pageIdx, url, e.currentTarget)
                          }
                          onContextMenu={(e) =>
                            openPageContextMenu(
                              e,
                              pageIdx,
                              pageMeta?.entry_name ?? `page_${pageIdx + 1}.png`,
                            )
                          }
                          className="max-h-full max-w-full object-contain"
                          style={getCropStyle(pageIdx)}
                        />
                        {dividerMode === "spine" && (
                          <div
                            aria-hidden="true"
                            className={`pointer-events-none absolute top-0 bottom-0 w-7 ${
                              pos === 0
                                ? "right-0 reader-spine-shadow-left"
                                : "left-0 reader-spine-shadow-right"
                            }`}
                          />
                        )}
                        {dividerMode === "line" && pos === 0 && (
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute top-0 right-0 bottom-0 w-px bg-reader-spine-line"
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              (() => {
                const pageIdx = visibleSpreadPages[0] ?? currentPage;
                const pageMeta = pages[pageIdx];
                const url = chapterPageUrl(payload.chapter.id, pageIdx, false);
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
                      key={`${payload.chapter.id}-${pageIdx}`}
                      src={url}
                      alt={pageMeta?.entry_name ?? `第 ${pageIdx + 1} 页`}
                      crossOrigin="anonymous"
                      draggable={false}
                      onLoad={(e) =>
                        handlePageImageLoad(pageIdx, url, e.currentTarget)
                      }
                      onContextMenu={(e) =>
                        openPageContextMenu(
                          e,
                          pageIdx,
                          pageMeta?.entry_name ?? `page_${pageIdx + 1}.png`,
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
      {!loading && !error && payload && pages.length > 0 && mode === "webtoon" && (
        <div
          ref={webtoonContainerRef}
          className="flex-1 overflow-y-auto px-4 py-14"
          onDoubleClick={() => void handleToggleFullscreen()}
          onClick={() => setHudVisible((v) => !v)}
        >
          <div
            className="mx-auto flex flex-col items-center"
            style={{ maxWidth: `${webtoonMaxWidth}px` }}
          >
            {pages.map((p) => {
              const url = chapterPageUrl(payload.chapter.id, p.index, false);
              return (
                <div
                  key={p.index}
                  data-page-index={p.index}
                  className="w-full overflow-hidden"
                >
                  <img
                    src={url}
                    alt={p.entry_name}
                    loading="lazy"
                    decoding="async"
                    crossOrigin="anonymous"
                    draggable={false}
                    onLoad={(e) =>
                      handlePageImageLoad(p.index, url, e.currentTarget)
                    }
                    onContextMenu={(e) =>
                      openPageContextMenu(e, p.index, p.entry_name)
                    }
                    className="block w-full"
                    style={getCropStyle(p.index)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 底部进度条与可锁定缩略图条 */}
      <footer
        onClick={(e) => e.stopPropagation()}
        className={`absolute right-0 bottom-0 left-0 z-30 flex flex-col bg-surface-container-lowest/92 backdrop-blur-md transition-transform duration-200 ${
          hudVisible && !overviewOpen ? "translate-y-0" : "translate-y-full"
        }`}
      >
        {thumbStripPinned && payload && pages.length > 0 && (
          <div
            ref={thumbStripRef}
            onWheel={(e) => {
              if (Math.abs(e.deltaY) > 0 && thumbStripRef.current) {
                e.stopPropagation();
                thumbStripRef.current.scrollLeft += e.deltaY;
              }
            }}
            className="flex gap-2 overflow-x-auto border-b border-outline-variant/40 px-4 py-2"
          >
            {mode === "smart_spread"
              ? spreads.map((slot) => {
                  const isCurrent = slot.spreadIndex === currentSpreadIndex;
                  const ordered = visualOrderForSpread(slot, direction);
                  return (
                    <button
                      key={slot.spreadIndex}
                      type="button"
                      data-thumb-active={isCurrent ? "1" : "0"}
                      onClick={() => jumpToPageByUser(slot.pages[0])}
                      className={`flex shrink-0 cursor-pointer flex-col items-center gap-1 rounded-lg p-1 transition-colors ${
                        isCurrent
                          ? "bg-primary-container ring-1 ring-primary"
                          : "hover:bg-surface-container-high"
                      }`}
                    >
                      <div className="flex h-20 items-center gap-0.5 overflow-hidden rounded">
                        {ordered.map((pIdx) => (
                          <img
                            key={pIdx}
                            src={chapterPageUrl(payload.chapter.id, pIdx, true)}
                            alt={`第 ${pIdx + 1} 页`}
                            loading="lazy"
                            className="h-full w-auto object-cover"
                          />
                        ))}
                      </div>
                      <span className="font-mono text-[10px] text-on-surface-variant">
                        {formatSpreadLabel(slot)}
                      </span>
                    </button>
                  );
                })
              : pages.map((p) => {
                  const isCurrent = p.index === currentPage;
                  return (
                    <button
                      key={p.index}
                      type="button"
                      data-thumb-active={isCurrent ? "1" : "0"}
                      onClick={() => jumpToPageByUser(p.index)}
                      className={`flex shrink-0 cursor-pointer flex-col items-center gap-1 rounded-lg p-1 transition-colors ${
                        isCurrent
                          ? "bg-primary-container ring-1 ring-primary"
                          : "hover:bg-surface-container-high"
                      }`}
                    >
                      <img
                        src={chapterPageUrl(payload.chapter.id, p.index, true)}
                        alt={`第 ${p.index + 1} 页`}
                        loading="lazy"
                        className="h-20 w-auto rounded object-cover"
                      />
                      <span className="font-mono text-[10px] text-on-surface-variant">
                        {p.index + 1}
                      </span>
                    </button>
                  );
                })}
          </div>
        )}

        {/* 进度滑条与快捷开关 */}
        {payload && pages.length > 0 && (
          <div className="flex h-11 items-center gap-3 px-4">
            <button
              type="button"
              onClick={toggleThumbStripPinned}
              className={`flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors ${
                thumbStripPinned
                  ? "bg-secondary-container text-on-secondary-container"
                  : "bg-surface-container-high text-on-surface-variant hover:text-on-surface"
              }`}
              title="展开/收起底部缩略图条 (T)"
            >
              <Images className="h-3.5 w-3.5" />
              <span className="font-mono">
                {mode === "smart_spread" && activeSpread
                  ? `${formatSpreadLabel(activeSpread)} / ${pages.length}`
                  : `${currentPage + 1} / ${pages.length}`}
              </span>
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

            <button
              type="button"
              onClick={() => setOverviewOpen(true)}
              title="展开全局多列缩略页网格 (V)"
              className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-2.5 text-[11px] font-medium text-on-surface hover:bg-surface-container-highest"
            >
              <Grid2x2 className="h-3 w-3" />
              全局页
            </button>

            <span className="hidden shrink-0 text-[11px] text-on-surface-variant xl:inline">
              T 缩略条 · V 总览 · C 选集 · R/G 随机 · B 好本子
            </span>
          </div>
        )}
      </footer>

      {/* 单页右键工具菜单 */}
      {contextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 flex w-48 flex-col overflow-hidden rounded-xl border border-outline-variant/60 bg-surface-container-high p-1.5 text-xs shadow-2xl"
        >
          <div className="px-2.5 py-1 text-[11px] text-on-surface-variant">
            第 {contextMenu.pageIndex + 1} 页
          </div>
          <button
            type="button"
            onClick={() => void handleSetCover("work")}
            className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-on-surface hover:bg-surface-container-highest"
          >
            <ImageIcon className="h-3.5 w-3.5 text-primary" />
            设为作品封面
          </button>
          <button
            type="button"
            onClick={() => void handleSetCover("chapter")}
            className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-on-surface hover:bg-surface-container-highest"
          >
            <ImageIcon className="h-3.5 w-3.5 text-on-surface-variant" />
            设为篇目封面
          </button>
          <button
            type="button"
            onClick={() => void handleExportPage()}
            className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-on-surface hover:bg-surface-container-highest"
          >
            <Download className="h-3.5 w-3.5 text-on-surface-variant" />
            导出原图
          </button>
          <button
            type="button"
            onClick={() => void handleCopyPage()}
            className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-on-surface hover:bg-surface-container-highest"
          >
            <Copy className="h-3.5 w-3.5 text-on-surface-variant" />
            复制图片到剪贴板
          </button>
        </div>
      )}

      {/* 极简轻反馈气泡 */}
      {toast && (
        <div className="pointer-events-none fixed bottom-16 left-1/2 z-50 -translate-x-1/2 rounded-full bg-surface-container-highest/95 px-4 py-1.5 text-xs font-medium text-on-surface shadow-lg">
          {toast}
        </div>
      )}
    </div>
  );
}
