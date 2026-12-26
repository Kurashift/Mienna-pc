import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

export interface SwipePreviewState {
  id: number;
  dx: number;
  armed: "none" | "read" | "good_doujin";
}

export interface ReorderDragState {
  draggedId: number;
  previewIds: number[];
  pointerX: number;
  pointerY: number;
  offsetX: number;
  offsetY: number;
  cardWidth: number;
  cardHeight: number;
  hoveringWorkCover: boolean;
  hoveringFolderCover: boolean;
}

interface UseChapterGesturesOptions {
  containerRef: RefObject<HTMLElement | null>;
  orderedIds: number[];
  disabled?: boolean;
  reorderEnabled?: boolean;
  coverDropEnabled?: boolean;
  onSwipeRight: (chapterId: number) => void;
  onSwipeLeft: (chapterId: number) => void;
  onCommitOrder: (newOrderedIds: number[]) => void;
  onDropOnWorkCover?: (chapterId: number) => void;
  onDropOnFolderCover?: (chapterId: number) => void;
}

const HOLD_MS = 320;
const SWIPE_DEADZONE_PX = 12;
const DRAG_DEADZONE_PX = 14;
const SWIPE_TRIGGER_PX = 48;
const SWIPE_MAX_PX = 96;

/**
 * 篇目卡片三态零冲突指针状态机（短按阅读 / 左右横滑快捷标记 / 拖拽换位或拖至主封面替换）：
 * - 短按或轻微触摸板抖动（位移 < 12px 且未触发换位/横滑）：始终放行点击打开阅读器，绝不误吞点击；
 * - 水平拖动（位移 >= 12px 且 |dx| > |dy| * 1.45）：进入左右滑快捷标记
 *   （右滑 >= 48px 切换已读/未读，左滑 <= -48px 切换好本子；若继续左拖至左侧作品主封面区域则自动升格为「设为作品主封面」）；
 * - 原地按住 >= 320ms，或鼠标垂直/斜向拖动（>= 14px）：浮起进入拖拽模式，
 *   拖至其他篇目槽位松手保存手动排序，拖至左侧主封面松手直接将该篇封面设为作品主封面。
 */
export function useChapterGestures({
  containerRef,
  orderedIds,
  disabled = false,
  reorderEnabled = true,
  coverDropEnabled = true,
  onSwipeRight,
  onSwipeLeft,
  onCommitOrder,
  onDropOnWorkCover,
  onDropOnFolderCover,
}: UseChapterGesturesOptions) {
  const [swipeState, setSwipeState] = useState<SwipePreviewState | null>(null);
  const [reorderState, setReorderState] = useState<ReorderDragState | null>(null);

  const suppressClickUntilRef = useRef<number>(0);
  const orderedIdsRef = useRef<number[]>(orderedIds);
  orderedIdsRef.current = orderedIds;

  const callbacksRef = useRef({
    onSwipeRight,
    onSwipeLeft,
    onCommitOrder,
    onDropOnWorkCover,
    onDropOnFolderCover,
  });
  callbacksRef.current = {
    onSwipeRight,
    onSwipeLeft,
    onCommitOrder,
    onDropOnWorkCover,
    onDropOnFolderCover,
  };

  const shouldSuppressClick = useCallback(() => {
    return performance.now() < suppressClickUntilRef.current;
  }, []);

  const createCardPointerDown = useCallback(
    (chapterId: number) => (e: ReactPointerEvent<HTMLElement>) => {
      if (disabled || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a, input, [data-no-gesture]")) {
        return;
      }

      const canDrag = reorderEnabled || coverDropEnabled;
      const pointerType = e.pointerType;
      const cardEl = e.currentTarget;
      const cardRect = cardEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const grabOffsetX = startX - cardRect.left;
      const grabOffsetY = startY - cardRect.top;
      let latestX = startX;
      let latestY = startY;
      let maxMovedPx = 0;
      let phase: "pending" | "swiping" | "reordering" | "cancelled" = "pending";
      let currentDx = 0;
      const initialOrder = [...orderedIdsRef.current];
      let liveOrder = [...initialOrder];
      let hoveringWorkCover = false;
      let hoveringFolderCover = false;
      let scrollRafId: number | null = null;
      // 拖拽开始时按容器内容坐标快照静止槽位矩形，彻底斩断「FLIP 动画改变 DOMRect -> 误命中反换」的震荡死循环
      type StaticSlotRect = {
        left: number;
        top: number;
        right: number;
        bottom: number;
        width: number;
        height: number;
        cx: number;
        cy: number;
      };
      let slotRects: Array<StaticSlotRect | null> = [];

      const snapshotSlotRects = () => {
        const container = containerRef.current;
        if (!container) {
          slotRects = [];
          return;
        }
        const cr = container.getBoundingClientRect();
        const rects = new Array<StaticSlotRect | null>(initialOrder.length).fill(
          null,
        );
        const nodes = container.querySelectorAll<HTMLElement>(
          "[data-chapter-card-id]",
        );
        nodes.forEach((node) => {
          const cid = Number(node.dataset.chapterCardId);
          if (!Number.isFinite(cid)) return;
          const slotIdx = initialOrder.indexOf(cid);
          if (slotIdx < 0) return;
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return;
          let tx = 0;
          let ty = 0;
          const computedTransform = window.getComputedStyle(node).transform;
          if (computedTransform && computedTransform !== "none") {
            try {
              const matrix = new DOMMatrixReadOnly(computedTransform);
              tx = matrix.m41;
              ty = matrix.m42;
            } catch {
              // 忽略非标准 transform
            }
          }
          const left = r.left - tx - cr.left + container.scrollLeft;
          const top = r.top - ty - cr.top + container.scrollTop;
          rects[slotIdx] = {
            left,
            top,
            right: left + r.width,
            bottom: top + r.height,
            width: r.width,
            height: r.height,
            cx: left + r.width / 2,
            cy: top + r.height / 2,
          };
        });
        slotRects = rects;
      };

      const isOverSelector = (
        selector: string,
        clientX: number,
        clientY: number,
      ): boolean => {
        if (!coverDropEnabled) return false;
        const nodes = document.querySelectorAll<HTMLElement>(selector);
        // 略微放宽 8px 命中缓冲区，让拖到封面边缘或离屏悬浮槽也轻松吸附
        const pad = 8;
        for (const coverEl of nodes) {
          const r = coverEl.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.bottom <= 0 || r.top >= window.innerHeight) continue;
          if (
            clientX >= r.left - pad &&
            clientX <= r.right + pad &&
            clientY >= r.top - pad &&
            clientY <= r.bottom + pad
          ) {
            return true;
          }
        }
        return false;
      };

      const isOverWorkCover = (clientX: number, clientY: number): boolean =>
        isOverSelector("[data-cover-drop-work]", clientX, clientY);

      const isOverFolderCover = (clientX: number, clientY: number): boolean =>
        isOverSelector("[data-cover-drop-folder-panel]", clientX, clientY);

      const findTargetIndex = (clientX: number, clientY: number): number => {
        const container = containerRef.current;
        if (!container || slotRects.length === 0) return -1;
        const cr = container.getBoundingClientRect();
        const px = clientX - cr.left + container.scrollLeft;
        const py = clientY - cr.top + container.scrollTop;
        const currentIdx = liveOrder.indexOf(chapterId);

        // 1) 滞回锁定：指针仍在当前占位槽位内时绝不换位
        if (currentIdx >= 0) {
          const cur = slotRects[currentIdx];
          if (
            cur &&
            px >= cur.left &&
            px <= cur.right &&
            py >= cur.top &&
            py <= cur.bottom
          ) {
            return currentIdx;
          }
        }

        // 2) 目标槽位使用内缩热区（边缘 14%，上限 14px），杜绝停在两卡交界线上来回微抖
        let boundsLeft = Infinity;
        let boundsTop = Infinity;
        let boundsRight = -Infinity;
        let boundsBottom = -Infinity;

        for (let i = 0; i < slotRects.length; i++) {
          const s = slotRects[i];
          if (!s) continue;
          if (s.left < boundsLeft) boundsLeft = s.left;
          if (s.top < boundsTop) boundsTop = s.top;
          if (s.right > boundsRight) boundsRight = s.right;
          if (s.bottom > boundsBottom) boundsBottom = s.bottom;

          if (i === currentIdx) continue;
          const insetX = Math.min(s.width * 0.14, 14);
          const insetY = Math.min(s.height * 0.14, 14);
          if (
            px >= s.left + insetX &&
            px <= s.right - insetX &&
            py >= s.top + insetY &&
            py <= s.bottom - insetY
          ) {
            return i;
          }
        }

        // 3) 指针完全拖出网格外边界时，吸着到最近槽位（并带 16px 中心滞回偏置）
        if (
          px < boundsLeft ||
          px > boundsRight ||
          py < boundsTop ||
          py > boundsBottom
        ) {
          let bestIdx = -1;
          let bestDist = Infinity;
          let curDist = Infinity;
          for (let i = 0; i < slotRects.length; i++) {
            const s = slotRects[i];
            if (!s) continue;
            const d = Math.hypot(px - s.cx, py - s.cy);
            if (i === currentIdx) curDist = d;
            if (d < bestDist) {
              bestDist = d;
              bestIdx = i;
            }
          }
          if (bestIdx >= 0 && bestIdx !== currentIdx && bestDist < curDist - 16) {
            return bestIdx;
          }
        }

        return currentIdx;
      };

      const updateReorderPreview = () => {
        hoveringFolderCover = isOverFolderCover(latestX, latestY);
        hoveringWorkCover =
          !hoveringFolderCover && isOverWorkCover(latestX, latestY);
        const hoveringAnyCover = hoveringWorkCover || hoveringFolderCover;
        if (!hoveringAnyCover && reorderEnabled) {
          const targetIdx = findTargetIndex(latestX, latestY);
          const currentIdx = liveOrder.indexOf(chapterId);
          if (targetIdx >= 0 && currentIdx >= 0 && targetIdx !== currentIdx) {
            const next = [...liveOrder];
            next.splice(currentIdx, 1);
            next.splice(targetIdx, 0, chapterId);
            liveOrder = next;
          }
        }
        setReorderState({
          draggedId: chapterId,
          previewIds: hoveringAnyCover ? initialOrder : liveOrder,
          pointerX: latestX,
          pointerY: latestY,
          offsetX: grabOffsetX,
          offsetY: grabOffsetY,
          cardWidth: cardRect.width,
          cardHeight: cardRect.height,
          hoveringWorkCover,
          hoveringFolderCover,
        });
      };

      const stepAutoScroll = () => {
        if (phase !== "reordering") {
          scrollRafId = null;
          return;
        }
        const container = containerRef.current;
        if (container && !hoveringWorkCover && !hoveringFolderCover) {
          const rect = container.getBoundingClientRect();
          const edge = 64;
          let deltaY = 0;
          if (latestY < rect.top + edge) {
            deltaY = -Math.ceil(((rect.top + edge - latestY) / edge) * 14);
          } else if (latestY > rect.bottom - edge) {
            deltaY = Math.ceil(((latestY - (rect.bottom - edge)) / edge) * 14);
          }
          if (deltaY !== 0) {
            container.scrollTop += deltaY;
            updateReorderPreview();
          }
        }
        scrollRafId = window.requestAnimationFrame(stepAutoScroll);
      };

      const enterReordering = () => {
        if (!canDrag) return;
        window.clearTimeout(holdTimer);
        phase = "reordering";
        snapshotSlotRects();
        setSwipeState(null);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        updateReorderPreview();
        if (scrollRafId === null) {
          scrollRafId = window.requestAnimationFrame(stepAutoScroll);
        }
      };

      const holdTimer = window.setTimeout(() => {
        if (phase !== "pending" || !canDrag) return;
        enterReordering();
      }, HOLD_MS);

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX;
        latestY = ev.clientY;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        const dist = Math.hypot(dx, dy);
        if (dist > maxMovedPx) {
          maxMovedPx = dist;
        }

        if (phase === "pending") {
          if (dist < SWIPE_DEADZONE_PX) {
            return;
          }
          if (Math.abs(dx) > Math.abs(dy) * 1.45) {
            window.clearTimeout(holdTimer);
            phase = "swiping";
            document.body.style.userSelect = "none";
          } else if (dist < DRAG_DEADZONE_PX) {
            return;
          } else if (pointerType === "mouse" && canDrag) {
            window.clearTimeout(holdTimer);
            // PC 桌面鼠标用户不会拖动卡片滚屏，竖向/斜向拖动超过死区后进入拖拽重排/换封面模式
            enterReordering();
            return;
          } else {
            window.clearTimeout(holdTimer);
            phase = "cancelled";
            cleanupListeners();
            return;
          }
        }

        if (phase === "swiping") {
          // 若用户直接将篇目卡片一路向左拖到作者主封面或合集封面区域，无缝升格为换封面模式
          if (
            canDrag &&
            (isOverWorkCover(latestX, latestY) ||
              isOverFolderCover(latestX, latestY))
          ) {
            enterReordering();
            return;
          }
          const damped =
            Math.sign(dx) * Math.min(SWIPE_MAX_PX, Math.abs(dx) * 0.85);
          currentDx = damped;
          const armed =
            damped >= SWIPE_TRIGGER_PX
              ? "read"
              : damped <= -SWIPE_TRIGGER_PX
                ? "good_doujin"
                : "none";
          setSwipeState({ id: chapterId, dx: damped, armed });
        } else if (phase === "reordering") {
          updateReorderPreview();
        }
      };

      const cleanupListeners = () => {
        window.clearTimeout(holdTimer);
        if (scrollRafId !== null) {
          window.cancelAnimationFrame(scrollRafId);
          scrollRafId = null;
        }
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
      };

      const onCancel = () => {
        cleanupListeners();
        setSwipeState(null);
        setReorderState(null);
      };

      const onUp = () => {
        const endedPhase = phase;
        const droppedOnFolderCover =
          hoveringFolderCover ||
          (endedPhase === "reordering" && isOverFolderCover(latestX, latestY));
        const droppedOnWorkCover =
          !droppedOnFolderCover &&
          (hoveringWorkCover ||
            (endedPhase === "reordering" && isOverWorkCover(latestX, latestY)));
        cleanupListeners();

        if (endedPhase === "swiping") {
          setSwipeState(null);
          if (Math.abs(currentDx) >= 20 || maxMovedPx >= 20) {
            suppressClickUntilRef.current = performance.now() + 260;
          }
          if (currentDx >= SWIPE_TRIGGER_PX) {
            callbacksRef.current.onSwipeRight(chapterId);
          } else if (currentDx <= -SWIPE_TRIGGER_PX) {
            callbacksRef.current.onSwipeLeft(chapterId);
          }
        } else if (endedPhase === "reordering") {
          setReorderState(null);
          const changed =
            reorderEnabled &&
            liveOrder.length === initialOrder.length &&
            liveOrder.some((id, idx) => id !== initialOrder[idx]);
          if (
            droppedOnFolderCover ||
            droppedOnWorkCover ||
            changed ||
            maxMovedPx >= 16
          ) {
            suppressClickUntilRef.current = performance.now() + 260;
          }
          if (droppedOnFolderCover && callbacksRef.current.onDropOnFolderCover) {
            callbacksRef.current.onDropOnFolderCover(chapterId);
            return;
          }
          if (droppedOnWorkCover && callbacksRef.current.onDropOnWorkCover) {
            callbacksRef.current.onDropOnWorkCover(chapterId);
            return;
          }
          if (changed) {
            callbacksRef.current.onCommitOrder(liveOrder);
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [disabled, reorderEnabled, coverDropEnabled, containerRef],
  );

  // 组件卸载保护
  useEffect(() => {
    return () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    };
  }, []);

  return {
    swipeState,
    reorderState,
    shouldSuppressClick,
    createCardPointerDown,
  };
}
