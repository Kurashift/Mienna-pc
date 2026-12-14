import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  Columns2,
  Copy,
  Crop,
  Download,
  Heart,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  RotateCcw,
  ScrollText,
  Shuffle,
  SlidersHorizontal,
  Square,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  chapterPageUrl,
  exportChapterPageWithDialog,
  fetchChapterPages,
  patchWork,
  setChapterPageAsCover,
  toggleAppFullscreen,
  updateChapterProgress,
  type ChapterPagesResponse,
} from "../api/client";
import {
  analyzeImageElement,
  copyImageUrlToClipboard,
  type PageVisualAnalysis,
} from "../reader/imageEffects";
import {
  buildSpreads,
  findSpreadIndexForPage,
  formatSpreadLabel,
  progressPageForSpread,
  visualOrderForSpread,
  type ReadingDirection,
  type ReadingMode,
} from "../reader/smartSpread";

export interface RandomHistoryEntry {
  chapterId: number;
  pageIndex: number;
}

type CanvasBgMode = "black" | "gray" | "adaptive";
type SingleFitMode = "height" | "width" | "original";

interface ReaderViewProps {
  chapterId: number;
  initialPage?: number;
  canStepBackRandom: boolean;
  onClose: () => void;
  onRandomNext: (currentWorkId: number, currentChapterId: number, currentPage: number) => void;
  onRandomBack: () => void;
  onCoverUpdated: () => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  pageIndex: number;
  entryName: string;
}

const DIRECTION_STORAGE_KEY = "mienna.reader.direction";
const BG_STORAGE_KEY = "mienna.reader.bg";
const CROP_STORAGE_KEY = "mienna.reader.autoCrop";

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
  const [favorite, setFavorite] = useState(false);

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
  const [pageVisuals, setPageVisuals] = useState<Record<number, PageVisualAnalysis>>({});

  // 浮层、缩略图条、设置面板、右键菜单与轻提示
  const [hudVisible, setHudVisible] = useState(true);
  const [thumbStripOpen, setThumbStripOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const toastTimerRef = useRef<number | null>(null);
  const wheelLockRef = useRef<number>(0);
  const progressTimerRef = useRef<number | null>(null);
  const webtoonContainerRef = useRef<HTMLDivElement>(null);
  const thumbStripRef = useRef<HTMLDivElement>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 1800);
  }, []);

  // 加载篇目页尺寸列表
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setPageVisuals({});
    setContextMenu(null);

    void fetchChapterPages(chapterId)
      .then((res) => {
        if (cancelled) return;
        setPayload(res);
        setMode(res.work_reading_mode || "smart_spread");
        setSpreadOffset(res.work_spread_offset);
        setFavorite(res.work_favorite);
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

  // 防抖持久化阅读进度
  useEffect(() => {
    if (!payload || pages.length === 0) return;
    const reportedPage =
      mode === "smart_spread" && activeSpread
        ? progressPageForSpread(activeSpread)
        : currentPage;

    if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    progressTimerRef.current = window.setTimeout(() => {
      void updateChapterProgress(payload.chapter.id, reportedPage);
    }, 300);

    return () => {
      if (progressTimerRef.current) window.clearTimeout(progressTimerRef.current);
    };
  }, [payload, pages.length, mode, activeSpread, currentPage]);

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

  // 条漫模式监听当前可视页
  useEffect(() => {
    if (mode !== "webtoon" || !webtoonContainerRef.current || pages.length === 0) {
      return;
    }
    const container = webtoonContainerRef.current;
    const observer = new IntersectionObserver(
      (entries) => {
        let bestIdx = -1;
        let bestRatio = 0;
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
            const idx = Number((entry.target as HTMLElement).dataset.pageIndex);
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
    return () => observer.disconnect();
  }, [mode, pages.length, chapterId]);

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const stepPage = useCallback(
    (delta: 1 | -1) => {
      if (pages.length === 0) return;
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
      // 忽略存储异常
    }
    showToast(next === "rtl" ? "从右到左 (日漫 RTL)" : "从左到右 (LTR)");
  }, [direction, showToast]);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      const next = await toggleAppFullscreen();
      setIsFullscreen(next);
    } catch {
      // 忽略
    }
  }, []);

  const handleToggleFavorite = useCallback(async () => {
    if (!payload) return;
    const next = !favorite;
    setFavorite(next);
    try {
      await patchWork(payload.chapter.work_id, { favorite: next });
    } catch {
      setFavorite(!next);
    }
  }, [payload, favorite]);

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
        if (settingsOpen) {
          setSettingsOpen(false);
          return;
        }
        if (isFullscreen) {
          void handleToggleFullscreen();
          return;
        }
        onClose();
        return;
      }

      if (mode !== "webtoon") {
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
      } else if (e.key === "r" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        if (payload) {
          onRandomNext(payload.chapter.work_id, payload.chapter.id, currentPage);
        }
      } else if (
        (e.key === "R" && e.shiftKey) ||
        e.key === "Backspace"
      ) {
        if (canStepBackRandom) {
          e.preventDefault();
          onRandomBack();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    contextMenu,
    settingsOpen,
    isFullscreen,
    mode,
    direction,
    payload,
    currentPage,
    canStepBackRandom,
    stepPage,
    resetZoom,
    handleToggleFullscreen,
    toggleSpreadOffset,
    cycleMode,
    onClose,
    onRandomNext,
    onRandomBack,
  ]);

  // 滚轮翻页 & Ctrl+滚轮缩放
  const handleWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 0.15 : -0.15;
      setZoom((z) => Math.max(0.5, Math.min(4, Number((z + factor).toFixed(2)))));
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

  return (
    <div
      className={`fixed inset-0 z-50 flex flex-col overflow-hidden text-on-surface select-none ${bgClass}`}
      style={
        bgMode === "adaptive" && adaptiveColor
          ? { backgroundColor: adaptiveColor, transition: "background-color 280ms ease" }
          : undefined
      }
      onClick={() => setContextMenu(null)}
      onWheel={handleWheel}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      {/* 顶部悬浮工具栏 */}
      <header
        className={`absolute top-0 right-0 left-0 z-30 flex h-13 items-center justify-between gap-4 bg-surface-container-lowest/85 px-4 backdrop-blur-md transition-transform duration-200 ${
          hudVisible ? "translate-y-0" : "-translate-y-full"
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onClose}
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
                    void patchWork(payload.chapter.work_id, { reading_mode: id });
                  }
                }}
                className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                  mode === id
                    ? "bg-secondary-container text-on-secondary-container"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          {mode === "smart_spread" && (
            <>
              <button
                type="button"
                onClick={toggleSpreadOffset}
                title="切换封面单独成页 / 修正跨页错位 (O)"
                className={`cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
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
                className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-2.5 py-1 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
                {direction.toUpperCase()}
              </button>
            </>
          )}

          {canStepBackRandom && (
            <button
              type="button"
              onClick={onRandomBack}
              title="退回随机历史上一本 (Shift+R / Backspace)"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}

          {payload && (
            <button
              type="button"
              onClick={() =>
                onRandomNext(payload.chapter.work_id, payload.chapter.id, currentPage)
              }
              title="随机换下一本 (R)"
              className="flex h-8 cursor-pointer items-center gap-1 rounded-full bg-primary px-3 text-xs font-medium text-on-primary hover:opacity-90"
            >
              <Shuffle className="h-3.5 w-3.5" />
              换本
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleToggleFavorite()}
            title={favorite ? "取消收藏" : "收藏"}
            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
              favorite
                ? "bg-primary-container text-on-primary-container"
                : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <Heart className="h-4 w-4" fill={favorite ? "currentColor" : "none"} />
          </button>

          <button
            type="button"
            onClick={() => setSettingsOpen((v) => !v)}
            title="画质与显示微调"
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
                <span className="font-mono text-on-surface">{webtoonMaxWidth}px</span>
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
            <span className="text-on-surface-variant">缩放 {Math.round(zoom * 100)}%</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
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
                onClick={() => setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))))}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg bg-surface-container text-on-surface"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </aside>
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
            onClick={onClose}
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
              transition: dragRef.current.active ? "none" : "transform 120ms ease-out",
            }}
          >
            {mode === "smart_spread" && visibleSpreadPages.length === 2 ? (
              <div className="flex h-full w-full items-center justify-center gap-0">
                {visibleSpreadPages.map((pageIdx, pos) => {
                  const pageMeta = pages[pageIdx];
                  const url = chapterPageUrl(payload.chapter.id, pageIdx, false);
                  return (
                    <div
                      key={`${payload.chapter.id}-${pageIdx}`}
                      className={`flex h-full max-w-[50%] items-center overflow-hidden ${
                        pos === 0 ? "justify-end" : "justify-start"
                      }`}
                    >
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

      {/* 底部热区：鼠标移到底边自动呼出缩略图条 */}
      <div
        className="fixed right-0 bottom-0 left-0 z-20 h-6"
        onMouseEnter={() => setThumbStripOpen(true)}
      />

      {/* 底部进度条与悬浮缩略图条 */}
      <footer
        onMouseLeave={() => setThumbStripOpen(false)}
        className={`absolute right-0 bottom-0 left-0 z-30 flex flex-col bg-surface-container-lowest/90 backdrop-blur-md transition-transform duration-200 ${
          hudVisible || thumbStripOpen ? "translate-y-0" : "translate-y-full"
        }`}
      >
        {thumbStripOpen && payload && pages.length > 0 && (
          <div
            ref={thumbStripRef}
            className="flex gap-2 overflow-x-auto border-b border-outline-variant/40 px-4 py-2.5"
          >
            {mode === "smart_spread"
              ? spreads.map((slot) => {
                  const isCurrent = slot.spreadIndex === currentSpreadIndex;
                  const ordered = visualOrderForSpread(slot, direction);
                  return (
                    <button
                      key={slot.spreadIndex}
                      type="button"
                      onClick={() => {
                        setCurrentPage(slot.pages[0]);
                        resetZoom();
                      }}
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
                      onClick={() => {
                        setCurrentPage(p.index);
                        resetZoom();
                        if (mode === "webtoon" && webtoonContainerRef.current) {
                          const target = webtoonContainerRef.current.querySelector(
                            `[data-page-index="${p.index}"]`,
                          );
                          target?.scrollIntoView({ behavior: "smooth" });
                        }
                      }}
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

        {/* 进度滑条 */}
        {payload && pages.length > 0 && (
          <div className="flex h-11 items-center gap-4 px-5">
            <button
              type="button"
              onClick={() => setThumbStripOpen((v) => !v)}
              className="shrink-0 cursor-pointer font-mono text-xs text-on-surface hover:text-primary"
              title="展开/收起缩略图导航条"
            >
              {mode === "smart_spread" && activeSpread
                ? `${formatSpreadLabel(activeSpread)} / ${pages.length}`
                : `${currentPage + 1} / ${pages.length}`}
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
                  if (target) setCurrentPage(target.pages[0]);
                } else {
                  setCurrentPage(v);
                  if (mode === "webtoon" && webtoonContainerRef.current) {
                    const node = webtoonContainerRef.current.querySelector(
                      `[data-page-index="${v}"]`,
                    );
                    node?.scrollIntoView();
                  }
                }
              }}
              className="flex-1 accent-primary"
            />

            <span className="hidden shrink-0 text-[11px] text-on-surface-variant md:inline">
              M 切模式 · O 纠偏 · R 换本 · F 全屏 · 右键设封面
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
