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

/** 暖金高对比多选样式常量（复用主题 --md-secondary，零昂贵模糊阴影，天然与键盘导航 primary 焦点框区分） */
export const SELECTED_GRID_CARD_CLASS =
  "ring-[2.5px] ring-secondary ring-offset-2 ring-offset-background";
export const SELECTED_LIST_ROW_CLASS =
  "bg-secondary/16 ring-1 ring-inset ring-secondary/75";
export const SELECTED_CHECK_BADGE_CLASS =
  "border-secondary bg-secondary text-on-secondary shadow-sm";
export const UNSELECTED_CHECK_BADGE_CLASS =
  "border-cover-badge-fg/80 bg-cover-badge-bg/85";
export const SELECTED_COVER_TINT_CLASS =
  "pointer-events-none absolute inset-0 bg-secondary/14";

interface UseMarqueeSelectionOptions<TId extends number | string> {
  containerRef: RefObject<HTMLElement | null>;
  orderedIds: TId[];
  parseId: (raw: string) => TId | null;
  disabled?: boolean;
}

interface CardContentBounds<TId> {
  id: TId;
  el: HTMLElement;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

/**
 * 桌面原生级 120fps 空白区域框选（Rubber-band Marquee）+ Ctrl/Shift/Ctrl+A/Esc 多选状态机：
 * - 拖动框选全过程 **零 React 重渲染**：选框矩形、实时命中计数与卡片高亮均通过增量 DOM 属性直绘；
 * - 起拖瞬间一次性拍取卡片内容坐标系快照，拖动帧内做纯内存浮点相交并由 rAF 合并高频指针事件；
 * - 仅对单帧内新进/刚出选框的 1~2 张卡片切换 `data-marquee-selected` 属性，松手瞬间一次性提交最终 Set。
 */
export function useMarqueeSelection<TId extends number | string>({
  containerRef,
  orderedIds,
  parseId,
  disabled = false,
}: UseMarqueeSelectionOptions<TId>) {
  const [selectedIds, setSelectedIds] = useState<Set<TId>>(new Set());
  const overlayRef = useRef<HTMLDivElement | null>(null);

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
    setSelectedIds((prev) => {
      const next = new Set(orderedRef.current);
      return setsEqual(prev, next) ? prev : next;
    });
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
    (
      e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
      id: TId,
    ): boolean => {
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
          const [start, end] =
            fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
          setSelectedIds((prev) => {
            const next = e.ctrlKey || e.metaKey ? new Set(prev) : new Set<TId>();
            for (let i = start; i <= end; i++) {
              next.add(list[i]);
            }
            return setsEqual(prev, next) ? prev : next;
          });
          return true;
        }
      }

      toggleId(id);
      return true;
    },
    [toggleId],
  );

  // 空白区域指针按下 -> 零重渲染增量 DOM 框选或清空多选
  const onContainerPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (disabled || e.button !== 0) return;
      const container = containerRef.current;
      if (!container) return;

      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        target.closest(
          "[data-selectable-card], button, a, input, select, textarea, [data-no-marquee]",
        )
      ) {
        return;
      }

      const startClientX = e.clientX;
      const startClientY = e.clientY;
      let containerRect = container.getBoundingClientRect();
      const startContentX =
        startClientX - containerRect.left + container.scrollLeft;
      const startContentY =
        startClientY - containerRect.top + container.scrollTop;
      const additive = e.ctrlKey || e.metaKey || e.shiftKey;
      const baseSelection = additive
        ? new Set(selectedRef.current)
        : new Set<TId>();
      let dragging = false;
      let latestClientX = startClientX;
      let latestClientY = startClientY;
      let frameRafId: number | null = null;
      let needsUpdate = false;
      let cardSnapshots: CardContentBounds<TId>[] = [];
      let elById = new Map<TId, HTMLElement>();
      let previewIds = new Set<TId>();

      const captureSnapshots = () => {
        containerRect = container.getBoundingClientRect();
        const sl = container.scrollLeft;
        const st = container.scrollTop;
        const nodes =
          container.querySelectorAll<HTMLElement>("[data-selectable-id]");
        const list: CardContentBounds<TId>[] = [];
        const map = new Map<TId, HTMLElement>();
        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i];
          const rawId = node.dataset.selectableId;
          if (rawId === undefined) continue;
          const parsed = parseId(rawId);
          if (parsed === null) continue;
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          list.push({
            id: parsed,
            el: node,
            left: r.left - containerRect.left + sl,
            top: r.top - containerRect.top + st,
            right: r.right - containerRect.left + sl,
            bottom: r.bottom - containerRect.top + st,
          });
          map.set(parsed, node);
        }
        cardSnapshots = list;
        elById = map;

        // 标记容器进入纯 DOM 框选预览态（非叠加模式下视觉临时隐藏旧选中环）
        container.setAttribute("data-marquee-active", "true");
        previewIds = new Set<TId>(baseSelection);
        for (const id of previewIds) {
          elById.get(id)?.setAttribute("data-marquee-selected", "true");
        }
      };

      const hideOverlay = () => {
        const el = overlayRef.current;
        if (el) {
          el.style.display = "none";
        }
      };

      const renderOverlay = (
        left: number,
        top: number,
        width: number,
        height: number,
        count: number,
      ) => {
        const el = overlayRef.current;
        if (!el) return;
        if (width < 2 && height < 2) {
          el.style.display = "none";
          return;
        }
        el.style.display = "block";
        el.style.transform = `translate3d(${left}px, ${top}px, 0)`;
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;
        const badge = el.firstElementChild as HTMLElement | null;
        if (badge) {
          if (count > 0 && width >= 28 && height >= 22) {
            badge.style.display = "flex";
            badge.textContent = String(count);
          } else {
            badge.style.display = "none";
          }
        }
      };

      const updateSelectionBox = () => {
        const sl = container.scrollLeft;
        const st = container.scrollTop;
        const cr = containerRect;

        // 视口内绘制坐标
        const anchorViewportX = cr.left + startContentX - sl;
        const anchorViewportY = cr.top + startContentY - st;
        const pointerViewportX = Math.max(
          cr.left,
          Math.min(cr.right, latestClientX),
        );
        const pointerViewportY = Math.max(
          cr.top,
          Math.min(cr.bottom, latestClientY),
        );

        const visLeft = Math.max(
          cr.left,
          Math.min(anchorViewportX, pointerViewportX),
        );
        const visTop = Math.max(
          cr.top,
          Math.min(anchorViewportY, pointerViewportY),
        );
        const visRight = Math.min(
          cr.right,
          Math.max(anchorViewportX, pointerViewportX),
        );
        const visBottom = Math.min(
          cr.bottom,
          Math.max(anchorViewportY, pointerViewportY),
        );

        // 内容坐标系相交判定（零 DOM 读取、零回流）
        const pointerContentX = pointerViewportX - cr.left + sl;
        const pointerContentY = pointerViewportY - cr.top + st;
        const cLeft = Math.min(startContentX, pointerContentX);
        const cTop = Math.min(startContentY, pointerContentY);
        const cRight = Math.max(startContentX, pointerContentX);
        const cBottom = Math.max(startContentY, pointerContentY);

        const next = new Set<TId>(baseSelection);
        for (let i = 0; i < cardSnapshots.length; i++) {
          const c = cardSnapshots[i];
          if (
            c.left < cRight &&
            c.right > cLeft &&
            c.top < cBottom &&
            c.bottom > cTop
          ) {
            next.add(c.id);
          }
        }

        // 纯增量 DOM 更新：只触碰本帧新进框/刚出框的卡片，零 React 重渲染！
        for (const id of next) {
          if (!previewIds.has(id)) {
            elById.get(id)?.setAttribute("data-marquee-selected", "true");
          }
        }
        for (const id of previewIds) {
          if (!next.has(id)) {
            elById.get(id)?.removeAttribute("data-marquee-selected");
          }
        }
        previewIds = next;

        renderOverlay(
          visLeft,
          visTop,
          Math.max(0, visRight - visLeft),
          Math.max(0, visBottom - visTop),
          next.size,
        );
      };

      const stepFrame = () => {
        if (!dragging) {
          frameRafId = null;
          return;
        }
        const edge = 48;
        let deltaY = 0;
        if (latestClientY < containerRect.top + edge) {
          deltaY = -Math.ceil(
            ((containerRect.top + edge - latestClientY) / edge) * 14,
          );
        } else if (latestClientY > containerRect.bottom - edge) {
          deltaY = Math.ceil(
            ((latestClientY - (containerRect.bottom - edge)) / edge) * 14,
          );
        }
        if (deltaY !== 0) {
          const before = container.scrollTop;
          container.scrollTop += deltaY;
          if (container.scrollTop !== before) {
            needsUpdate = true;
          }
        }
        if (needsUpdate) {
          needsUpdate = false;
          updateSelectionBox();
        }
        frameRafId = window.requestAnimationFrame(stepFrame);
      };

      const onContainerScroll = () => {
        if (dragging) {
          needsUpdate = true;
        }
      };

      const onMove = (ev: PointerEvent) => {
        latestClientX = ev.clientX;
        latestClientY = ev.clientY;
        const dx = ev.clientX - startClientX;
        const dy = ev.clientY - startClientY;
        if (!dragging && Math.hypot(dx, dy) >= 5) {
          dragging = true;
          document.body.style.userSelect = "none";
          if (!additive && selectedRef.current.size > 0) {
            selectedRef.current = new Set();
            setSelectedIds(new Set());
          }
          captureSnapshots();
          needsUpdate = true;
          if (frameRafId === null) {
            frameRafId = window.requestAnimationFrame(stepFrame);
          }
        } else if (dragging) {
          needsUpdate = true;
        }
      };

      const cleanup = () => {
        if (frameRafId !== null) {
          window.cancelAnimationFrame(frameRafId);
          frameRafId = null;
        }
        document.body.style.userSelect = "";
        hideOverlay();
        container.removeAttribute("data-marquee-active");
        for (const id of previewIds) {
          elById.get(id)?.removeAttribute("data-marquee-selected");
        }
        container.removeEventListener("scroll", onContainerScroll);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };

      const onUp = () => {
        const wasDragging = dragging;
        const finalSelection = new Set<TId>(previewIds);
        cleanup();
        if (wasDragging) {
          // 松手瞬间一次性提交最终选中集合，仅触发 1 次 React 更新
          if (!setsEqual(finalSelection, selectedRef.current)) {
            selectedRef.current = finalSelection;
            setSelectedIds(finalSelection);
          }
        } else if (!additive && selectedRef.current.size > 0) {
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
    overlayRef,
    marqueeRect: null as MarqueeRect | null,
    setSelectedIds,
    clearSelection,
    selectAll,
    invertSelection,
    toggleId,
    handleItemClick,
    onContainerPointerDown,
  };
}

export function MarqueeOverlay({
  overlayRef,
  rect,
}: {
  overlayRef?: RefObject<HTMLDivElement | null>;
  rect?: MarqueeRect | null;
}) {
  if (overlayRef) {
    return (
      <div
        ref={overlayRef}
        aria-hidden="true"
        className="pointer-events-none fixed top-0 left-0 z-50 rounded-sm border-2 border-secondary bg-secondary/20 shadow-[0_0_0_1px_rgba(0,0,0,0.45)] will-change-transform"
        style={{ display: "none" }}
      >
        <span
          className="absolute right-1 bottom-1 min-w-5 items-center justify-center rounded-full bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none font-bold text-on-secondary shadow"
          style={{ display: "none" }}
        />
      </div>
    );
  }
  if (!rect || (rect.width < 2 && rect.height < 2)) return null;
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed z-50 rounded-sm border-2 border-secondary bg-secondary/20 shadow-[0_0_0_1px_rgba(0,0,0,0.45)]"
      style={{
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      }}
    />
  );
}
