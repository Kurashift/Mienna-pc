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
  cardWidth: number;
  cardHeight: number;
}

interface UseChapterGesturesOptions {
  containerRef: RefObject<HTMLElement | null>;
  orderedIds: number[];
  disabled?: boolean;
  reorderEnabled?: boolean;
  onSwipeRight: (chapterId: number) => void;
  onSwipeLeft: (chapterId: number) => void;
  onCommitOrder: (newOrderedIds: number[]) => void;
}

const HOLD_MS = 280;
const MOVE_CANCEL_PX = 8;
const SWIPE_LOCK_PX = 10;
const SWIPE_TRIGGER_PX = 56;
const SWIPE_MAX_PX = 96;

/**
 * 篇目卡片三态零冲突指针状态机（短按阅读 / 即时左右滑快捷操作 / 长按 280ms 拖拽排序）：
 * - 短按 (< 280ms 且位移 < 8px)：放行点击打开阅读器；
 * - 即时水平拖动 (< 280ms，|dx| >= 10px 且 |dx| > |dy| * 1.4)：取消长按，进入左右滑快捷标记
 *   （右滑 >= 56px 切换已读/未读，左滑 <= -56px 切换好本子）；
 * - 原地按住 >= 280ms (位移 < 8px)：浮起进入拖拽换位，松手仅当顺序实际变化才提交 custom_order。
 */
export function useChapterGestures({
  containerRef,
  orderedIds,
  disabled = false,
  reorderEnabled = true,
  onSwipeRight,
  onSwipeLeft,
  onCommitOrder,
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
  });
  callbacksRef.current = { onSwipeRight, onSwipeLeft, onCommitOrder };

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

      const cardEl = e.currentTarget;
      const cardRect = cardEl.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      let latestX = startX;
      let latestY = startY;
      let phase: "pending" | "swiping" | "reordering" | "cancelled" = "pending";
      let currentDx = 0;
      const initialOrder = [...orderedIdsRef.current];
      let liveOrder = [...initialOrder];
      let scrollRafId: number | null = null;

      const findTargetIndex = (clientX: number, clientY: number): number => {
        const container = containerRef.current;
        if (!container) return -1;
        const nodes = container.querySelectorAll<HTMLElement>("[data-chapter-card-id]");
        let bestId: number | null = null;
        let bestDist = Infinity;

        nodes.forEach((node) => {
          const cid = Number(node.dataset.chapterCardId);
          if (!Number.isFinite(cid)) return;
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return;
          // 优先命中光标直接落入的卡片框
          if (
            clientX >= r.left &&
            clientX <= r.right &&
            clientY >= r.top &&
            clientY <= r.bottom
          ) {
            bestId = cid;
            bestDist = -1;
            return;
          }
          if (bestDist < 0) return;
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const dist = Math.hypot(clientX - cx, clientY - cy);
          if (dist < bestDist) {
            bestDist = dist;
            bestId = cid;
          }
        });

        if (bestId === null) return -1;
        return liveOrder.indexOf(bestId);
      };

      const updateReorderPreview = () => {
        const targetIdx = findTargetIndex(latestX, latestY);
        const currentIdx = liveOrder.indexOf(chapterId);
        if (targetIdx >= 0 && currentIdx >= 0 && targetIdx !== currentIdx) {
          const next = [...liveOrder];
          next.splice(currentIdx, 1);
          next.splice(targetIdx, 0, chapterId);
          liveOrder = next;
        }
        setReorderState({
          draggedId: chapterId,
          previewIds: liveOrder,
          pointerX: latestX,
          pointerY: latestY,
          cardWidth: cardRect.width,
          cardHeight: cardRect.height,
        });
      };

      const stepAutoScroll = () => {
        if (phase !== "reordering") {
          scrollRafId = null;
          return;
        }
        const container = containerRef.current;
        if (container) {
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

      const holdTimer = window.setTimeout(() => {
        if (phase !== "pending" || !reorderEnabled) return;
        phase = "reordering";
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        setReorderState({
          draggedId: chapterId,
          previewIds: liveOrder,
          pointerX: latestX,
          pointerY: latestY,
          cardWidth: cardRect.width,
          cardHeight: cardRect.height,
        });
        if (scrollRafId === null) {
          scrollRafId = window.requestAnimationFrame(stepAutoScroll);
        }
      }, HOLD_MS);

      const onMove = (ev: PointerEvent) => {
        latestX = ev.clientX;
        latestY = ev.clientY;
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;

        if (phase === "pending") {
          if (Math.abs(dx) >= SWIPE_LOCK_PX && Math.abs(dx) > Math.abs(dy) * 1.4) {
            window.clearTimeout(holdTimer);
            phase = "swiping";
            document.body.style.userSelect = "none";
          } else if (Math.hypot(dx, dy) >= MOVE_CANCEL_PX) {
            window.clearTimeout(holdTimer);
            phase = "cancelled";
            cleanupListeners();
            return;
          }
        }

        if (phase === "swiping") {
          const damped =
            Math.sign(dx) * Math.min(SWIPE_MAX_PX, Math.abs(dx) * 0.82);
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
        window.removeEventListener("pointercancel", onUp);
      };

      const onUp = () => {
        const endedPhase = phase;
        cleanupListeners();

        if (endedPhase === "swiping") {
          suppressClickUntilRef.current = performance.now() + 260;
          setSwipeState(null);
          if (currentDx >= SWIPE_TRIGGER_PX) {
            callbacksRef.current.onSwipeRight(chapterId);
          } else if (currentDx <= -SWIPE_TRIGGER_PX) {
            callbacksRef.current.onSwipeLeft(chapterId);
          }
        } else if (endedPhase === "reordering") {
          suppressClickUntilRef.current = performance.now() + 260;
          setReorderState(null);
          const changed =
            liveOrder.length === initialOrder.length &&
            liveOrder.some((id, idx) => id !== initialOrder[idx]);
          if (changed) {
            callbacksRef.current.onCommitOrder(liveOrder);
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [disabled, reorderEnabled, containerRef],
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
