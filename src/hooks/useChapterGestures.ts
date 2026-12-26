import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

export interface DroppedOverlaySnapshot {
  ids: number[];
  left: number;
  top: number;
  width: number;
  height: number;
  scale: number;
  opacity: number;
}

export interface SwipePreviewState {
  id: number;
  dx: number;
  armed: "none" | "read" | "good_doujin";
}

export interface ReorderDragState {
  draggedId: number;
  /** 拖拽中的完整卡片 ID 栈（保持原相对顺序；单卡拖拽为单元素数组） */
  stackIds: number[];
  previewIds: number[];
  initialPointerX: number;
  initialPointerY: number;
  offsetX: number;
  offsetY: number;
  cardWidth: number;
  cardHeight: number;
  hoveringWorkCover: boolean;
  hoveringFolderCover: boolean;
  hoveringFolderExit: boolean;
  hoveringStackCreate: boolean;
  hoveringCancel: boolean;
  hasTravelled: boolean;
  /** 悬停在已有合集卡片正中 >= 280ms 后锁定，松手将该篇/该组移入该合集（正数 folderId） */
  absorbingFolderId: number | null;
  /** 悬停在另一单篇正中 >= 380ms 后锁定，松手弹命名框叠放新建合集（目标 chapterId） */
  creatingFolderWithChapterId: number | null;
  /** 中心热区蓄力中的目标 gestureId（用于细微视觉预备态） */
  dwellTargetId: number | null;
  /** 中心热区蓄力进度（0..1），供目标卡片展示底部细进度条 */
  dwellProgress: number;
}

interface UseChapterGesturesOptions {
  containerRef: RefObject<HTMLElement | null>;
  orderedIds: number[];
  selectedIds?: ReadonlySet<number>;
  disabled?: boolean;
  reorderEnabled?: boolean;
  coverDropEnabled?: boolean;
  folderOpsEnabled?: boolean;
  inFolderView?: boolean;
  onSwipeRight: (chapterId: number) => void;
  onSwipeLeft: (chapterId: number) => void;
  onCommitOrder: (newOrderedIds: number[], fromMultiStack: boolean) => void;
  onDropOnWorkCover?: (chapterId: number) => void;
  onDropOnFolderCover?: (chapterId: number) => void;
  onDropOnFolderExit?: (chapterIds: number[]) => void;
  onDropOnStackCreate?: (chapterIds: number[], frozenOrder: number[]) => void;
  onAbsorbIntoFolder?: (chapterIds: number[], targetFolderId: number) => void;
  onStackCreateFolder?: (
    draggedChapterIds: number[],
    targetChapterId: number,
    frozenOrder: number[],
  ) => void;
}

function expandStackOrder(
  collapsedOrder: number[],
  leadId: number,
  stackIds: number[],
): number[] {
  if (stackIds.length <= 1) return collapsedOrder;
  const out: number[] = [];
  let inserted = false;
  for (let i = 0; i < collapsedOrder.length; i++) {
    const id = collapsedOrder[i];
    if (id === leadId && !inserted) {
      out.push(...stackIds);
      inserted = true;
    } else {
      out.push(id);
    }
  }
  if (!inserted) {
    out.push(...stackIds);
  }
  return out;
}

const HOLD_MS = 320;
const SWIPE_DEADZONE_PX = 12;
const DRAG_DEADZONE_PX = 14;
const SWIPE_TRIGGER_PX = 48;
const SWIPE_MAX_PX = 96;
const FOLDER_ABSORB_DWELL_MS = 280;
const FOLDER_CREATE_DWELL_MS = 380;
const FOLDER_NEAR_RIM_PARK_MS = 150;
const FOLDER_INWARD_APPROACH_PX_PER_SEC = 45;
const FOLDER_RETREAT_GUARD_PX_PER_SEC = -20;
const FOLDER_CENTER_FAST_PASS_PX_PER_SEC = 420;
const CENTER_INSET_FRACTION = 0.22;
const LOCKED_HOLD_INSET_FRACTION = 0.10;
const SWAP_STEP_THROTTLE_MS = 38;
const AUTO_SCROLL_EDGE_PX = 84;
const AUTO_SCROLL_MIN_PX_PER_SEC = 180;
const AUTO_SCROLL_MAX_BASE_PX_PER_SEC = 1350;
const AUTO_SCROLL_CRUISE_DELAY_SEC = 0.55;
const AUTO_SCROLL_CRUISE_RAMP_SEC = 0.85;
const AUTO_SCROLL_CRUISE_MAX_MULT = 1.9;
const AUTO_SCROLL_DWELL_PAUSE_PX_PER_SEC = 340;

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
  selectedIds,
  disabled = false,
  reorderEnabled = true,
  coverDropEnabled = true,
  folderOpsEnabled = false,
  inFolderView = false,
  onSwipeRight,
  onSwipeLeft,
  onCommitOrder,
  onDropOnWorkCover,
  onDropOnFolderCover,
  onDropOnFolderExit,
  onDropOnStackCreate,
  onAbsorbIntoFolder,
  onStackCreateFolder,
}: UseChapterGesturesOptions) {
  const [swipeState, setSwipeState] = useState<SwipePreviewState | null>(null);
  const [reorderState, setReorderState] = useState<ReorderDragState | null>(null);

  const floatingPreviewRef = useRef<HTMLDivElement | null>(null);
  const lastDroppedRectRef = useRef<DroppedOverlaySnapshot | null>(null);
  const lastConsumedOverlayRef = useRef<{
    left: number;
    top: number;
    width: number;
    height: number;
    scale: number;
    opacity: number;
    leadId: number;
    stackIds: number[];
    kind: "exit" | "absorb" | "create";
    targetX?: number;
    targetY?: number;
  } | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const orderedIdsRef = useRef<number[]>(orderedIds);
  orderedIdsRef.current = orderedIds;
  const selectedIdsRef = useRef<ReadonlySet<number> | undefined>(selectedIds);
  selectedIdsRef.current = selectedIds;

  const callbacksRef = useRef({
    onSwipeRight,
    onSwipeLeft,
    onCommitOrder,
    onDropOnWorkCover,
    onDropOnFolderCover,
    onDropOnFolderExit,
    onDropOnStackCreate,
    onAbsorbIntoFolder,
    onStackCreateFolder,
  });
  callbacksRef.current = {
    onSwipeRight,
    onSwipeLeft,
    onCommitOrder,
    onDropOnWorkCover,
    onDropOnFolderCover,
    onDropOnFolderExit,
    onDropOnStackCreate,
    onAbsorbIntoFolder,
    onStackCreateFolder,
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

      const initialOrder = [...orderedIdsRef.current];
      const currentSelected = selectedIdsRef.current;
      const rawStackIds =
        currentSelected &&
        currentSelected.has(chapterId) &&
        currentSelected.size > 1
          ? initialOrder.filter((id) => currentSelected.has(id))
          : [chapterId];
      const stackIds = rawStackIds.length > 1 ? rawStackIds : [chapterId];
      const isMultiStackDrag = stackIds.length > 1;
      const stackHasFolder = stackIds.some((id) => id < 0);
      const stackSet = new Set(stackIds);
      const collapsedInitialOrder = isMultiStackDrag
        ? initialOrder.filter((id) => id === chapterId || !stackSet.has(id))
        : initialOrder;

      const effectiveCoverDropEnabled = coverDropEnabled && !isMultiStackDrag;
      const canFolderCenterInteract =
        folderOpsEnabled && !inFolderView && !stackHasFolder;
      const canFolderExitDrop =
        folderOpsEnabled && inFolderView && !stackHasFolder;
      const canStackCreateDrop =
        folderOpsEnabled && !inFolderView && isMultiStackDrag && !stackHasFolder;
      const canDrag =
        reorderEnabled ||
        effectiveCoverDropEnabled ||
        canFolderCenterInteract ||
        canFolderExitDrop ||
        canStackCreateDrop;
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
      let liveOrder = [...collapsedInitialOrder];
      const startScrollTop = containerRef.current?.scrollTop ?? 0;
      let hoveringWorkCover = false;
      let hoveringFolderCover = false;
      let hoveringFolderExit = false;
      let hoveringStackCreate = false;
      let hoveringCancel = false;
      let hasTravelled = false;
      let absorbingFolderId: number | null = null;
      let creatingFolderWithChapterId: number | null = null;
      let dwellTargetId: number | null = null;
      let dwellElapsedMs = 0;
      let dwellProgress = 0;
      let nearRimSlotIdx = -1;
      let nearRimElapsedMs = 0;
      let recentlyUnlockedTargetId: number | null = null;
      let velX = 0;
      let velY = 0;
      let lastMoveTs = performance.now();
      let scrollRafId: number | null = null;
      let lastScrollTs = 0;
      let prevScrollTop = startScrollTop;
      let edgeHoldSeconds = 0;
      let currentAutoScrollSpeedPx = 0;
      let effectiveScrollSpeedPx = 0;
      let gridColumns = 1;
      let lastStepSwapTs = 0;
      let lastEmittedOrderRef: number[] | null = null;
      let lastEmittedFlags = "";
      type CachedViewportRect = {
        left: number;
        top: number;
        right: number;
        bottom: number;
      };
      let cachedContainerRect: CachedViewportRect | null = null;
      let cachedWorkCoverRects: CachedViewportRect[] = [];
      let cachedFolderCoverRects: CachedViewportRect[] = [];
      let cachedFolderExitRects: CachedViewportRect[] = [];
      let cachedStackCreateRects: CachedViewportRect[] = [];
      let cachedCancelRects: CachedViewportRect[] = [];
      let dropRectsSnapshotted = false;

      const queryViewportRects = (selector: string): CachedViewportRect[] => {
        const out: CachedViewportRect[] = [];
        const nodes = document.querySelectorAll<HTMLElement>(selector);
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.bottom <= 0 || r.top >= window.innerHeight) continue;
          out.push({
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
          });
        }
        return out;
      };

      const snapshotDropZoneRects = () => {
        const container = containerRef.current;
        if (container) {
          const cr = container.getBoundingClientRect();
          cachedContainerRect = {
            left: cr.left,
            top: cr.top,
            right: cr.right,
            bottom: cr.bottom,
          };
        }
        cachedWorkCoverRects = effectiveCoverDropEnabled
          ? queryViewportRects("[data-cover-drop-work]")
          : [];
        cachedFolderCoverRects = effectiveCoverDropEnabled
          ? queryViewportRects("[data-cover-drop-folder-panel]")
          : [];
        cachedFolderExitRects = canFolderExitDrop
          ? queryViewportRects("[data-folder-exit-drop]")
          : [];
        cachedStackCreateRects = canStackCreateDrop
          ? queryViewportRects("[data-stack-create-folder-drop]")
          : [];
        cachedCancelRects = queryViewportRects("[data-drag-cancel-drop]");
        // 只有等顶栏变形动作栏真正由 React 提交进 DOM（存在 cancel 槽位）后才锁定缓存，
        // 彻底杜绝 144Hz 屏上首帧 RAF 抢在 React commit 前拍到空数组的问题
        if (cachedCancelRects.length > 0) {
          dropRectsSnapshotted = true;
        }
      };

      const hitCachedRects = (
        rects: CachedViewportRect[],
        clientX: number,
        clientY: number,
        padX: number,
        padY = padX,
        topBarVerticalPad?: number,
      ): boolean => {
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i];
          const effectivePadY =
            topBarVerticalPad !== undefined && r.top < 64
              ? topBarVerticalPad
              : padY;
          if (
            clientX >= r.left - padX &&
            clientX <= r.right + padX &&
            clientY >= r.top - effectivePadY &&
            clientY <= r.bottom + effectivePadY
          ) {
            return true;
          }
        }
        return false;
      };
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

      const syncFloatingPreviewTransform = () => {
        const el = floatingPreviewRef.current;
        if (!el) return;
        const isListOverlay = el.dataset.dragOverlayMode === "list";
        const tx = isListOverlay
          ? latestX - Math.min(grabOffsetX, 140)
          : latestX - grabOffsetX;
        const ty = isListOverlay
          ? latestY - Math.min(grabOffsetY, 28)
          : latestY - grabOffsetY;
        el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      };

      const snapshotSlotRects = () => {
        const container = containerRef.current;
        if (!container) {
          slotRects = [];
          gridColumns = 1;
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
        // 计算网格列数，用于像手机端 `gridStepTowards` 一样逐格柔和推进挤开
        const firstRect = rects[0];
        if (!firstRect) {
          gridColumns = 1;
        } else {
          let cols = 1;
          for (let i = 1; i < rects.length; i++) {
            const r = rects[i];
            if (!r || Math.abs(r.top - firstRect.top) > 8) break;
            cols += 1;
          }
          gridColumns = Math.max(1, cols);
        }
      };

      const stepTowardsGridSlot = (
        from: number,
        to: number,
        lastIdx: number,
      ): number => {
        if (from === to) return from;
        if (gridColumns <= 1) {
          return from + (to > from ? 1 : -1);
        }
        const fromRow = Math.floor(from / gridColumns);
        const toRow = Math.floor(to / gridColumns);
        const fromCol = from % gridColumns;
        const toCol = to % gridColumns;
        let step: number;
        if (fromRow === toRow) {
          step = from + (toCol > fromCol ? 1 : -1);
        } else if (fromCol === toCol) {
          step = from + (toRow > fromRow ? gridColumns : -gridColumns);
        } else {
          const fc = slotRects[from];
          const tc = slotRects[to];
          const dx = fc && tc ? Math.abs(tc.cx - fc.cx) : Math.abs(toCol - fromCol);
          const dy = fc && tc ? Math.abs(tc.cy - fc.cy) : Math.abs(toRow - fromRow);
          step =
            dx >= dy
              ? from + (toCol > fromCol ? 1 : -1)
              : from + (toRow > fromRow ? gridColumns : -gridColumns);
        }
        const clamped = Math.max(0, Math.min(lastIdx, step));
        if (clamped !== from) return clamped;
        return Math.max(0, Math.min(lastIdx, from + (to > from ? 1 : -1)));
      };

      const isOverWorkCover = (clientX: number, clientY: number): boolean => {
        if (!effectiveCoverDropEnabled) return false;
        if (!dropRectsSnapshotted) {
          return hitCachedRects(
            queryViewportRects("[data-cover-drop-work]"),
            clientX,
            clientY,
            6,
            6,
            14,
          );
        }
        return hitCachedRects(cachedWorkCoverRects, clientX, clientY, 6, 6, 14);
      };

      const isOverFolderCover = (clientX: number, clientY: number): boolean => {
        if (!effectiveCoverDropEnabled) return false;
        if (!dropRectsSnapshotted) {
          return hitCachedRects(
            queryViewportRects("[data-cover-drop-folder-panel]"),
            clientX,
            clientY,
            6,
            6,
            14,
          );
        }
        return hitCachedRects(
          cachedFolderCoverRects,
          clientX,
          clientY,
          6,
          6,
          14,
        );
      };

      const isOverFolderExit = (clientX: number, clientY: number): boolean => {
        if (!canFolderExitDrop) return false;
        if (!dropRectsSnapshotted) {
          return hitCachedRects(
            queryViewportRects("[data-folder-exit-drop]"),
            clientX,
            clientY,
            6,
            14,
          );
        }
        return hitCachedRects(cachedFolderExitRects, clientX, clientY, 6, 14);
      };

      const isOverStackCreateDrop = (
        clientX: number,
        clientY: number,
      ): boolean => {
        if (!canStackCreateDrop) return false;
        if (!dropRectsSnapshotted) {
          return hitCachedRects(
            queryViewportRects("[data-stack-create-folder-drop]"),
            clientX,
            clientY,
            6,
            6,
            14,
          );
        }
        return hitCachedRects(
          cachedStackCreateRects,
          clientX,
          clientY,
          6,
          6,
          14,
        );
      };

      const isOverCancelDrop = (clientX: number, clientY: number): boolean => {
        if (!dropRectsSnapshotted) {
          return hitCachedRects(
            queryViewportRects("[data-drag-cancel-drop]"),
            clientX,
            clientY,
            6,
            14,
          );
        }
        return hitCachedRects(cachedCancelRects, clientX, clientY, 6, 14);
      };

      const clearDwell = () => {
        dwellTargetId = null;
        dwellElapsedMs = 0;
        dwellProgress = 0;
        absorbingFolderId = null;
        creatingFolderWithChapterId = null;
      };

      const clearNearRim = () => {
        nearRimSlotIdx = -1;
        nearRimElapsedMs = 0;
      };

      const getContainerOrigin = (): CachedViewportRect | null => {
        if (cachedContainerRect) return cachedContainerRect;
        const container = containerRef.current;
        if (!container) return null;
        const cr = container.getBoundingClientRect();
        cachedContainerRect = {
          left: cr.left,
          top: cr.top,
          right: cr.right,
          bottom: cr.bottom,
        };
        return cachedContainerRect;
      };

      /**
       * 检测指针是否落在某个非自身卡片的内缩中心热区（网格四边内缩 22%；列表宽行横向仅内缩窄边距、纵向内缩 22%）。
       * 返回对应的槽位索引及当前占据该槽位的卡片 gestureId。
       */
      const findCenterZoneTarget = (
        clientX: number,
        clientY: number,
        insetFraction = CENTER_INSET_FRACTION,
      ): { slotIdx: number; targetId: number } | null => {
        if (!canFolderCenterInteract) return null;
        const container = containerRef.current;
        const cr = getContainerOrigin();
        if (!container || !cr || slotRects.length === 0) return null;
        const px = clientX - cr.left + container.scrollLeft;
        const py = clientY - cr.top + container.scrollTop;
        for (let i = 0; i < slotRects.length; i++) {
          const s = slotRects[i];
          if (!s) continue;
          const occupantId = liveOrder[i];
          if (occupantId === undefined || occupantId === chapterId) continue;
          const isListRow = s.width > s.height * 2.2;
          const insetX = isListRow
            ? Math.min(s.width * 0.05, 16)
            : s.width * insetFraction;
          const insetY = s.height * insetFraction;
          if (
            px >= s.left + insetX &&
            px <= s.right - insetX &&
            py >= s.top + insetY &&
            py <= s.bottom - insetY
          ) {
            return { slotIdx: i, targetId: occupantId };
          }
        }
        return null;
      };

      const isApproachingNearRim = (
        clientX: number,
        clientY: number,
        fromIdx: number,
        targetIdx: number,
      ): boolean => {
        const container = containerRef.current;
        const cr = getContainerOrigin();
        const fromRect = slotRects[fromIdx];
        const targetRect = slotRects[targetIdx];
        if (!container || !cr || !fromRect || !targetRect) return false;
        const px = clientX - cr.left + container.scrollLeft;
        const py = clientY - cr.top + container.scrollTop;
        if (
          px < targetRect.left ||
          px > targetRect.right ||
          py < targetRect.top ||
          py > targetRect.bottom
        ) {
          return false;
        }
        const axisX = targetRect.cx - fromRect.cx;
        const axisY = targetRect.cy - fromRect.cy;
        if (axisX === 0 && axisY === 0) return false;
        return (px - targetRect.cx) * axisX + (py - targetRect.cy) * axisY < 0;
      };

      const findTargetIndex = (clientX: number, clientY: number): number => {
        const container = containerRef.current;
        const cr = getContainerOrigin();
        if (!container || !cr || slotRects.length === 0) return -1;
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

      const emitReorderState = (force = false) => {
        syncFloatingPreviewTransform();
        // 悬停在顶栏「取消 / 设为封面 / 移出合集」时绝不提前把背后网格大洗牌退回原位，
        // 保持当前视觉冻结，只有真正松手才按语义平滑归位或消费。
        const previewIds = liveOrder;
        const quantizedProgress = Math.round(dwellProgress * 20);
        const flagsSig = `${hoveringWorkCover ? 1 : 0}${hoveringFolderCover ? 1 : 0}${hoveringFolderExit ? 1 : 0}${hoveringStackCreate ? 1 : 0}${hoveringCancel ? 1 : 0}${hasTravelled ? 1 : 0}|${absorbingFolderId ?? ""}|${creatingFolderWithChapterId ?? ""}|${dwellTargetId ?? ""}|${quantizedProgress}`;
        // 拖拽移动与自动滚动期间仅在离散语义状态真正变化时通知 React，杜绝 144fps 全页重渲染卡顿
        if (
          !force &&
          lastEmittedOrderRef === previewIds &&
          lastEmittedFlags === flagsSig
        ) {
          return;
        }
        lastEmittedOrderRef = previewIds;
        lastEmittedFlags = flagsSig;
        setReorderState({
          draggedId: chapterId,
          stackIds,
          previewIds,
          initialPointerX: latestX,
          initialPointerY: latestY,
          offsetX: grabOffsetX,
          offsetY: grabOffsetY,
          cardWidth: cardRect.width,
          cardHeight: cardRect.height,
          hoveringWorkCover,
          hoveringFolderCover,
          hoveringFolderExit,
          hoveringStackCreate,
          hoveringCancel,
          hasTravelled,
          absorbingFolderId,
          creatingFolderWithChapterId,
          dwellTargetId,
          dwellProgress,
        });
      };

      const computeInwardSpeed = (fromIdx: number, targetIdx: number): number => {
        const fromRect = slotRects[fromIdx];
        const targetRect = slotRects[targetIdx];
        if (!fromRect || !targetRect) return 0;
        const ax = targetRect.cx - fromRect.cx;
        const ay = targetRect.cy - fromRect.cy;
        const len = Math.hypot(ax, ay);
        if (len <= 0.001) return 0;
        return (velX * ax + velY * ay) / len;
      };

      const updateTravelledState = () => {
        if (hasTravelled) return;
        const curScroll = containerRef.current?.scrollTop ?? startScrollTop;
        const orderChanged = liveOrder.some(
          (id, i) => id !== collapsedInitialOrder[i],
        );
        if (
          orderChanged ||
          Math.abs(curScroll - startScrollTop) >= 80 ||
          maxMovedPx >= 160
        ) {
          hasTravelled = true;
        }
      };

      const updateReorderPreview = (dtMs = 0) => {
        updateTravelledState();
        hoveringCancel = isOverCancelDrop(latestX, latestY);
        hoveringFolderExit =
          !hoveringCancel && isOverFolderExit(latestX, latestY);
        hoveringStackCreate =
          !hoveringCancel &&
          !hoveringFolderExit &&
          isOverStackCreateDrop(latestX, latestY);
        hoveringFolderCover =
          !hoveringCancel &&
          !hoveringFolderExit &&
          !hoveringStackCreate &&
          isOverFolderCover(latestX, latestY);
        hoveringWorkCover =
          !hoveringCancel &&
          !hoveringFolderExit &&
          !hoveringStackCreate &&
          !hoveringFolderCover &&
          isOverWorkCover(latestX, latestY);
        const hoveringExternalDrop =
          hoveringCancel ||
          hoveringWorkCover ||
          hoveringFolderCover ||
          hoveringFolderExit ||
          hoveringStackCreate;

        if (hoveringExternalDrop) {
          clearDwell();
          clearNearRim();
          emitReorderState();
          return;
        }

        // 高速边缘自动滚动或滚轮滚动期间暂停中心热区吸附，让卡片一路逐格丝滑挤开
        const speedPxPerSec = Math.hypot(velX, velY);
        if (effectiveScrollSpeedPx <= AUTO_SCROLL_DWELL_PAUSE_PX_PER_SEC) {
          const lockedGestureId =
            absorbingFolderId !== null
              ? -absorbingFolderId
              : creatingFolderWithChapterId !== null
                ? creatingFolderWithChapterId
                : null;
          if (lockedGestureId !== null) {
            const holdHit = findCenterZoneTarget(
              latestX,
              latestY,
              LOCKED_HOLD_INSET_FRACTION,
            );
            if (holdHit && holdHit.targetId === lockedGestureId) {
              clearNearRim();
              dwellProgress = 1;
              emitReorderState();
              return;
            }
            recentlyUnlockedTargetId = lockedGestureId;
          }

          const centerHit = findCenterZoneTarget(latestX, latestY);
          if (centerHit) {
            clearNearRim();
            if (recentlyUnlockedTargetId !== centerHit.targetId) {
              recentlyUnlockedTargetId = null;
            }
            const isSameLocked =
              (centerHit.targetId < 0 &&
                absorbingFolderId === -centerHit.targetId) ||
              (centerHit.targetId > 0 &&
                creatingFolderWithChapterId === centerHit.targetId);
            if (isSameLocked) {
              dwellProgress = 1;
              emitReorderState();
              return;
            }
            if (dwellTargetId !== centerHit.targetId) {
              clearDwell();
              dwellTargetId = centerHit.targetId;
            }
            const thresholdMs =
              centerHit.targetId < 0
                ? FOLDER_ABSORB_DWELL_MS
                : FOLDER_CREATE_DWELL_MS;
            if (speedPxPerSec <= FOLDER_CENTER_FAST_PASS_PX_PER_SEC) {
              dwellElapsedMs += dtMs;
              dwellProgress = Math.min(1, Math.max(0, dwellElapsedMs / thresholdMs));
              if (dwellElapsedMs >= thresholdMs) {
                if (centerHit.targetId < 0) {
                  absorbingFolderId = -centerHit.targetId;
                  creatingFolderWithChapterId = null;
                } else {
                  creatingFolderWithChapterId = centerHit.targetId;
                  absorbingFolderId = null;
                }
                recentlyUnlockedTargetId = null;
                dwellProgress = 1;
              }
            } else {
              dwellElapsedMs = Math.max(0, dwellElapsedMs - dtMs * 2);
              dwellProgress = Math.min(1, Math.max(0, dwellElapsedMs / thresholdMs));
            }
            emitReorderState();
            return;
          }
        }

        // 离开中心热区后清除蓄力；推进目标或往原槽回退时均保持目标卡不动，停在接缝 150ms 或越过中心才换位
        clearDwell();
        if (reorderEnabled) {
          const targetIdx = findTargetIndex(latestX, latestY);
          const currentIdx = liveOrder.indexOf(chapterId);
          const targetGestureId =
            targetIdx >= 0 ? liveOrder[targetIdx] : undefined;
          if (targetIdx >= 0 && currentIdx >= 0 && targetIdx !== currentIdx) {
            if (
              recentlyUnlockedTargetId !== null &&
              recentlyUnlockedTargetId !== targetGestureId
            ) {
              recentlyUnlockedTargetId = null;
            }
            if (
              canFolderCenterInteract &&
              effectiveScrollSpeedPx <= AUTO_SCROLL_DWELL_PAUSE_PX_PER_SEC &&
              isApproachingNearRim(latestX, latestY, currentIdx, targetIdx)
            ) {
              if (nearRimSlotIdx !== targetIdx) {
                clearNearRim();
                nearRimSlotIdx = targetIdx;
              }
              if (recentlyUnlockedTargetId === targetGestureId) {
                nearRimElapsedMs = 0;
                emitReorderState();
                return;
              }
              const inwardSpeed = computeInwardSpeed(currentIdx, targetIdx);
              if (
                inwardSpeed >= FOLDER_INWARD_APPROACH_PX_PER_SEC ||
                inwardSpeed <= FOLDER_RETREAT_GUARD_PX_PER_SEC
              ) {
                nearRimElapsedMs = 0;
                emitReorderState();
                return;
              }
              nearRimElapsedMs += dtMs;
              if (nearRimElapsedMs < FOLDER_NEAR_RIM_PARK_MS) {
                emitReorderState();
                return;
              }
            }
            if (recentlyUnlockedTargetId === targetGestureId) {
              recentlyUnlockedTargetId = null;
            }
            clearNearRim();
            const nowSwap = performance.now();
            if (nowSwap - lastStepSwapTs >= SWAP_STEP_THROTTLE_MS) {
              const stepIdx = stepTowardsGridSlot(
                currentIdx,
                targetIdx,
                liveOrder.length - 1,
              );
              if (stepIdx !== currentIdx) {
                lastStepSwapTs = nowSwap;
                const next = [...liveOrder];
                next.splice(currentIdx, 1);
                next.splice(stepIdx, 0, chapterId);
                liveOrder = next;
                updateTravelledState();
              }
            }
          } else {
            recentlyUnlockedTargetId = null;
            clearNearRim();
          }
        }
        emitReorderState();
      };

      const stepAutoScroll = (ts: number) => {
        if (phase !== "reordering") {
          scrollRafId = null;
          currentAutoScrollSpeedPx = 0;
          return;
        }
        if (!dropRectsSnapshotted) {
          snapshotDropZoneRects();
          syncFloatingPreviewTransform();
        }
        const dtSec =
          lastScrollTs > 0 ? Math.min(0.05, Math.max(0, (ts - lastScrollTs) / 1000)) : 0;
        const dtMs = dtSec * 1000;
        lastScrollTs = ts;
        if (ts - lastMoveTs > 40) {
          velX *= 0.6;
          velY *= 0.6;
          if (Math.hypot(velX, velY) < 10) {
            velX = 0;
            velY = 0;
          }
        }
        const container = containerRef.current;
        const rect = getContainerOrigin();
        if (
          container &&
          rect &&
          dtSec > 0 &&
          !hoveringCancel &&
          !hoveringWorkCover &&
          !hoveringFolderCover &&
          !hoveringFolderExit &&
          !hoveringStackCreate &&
          absorbingFolderId === null &&
          creatingFolderWithChapterId === null
        ) {
          const edge = Math.min(AUTO_SCROLL_EDGE_PX, (rect.bottom - rect.top) / 3.2);
          let signedRatio = 0;
          if (edge > 0) {
            if (latestY < rect.top + edge) {
              signedRatio = -Math.min(1, Math.max(0, (rect.top + edge - latestY) / edge));
            } else if (latestY > rect.bottom - edge) {
              signedRatio = Math.min(1, Math.max(0, (latestY - (rect.bottom - edge)) / edge));
            }
          }
          const absRatio = Math.abs(signedRatio);
          if (absRatio > 0) {
            if (absRatio >= 0.72) {
              edgeHoldSeconds = Math.min(
                AUTO_SCROLL_CRUISE_DELAY_SEC + AUTO_SCROLL_CRUISE_RAMP_SEC,
                edgeHoldSeconds + dtSec,
              );
            } else {
              edgeHoldSeconds = Math.max(0, edgeHoldSeconds - dtSec * 3);
            }
            const eased = absRatio * absRatio;
            const base =
              AUTO_SCROLL_MIN_PX_PER_SEC +
              eased * (AUTO_SCROLL_MAX_BASE_PX_PER_SEC - AUTO_SCROLL_MIN_PX_PER_SEC);
            const cruiseT = Math.min(
              1,
              Math.max(
                0,
                (edgeHoldSeconds - AUTO_SCROLL_CRUISE_DELAY_SEC) /
                  AUTO_SCROLL_CRUISE_RAMP_SEC,
              ),
            );
            const smoothCruise = cruiseT * cruiseT * (3 - 2 * cruiseT);
            const mult = 1 + smoothCruise * (AUTO_SCROLL_CRUISE_MAX_MULT - 1);
            currentAutoScrollSpeedPx = Math.sign(signedRatio) * base * mult;
            container.scrollTop += currentAutoScrollSpeedPx * dtSec;
          } else {
            edgeHoldSeconds = 0;
            currentAutoScrollSpeedPx = 0;
          }
        } else {
          edgeHoldSeconds = 0;
          currentAutoScrollSpeedPx = 0;
        }
        const curScrollTop = container?.scrollTop ?? prevScrollTop;
        const measuredScrollSpeed =
          dtSec > 0 ? Math.abs(curScrollTop - prevScrollTop) / dtSec : 0;
        prevScrollTop = curScrollTop;
        effectiveScrollSpeedPx = Math.max(
          Math.abs(currentAutoScrollSpeedPx),
          measuredScrollSpeed,
        );
        if (dtMs > 0) {
          updateReorderPreview(dtMs);
        }
        scrollRafId = window.requestAnimationFrame(stepAutoScroll);
      };

      const enterReordering = () => {
        if (!canDrag) return;
        window.clearTimeout(holdTimer);
        phase = "reordering";
        snapshotSlotRects();
        if (isMultiStackDrag) {
          // 多选成堆起拖时将非领头选中卡收拢进领头卡，并同步裁掉末尾已空出的槽位几何
          liveOrder = [...collapsedInitialOrder];
          slotRects = slotRects.slice(0, collapsedInitialOrder.length);
        }
        setSwipeState(null);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "grabbing";
        emitReorderState(true);
        // 顶栏变形动作栏在下一帧挂载后一次性快照全部静态落点坐标，此后拖拽期间零 DOM 查询
        window.requestAnimationFrame(() => {
          if (phase === "reordering") {
            snapshotDropZoneRects();
            syncFloatingPreviewTransform();
          }
        });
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
        const now = performance.now();
        const dtSec = (now - lastMoveTs) / 1000;
        if (dtSec >= 0.002 && dtSec <= 0.15) {
          velX = velX * 0.45 + ((ev.clientX - latestX) / dtSec) * 0.55;
          velY = velY * 0.45 + ((ev.clientY - latestY) / dtSec) * 0.55;
        } else if (dtSec > 0.15) {
          velX = 0;
          velY = 0;
        }
        lastMoveTs = now;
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
          // 多选成堆拖拽时任意方向（含同行左右拖动）均直接进入叠卡重排，避免误触发单卡左右快滑标记
          if (isMultiStackDrag) {
            if (dist < DRAG_DEADZONE_PX) {
              return;
            }
            if (pointerType === "mouse" && canDrag) {
              window.clearTimeout(holdTimer);
              enterReordering();
              return;
            }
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
          syncFloatingPreviewTransform();
          updateReorderPreview();
        }
      };

      const readFloatingSnapshot = (): DroppedOverlaySnapshot | null => {
        const wrapper = floatingPreviewRef.current;
        if (!wrapper) return null;
        const cardNode =
          wrapper.querySelector<HTMLElement>("[data-drag-preview-card]") ??
          wrapper;
        const rect = cardNode.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        const cs = window.getComputedStyle(cardNode);
        const opacity = Number.parseFloat(cs.opacity);
        const baseW = Math.max(1, wrapper.offsetWidth || cardRect.width);
        const scale = Math.min(1.15, Math.max(0.3, rect.width / baseW));
        return {
          ids: stackIds,
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
          scale,
          opacity: Number.isFinite(opacity) ? opacity : 1,
        };
      };

      const captureDroppedOverlayRect = () => {
        const snap = readFloatingSnapshot();
        if (snap) {
          lastDroppedRectRef.current = snap;
        }
      };

      const captureConsumedOverlay = (
        kind: "exit" | "absorb" | "create",
        targetSelector?: string,
      ) => {
        const snap = readFloatingSnapshot();
        if (!snap) return;
        let targetX: number | undefined;
        let targetY: number | undefined;
        if (targetSelector) {
          const targetEl = document.querySelector<HTMLElement>(targetSelector);
          if (targetEl) {
            const tr = targetEl.getBoundingClientRect();
            if (tr.width > 0 && tr.height > 0) {
              targetX = tr.left + tr.width / 2;
              targetY = tr.top + tr.height / 2;
            }
          }
        }
        lastConsumedOverlayRef.current = {
          left: snap.left,
          top: snap.top,
          width: snap.width,
          height: snap.height,
          scale: snap.scale,
          opacity: snap.opacity,
          leadId: chapterId,
          stackIds,
          kind,
          targetX,
          targetY,
        };
      };

      const cancelAndRestoreScroll = () => {
        captureDroppedOverlayRect();
        phase = "cancelled";
        cleanupListeners();
        setSwipeState(null);
        setReorderState(null);
        suppressClickUntilRef.current = performance.now() + 260;
        const container = containerRef.current;
        if (container && Math.abs(container.scrollTop - startScrollTop) > 16) {
          container.scrollTo({ top: startScrollTop, behavior: "smooth" });
        }
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && phase === "reordering") {
          ev.preventDefault();
          ev.stopPropagation();
          cancelAndRestoreScroll();
        }
      };

      const onContextMenuCancel = (ev: MouseEvent) => {
        if (phase === "reordering") {
          ev.preventDefault();
          ev.stopPropagation();
          cancelAndRestoreScroll();
        }
      };

      const onSecondaryPointerDown = (ev: PointerEvent) => {
        if (phase === "reordering" && ev.button === 2) {
          ev.preventDefault();
          cancelAndRestoreScroll();
        }
      };

      const cleanupListeners = () => {
        window.clearTimeout(holdTimer);
        clearDwell();
        clearNearRim();
        if (scrollRafId !== null) {
          window.cancelAnimationFrame(scrollRafId);
          scrollRafId = null;
        }
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("contextmenu", onContextMenuCancel, true);
        window.removeEventListener("pointerdown", onSecondaryPointerDown, true);
      };

      const onCancel = () => {
        cleanupListeners();
        setSwipeState(null);
        setReorderState(null);
      };

      const onUp = () => {
        const endedPhase = phase;
        const droppedOnCancel =
          hoveringCancel ||
          (endedPhase === "reordering" && isOverCancelDrop(latestX, latestY));
        const droppedOnFolderExit =
          !droppedOnCancel &&
          (hoveringFolderExit ||
            (endedPhase === "reordering" && isOverFolderExit(latestX, latestY)));
        const droppedOnStackCreate =
          !droppedOnCancel &&
          !droppedOnFolderExit &&
          (hoveringStackCreate ||
            (endedPhase === "reordering" &&
              isOverStackCreateDrop(latestX, latestY)));
        const droppedOnFolderCover =
          !droppedOnCancel &&
          !droppedOnFolderExit &&
          !droppedOnStackCreate &&
          (hoveringFolderCover ||
            (endedPhase === "reordering" &&
              isOverFolderCover(latestX, latestY)));
        const droppedOnWorkCover =
          !droppedOnCancel &&
          !droppedOnFolderExit &&
          !droppedOnStackCreate &&
          !droppedOnFolderCover &&
          (hoveringWorkCover ||
            (endedPhase === "reordering" && isOverWorkCover(latestX, latestY)));
        const finalAbsorbFolderId = absorbingFolderId;
        const finalCreateWithChapterId = creatingFolderWithChapterId;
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
          const willConsumeIntoAction =
            droppedOnFolderExit ||
            droppedOnStackCreate ||
            finalAbsorbFolderId !== null ||
            finalCreateWithChapterId !== null;
          if (droppedOnFolderExit) {
            captureConsumedOverlay("exit", "[data-folder-exit-drop]");
          } else if (finalAbsorbFolderId !== null) {
            captureConsumedOverlay(
              "absorb",
              `[data-chapter-card-id="${-finalAbsorbFolderId}"]`,
            );
          } else if (finalCreateWithChapterId === null) {
            // 正常重排、多选展开、设为封面、取消：均从浮空卡当前位置/缩放/透明度柔和落回目标槽位；
            // 叠放新建合集走「方向 A 原地叠牌待命」，不播吸入消散也不立刻回原槽。
            captureDroppedOverlayRect();
          }
          setReorderState(null);
          if (
            droppedOnCancel ||
            willConsumeIntoAction ||
            droppedOnFolderCover ||
            droppedOnWorkCover ||
            maxMovedPx >= 16
          ) {
            suppressClickUntilRef.current = performance.now() + 260;
          }
          if (droppedOnCancel) {
            const container = containerRef.current;
            if (container && Math.abs(container.scrollTop - startScrollTop) > 16) {
              container.scrollTo({ top: startScrollTop, behavior: "smooth" });
            }
            return;
          }
          if (droppedOnFolderExit && callbacksRef.current.onDropOnFolderExit) {
            callbacksRef.current.onDropOnFolderExit(stackIds);
            return;
          }
          if (
            droppedOnStackCreate &&
            callbacksRef.current.onDropOnStackCreate
          ) {
            const frozenOrder = expandStackOrder(liveOrder, chapterId, stackIds);
            callbacksRef.current.onDropOnStackCreate(stackIds, frozenOrder);
            return;
          }
          if (
            !isMultiStackDrag &&
            droppedOnFolderCover &&
            callbacksRef.current.onDropOnFolderCover
          ) {
            callbacksRef.current.onDropOnFolderCover(chapterId);
            return;
          }
          if (
            !isMultiStackDrag &&
            droppedOnWorkCover &&
            callbacksRef.current.onDropOnWorkCover
          ) {
            callbacksRef.current.onDropOnWorkCover(chapterId);
            return;
          }
          if (
            finalAbsorbFolderId !== null &&
            callbacksRef.current.onAbsorbIntoFolder
          ) {
            callbacksRef.current.onAbsorbIntoFolder(
              stackIds,
              finalAbsorbFolderId,
            );
            return;
          }
          if (
            finalCreateWithChapterId !== null &&
            callbacksRef.current.onStackCreateFolder
          ) {
            const standbyOrder = isMultiStackDrag
              ? expandStackOrder(liveOrder, chapterId, stackIds)
              : liveOrder;
            callbacksRef.current.onStackCreateFolder(
              stackIds,
              finalCreateWithChapterId,
              standbyOrder,
            );
            return;
          }
          // 严格所见即所得：未挤开目标卡且未锁定时松手绝不偷换位，多选成堆仅在折叠序变化后展开提交
          const collapsedChanged =
            reorderEnabled &&
            liveOrder.length === collapsedInitialOrder.length &&
            liveOrder.some((id, idx) => id !== collapsedInitialOrder[idx]);
          if (collapsedChanged) {
            const finalOrder = isMultiStackDrag
              ? expandStackOrder(liveOrder, chapterId, stackIds)
              : liveOrder;
            const changed =
              finalOrder.length === initialOrder.length &&
              finalOrder.some((id, idx) => id !== initialOrder[idx]);
            if (changed) {
              callbacksRef.current.onCommitOrder(finalOrder, isMultiStackDrag);
            }
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("contextmenu", onContextMenuCancel, true);
      window.addEventListener("pointerdown", onSecondaryPointerDown, true);
    },
    [
      disabled,
      reorderEnabled,
      coverDropEnabled,
      folderOpsEnabled,
      inFolderView,
      containerRef,
    ],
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
    floatingPreviewRef,
    lastDroppedRectRef,
    lastConsumedOverlayRef,
    shouldSuppressClick,
    createCardPointerDown,
  };
}
