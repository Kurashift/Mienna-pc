import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";

interface UseGridDensityOptions {
  scope: string;
  containerRef: RefObject<HTMLElement | null>;
  defaultWidth: number;
  minWidth?: number;
  maxWidth?: number;
  step?: number;
  disabled?: boolean;
}

function loadCardWidth(
  key: string,
  fallback: number,
  minWidth: number,
  maxWidth: number,
): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= minWidth && raw <= maxWidth) {
      return Math.round(raw);
    }
  } catch {
    // ignore
  }
  return fallback;
}

/**
 * 桌面宽屏专属：按住 Ctrl + 滚轮实时缩放画廊封面网格密度（自动按视图独立持久化）。
 */
export function useGridDensity({
  scope,
  containerRef,
  defaultWidth,
  minWidth = 112,
  maxWidth = 248,
  step = 14,
  disabled = false,
}: UseGridDensityOptions) {
  const storageKey = `mienna.grid.cardWidth.${scope}`;
  const [cardWidth, setCardWidth] = useState<number>(() =>
    loadCardWidth(storageKey, defaultWidth, minWidth, maxWidth),
  );
  const [densityToast, setDensityToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCardWidth(loadCardWidth(storageKey, defaultWidth, minWidth, maxWidth));
  }, [storageKey, defaultWidth, minWidth, maxWidth]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || disabled) return;

    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY < 0 ? step : -step;
      setCardWidth((prev) => {
        const next = Math.max(minWidth, Math.min(maxWidth, prev + delta));
        if (next === prev) return prev;
        try {
          localStorage.setItem(storageKey, String(next));
        } catch {
          // ignore
        }
        const availW = Math.max(240, el.clientWidth - 32);
        const estCols = Math.max(1, Math.floor((availW + 12) / (next + 12)));
        setDensityToast(`约 ${estCols} 列 · ${next}px`);
        if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = window.setTimeout(() => setDensityToast(null), 900);
        return next;
      });
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, [containerRef, disabled, minWidth, maxWidth, step, storageKey]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const gridStyle = useMemo<CSSProperties>(
    () => ({
      gridTemplateColumns: `repeat(auto-fill, minmax(${cardWidth}px, 1fr))`,
    }),
    [cardWidth],
  );

  return {
    cardWidth,
    gridStyle,
    densityToast,
  };
}
