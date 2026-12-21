import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface UseMarqueeSelectionOptions<TId extends number | string> {
  containerRef: RefObject<HTMLElement | null>;
  orderedIds: TId[];
  parseId: (raw: string) => TId | null;
  disabled?: boolean;
}

/**
 * Windows 桌面式空白区域框选（Rubber-band Marquee）+ Ctrl/Shift/Ctrl+A/Esc 多选状态机。
 * - 仅在空白区域或卡片间隙按下左键拖动时启动框选，绝不与卡片内的点击/滑动/长按拖拽冲突；
 * - 支持多选态下点击勾选、Ctrl+点击进退、Shift+点击连选、Ctrl+A 全选、Esc 或点击空白退出。
 */
export function useMarqueeSelection<TId extends number | string>({
  containerRef,
  orderedIds,
  parseId,
  disabled = false,
}: UseMarqueeSelectionOptions<TId>) {
  const [selectedIds, setSelectedIds] = useState<Set<TId>>(new Set());
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);

  const anchorIdRef = useRef<TId | null>(null);
  const selectedRef = useRef<Set<TId>>(selectedIds);
  selectedRef.current = selectedIds;

  const orderedRef = useRef<TId[]>(orderedIds);
  orderedRef.current = orderedIds;

  // 若列表刷新后部分已选 ID 不再存在，静默裁剪
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(orderedIds);
      let changed = false;
      const next = new Set<TId>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [orderedIds]);

  const clearSelection = useCallback(() => {
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    anchorIdRef.current = null;
  }, []);

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(orderedRef.current));
  }, []);

  const invertSelection = useCallback(() => {
    setSelectedIds((prev) => {
      const next = new Set<TId>();
      for (const id of orderedRef.current) {
        if (!prev.has(id)) next.add(id);
      }
      return next;
    });
  }, []);

  const toggleId = useCallback((id: TId) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchorIdRef.current = id;
  }, []);

  // 键盘快捷键：Esc 退出多选，Ctrl+A 全选
  useEffect(() => {
    if (disabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape" && selectedRef.current.size > 0) {
        e.preventDefault();
        clearSelection();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "a" &&
        orderedRef.current.length > 0
      ) {
        e.preventDefault();
        selectAll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [disabled, clearSelection, selectAll]);

  /**
   * 卡片点击统一拦截器：返回 true 表示本次点击已被多选消耗（不应打开作品/阅读器）。
   */
  const handleItemClick = useCallback(
    (e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, id: TId): boolean => {
      const hasModifier = e.ctrlKey || e.metaKey || e.shiftKey;
      const inMode = selectedRef.current.size > 0;
      if (!inMode && !hasModifier) {
        return false;
      }

      if (e.shiftKey && anchorIdRef.current !== null) {
        const list = orderedRef.current;
        const fromIdx = list.indexOf(anchorIdRef.current);
        const toIdx = list.indexOf(id);
        if (fromIdx >= 0 && toIdx >= 0) {
          const [start, end] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          setSelectedIds((prev) => {
            const next = e.ctrlKey || e.metaKey ? new Set(prev) : new Set<TId>();
            for (let i = start; i <= end; i++) {
              next.add(list[i]);
            }
            return next;
          });
          return true;
        }
      }

      toggleId(id);
      return true;
    },
    [toggleId],
  );

  // 空白区域指针按下 -> 框选或清空多选
  const onContainerPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (disabled || e.button !== 0) return;
      const container = containerRef.current;
      if (!container) return;

      const target = e.target as HTMLElement | null;
      if (!target) return;
      // 仅当起手落在空白背景/网格间隙上才启动框选
      if (
        target.closest(
          "[data-selectable-card], button, a, input, select, textarea, [data-no-marquee]",
        )
      ) {
        return;
      }

      const startClientX = e.clientX;
      const startClientY = e.clientY;
      const startRect = container.getBoundingClientRect();
      // 记录起手点在滚动容器内容空间中的固定坐标，避免滚动或布局变化导致起点漂移
      const startContentX = startClientX - startRect.left + container.scrollLeft;
      const startContentY = startClientY - startRect.top + container.scrollTop;
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      const baseSelection = additive ? new Set(selectedRef.current) : new Set<TId>();
      let dragging = false;
      let latestClientX = startClientX;
      let latestClientY = startClientY;
      let scrollRafId: number | null = null;

      const updateSelectionBox = () => {
        const cr = container.getBoundingClientRect();
        const anchorViewportX = cr.left + startContentX - container.scrollLeft;
        const anchorViewportY = cr.top + startContentY - container.scrollTop;
        // 指针拖出滚动容器边界时，将逻辑端点也收束在合理范围内，并保留对滚出视口内容的命中
        const pointerViewportX = Math.max(cr.left, Math.min(cr.right, latestClientX));
        const pointerViewportY = Math.max(cr.top, Math.min(cr.bottom, latestClientY));

        const left = Math.min(anchorViewportX, pointerViewportX);
        const top = Math.min(anchorViewportY, pointerViewportY);
        const right = Math.max(anchorViewportX, pointerViewportX);
        const bottom = Math.max(anchorViewportY, pointerViewportY);

        // 视觉框选遮罩严格裁切在滚动容器可视视口内，绝不飞出到顶部标题栏之外
        const visLeft = Math.max(cr.left, left);
        const visTop = Math.max(cr.top, top);
        const visRight = Math.min(cr.right, right);
        const visBottom = Math.min(cr.bottom, bottom);

        if (visRight > visLeft && visBottom > visTop) {
          setMarqueeRect({
            left: visLeft,
            top: visTop,
            width: visRight - visLeft,
            height: visBottom - visTop,
          });
        } else {
          setMarqueeRect(null);
        }

        // 命中判定沿用未裁切的文档坐标映射，确保向下滚动后顶部滚出视口的已框选卡片不会丢失
        const next = new Set<TId>(baseSelection);
        const nodes = container.querySelectorAll<HTMLElement>("[data-selectable-id]");
        nodes.forEach((node) => {
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return;
          const intersects =
            r.left < right && r.right > left && r.top < bottom && r.bottom > top;
          if (intersects) {
            const rawId = node.dataset.selectableId;
            if (rawId !== undefined) {
              const parsed = parseId(rawId);
              if (parsed !== null) next.add(parsed);
            }
          }
        });
        setSelectedIds(next);
      };

      const onContainerScroll = () => {
        if (dragging) {
          updateSelectionBox();
        }
      };

      const stepAutoScroll = () => {
        if (!dragging) {
          scrollRafId = null;
          return;
        }
        const rect = container.getBoundingClientRect();
        const edge = 48;
        let deltaY = 0;
        if (latestClientY < rect.top + edge) {
          deltaY = -Math.ceil(((rect.top + edge - latestClientY) / edge) * 14);
        } else if (latestClientY > rect.bottom - edge) {
          deltaY = Math.ceil(((latestClientY - (rect.bottom - edge)) / edge) * 14);
        }
        if (deltaY !== 0) {
          const before = container.scrollTop;
          container.scrollTop += deltaY;
          if (container.scrollTop !== before) {
            updateSelectionBox();
          }
        }
        scrollRafId = window.requestAnimationFrame(stepAutoScroll);
      };

      const onMove = (ev: PointerEvent) => {
        latestClientX = ev.clientX;
        latestClientY = ev.clientY;
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (!dragging && Math.hypot(dx, dy) >= 5) {
          dragging = true;
          document.body.style.userSelect = "none";
          if (scrollRafId === null) {
            scrollRafId = window.requestAnimationFrame(stepAutoScroll);
          }
        }
        if (dragging) {
          updateSelectionBox();
        }
      };

      const cleanup = () => {
        if (scrollRafId !== null) {
          window.cancelAnimationFrame(scrollRafId);
          scrollRafId = null;
        }
        document.body.style.userSelect = "";
        setMarqueeRect(null);
        container.removeEventListener("scroll", onContainerScroll);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      const onUp = () => {
        const wasDragging = dragging;
        cleanup();
        if (!wasDragging && !additive && selectedRef.current.size > 0) {
          clearSelection();
        }
      };

      container.addEventListener("scroll", onContainerScroll, { passive: true });
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [disabled, containerRef, parseId, clearSelection],
  );

  return {
    selectedIds,
    selectionMode: selectedIds.size > 0,
    selectedCount: selectedIds.size,
    marqueeRect,
    setSelectedIds,
    clearSelection,
    selectAll,
    invertSelection,
    toggleId,
    handleItemClick,
    onContainerPointerDown,
  };
}

export function MarqueeOverlay({ rect }: { rect: MarqueeRect | null }) {
  if (!rect || (rect.width < 2 && rect.height < 2)) return null;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed z-50 rounded-xs border border-primary/80 bg-primary/15"
      style={{
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      }}
    />
  );
}
