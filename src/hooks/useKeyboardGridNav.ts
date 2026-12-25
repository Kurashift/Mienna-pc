import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  isEditableElement,
  matchesShortcut,
  matchesShortcutWithShift,
  resolveNavDirection,
  type NavDirection,
  type ShortcutMap,
} from "../shortcuts";

interface UseKeyboardGridNavOptions {
  /** 可滚动的网格/列表容器 */
  containerRef: RefObject<HTMLElement | null>;
  /** 参与导航的有序条目数 */
  itemCount: number;
  /** 快捷键配置（用于确认键匹配） */
  shortcuts: ShortcutMap;
  /** 暂停监听（例如弹窗/阅读器覆盖在上方时） */
  disabled?: boolean;
  /** 列表模式（单列）可加速上下跳转；网格模式按真实 DOM 几何坐标找最近邻居 */
  layout?: "grid" | "list";
  /** 初次进入时默认高亮的下标（例如选集抽屉或缩略页的当前项） */
  initialIndex?: number;
  /** 是否一打开即显现焦点框（浮层抽屉适合 true；书架/详情画廊保持 false 静默） */
  initiallyActive?: boolean;
  /** 按确认键（Space / Enter / Num5）时回调 */
  onConfirm: (index: number) => void;
  /** 按 Shift + 确认键时的次动作回调（如在历史/清单页直达作品详情） */
  onShiftConfirm?: (index: number) => void;
  /** 焦点处于最左边界并继续按左方向键时回调（用于滑入左侧导航栏） */
  onBoundaryLeft?: () => void;
  /** 外部主动交还焦点给内容区时递增，立即点亮焦点框 */
  enterFocusSignal?: number;
  /** 外部收回焦点时递增，隐藏焦点框但保留上次下标 */
  clearFocusSignal?: number;
  /** 任意条目重置信号（例如切换筛选或目录时重置焦点） */
  resetKey?: string | number;
  /** 将裸 Space 的确认行为交由外部（例如长按空格抓起排序）仲裁，Enter/Numpad5 仍正常即时确认 */
  ignoreSpaceConfirm?: boolean;
}

interface CardRect {
  index: number;
  el: HTMLElement;
  cx: number;
  cy: number;
  top: number;
  bottom: number;
}

function collectNavCards(container: HTMLElement): CardRect[] {
  const nodes = container.querySelectorAll<HTMLElement>("[data-kb-nav-index]");
  const cards: CardRect[] = [];
  nodes.forEach((el) => {
    const idx = Number(el.dataset.kbNavIndex);
    if (!Number.isFinite(idx)) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    cards.push({
      index: idx,
      el,
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
      top: rect.top,
      bottom: rect.bottom,
    });
  });
  cards.sort((a, b) => a.index - b.index);
  return cards;
}

/** 按屏幕几何坐标找上/下行中水平中心最接近的卡片，兼容动态列数与日期分组标题。 */
function findVerticalNeighbor(
  cards: CardRect[],
  currentIdx: number,
  dir: "up" | "down",
  steps: number,
): number {
  if (cards.length === 0) return currentIdx;
  let cur = currentIdx;
  for (let s = 0; s < steps; s++) {
    const curCard = cards.find((c) => c.index === cur);
    if (!curCard) break;
    const rowTolerance = Math.max(12, (curCard.bottom - curCard.top) * 0.35);

    const candidates = cards.filter((c) =>
      dir === "down"
        ? c.cy > curCard.cy + rowTolerance
        : c.cy < curCard.cy - rowTolerance,
    );
    if (candidates.length === 0) break;

    // 先找到紧邻的下一行/上一行垂直距离，再在同行内挑水平中心最近的卡片
    const nearestRowDist = Math.min(
      ...candidates.map((c) => Math.abs(c.cy - curCard.cy)),
    );
    const band = Math.max(24, (curCard.bottom - curCard.top) * 0.55);
    const sameRow = candidates.filter(
      (c) => Math.abs(Math.abs(c.cy - curCard.cy) - nearestRowDist) <= band,
    );

    let best = sameRow[0];
    let bestDx = Math.abs(best.cx - curCard.cx);
    for (let i = 1; i < sameRow.length; i++) {
      const dx = Math.abs(sameRow[i].cx - curCard.cx);
      if (dx < bestDx) {
        best = sameRow[i];
        bestDx = dx;
      }
    }
    if (best.index === cur) break;
    cur = best.index;
  }
  return cur;
}

function isAtGridLeftEdge(cards: CardRect[], currentIdx: number): boolean {
  const curCard = cards.find((c) => c.index === currentIdx);
  if (!curCard) return currentIdx === 0;
  const band = Math.max(24, (curCard.bottom - curCard.top) * 0.55);
  return !cards.some(
    (c) =>
      c.index !== curCard.index &&
      Math.abs(c.cy - curCard.cy) <= band &&
      c.cx < curCard.cx - 8,
  );
}

/**
 * 静默式网格/列表单手键盘导航 Hook：
 * - 鼠标浏览时完全静默不显示焦点框；
 * - 一旦按下 WASD / 方向键 / 小键盘 8426 即刻点亮克制焦点框并自动滚动居中；
 * - 按 Shift + 方向键加速大步移动；
 * - 移动鼠标超过阈值后自动淡出焦点框，不破坏画廊观感。
 */
export function useKeyboardGridNav({
  containerRef,
  itemCount,
  shortcuts,
  disabled = false,
  layout = "grid",
  initialIndex = 0,
  initiallyActive = false,
  onConfirm,
  onShiftConfirm,
  onBoundaryLeft,
  enterFocusSignal = 0,
  clearFocusSignal = 0,
  resetKey,
  ignoreSpaceConfirm = false,
}: UseKeyboardGridNavOptions) {
  const [focusedIndex, setFocusedIndex] = useState<number | null>(
    initiallyActive && itemCount > 0
      ? Math.min(Math.max(0, initialIndex), itemCount - 1)
      : null,
  );
  const [keyboardActive, setKeyboardActive] = useState<boolean>(
    initiallyActive && itemCount > 0,
  );

  const focusedRef = useRef<number | null>(focusedIndex);
  focusedRef.current = focusedIndex;
  const activeRef = useRef<boolean>(keyboardActive);
  activeRef.current = keyboardActive;
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;
  const onShiftConfirmRef = useRef(onShiftConfirm);
  onShiftConfirmRef.current = onShiftConfirm;
  const onBoundaryLeftRef = useRef(onBoundaryLeft);
  onBoundaryLeftRef.current = onBoundaryLeft;
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
  const lastEnterSignalRef = useRef<number>(enterFocusSignal);
  const lastClearSignalRef = useRef<number>(clearFocusSignal);

  // 筛选/目录切换时重置焦点
  useEffect(() => {
    if (initiallyActive && itemCount > 0) {
      const clamped = Math.min(Math.max(0, initialIndex), itemCount - 1);
      setFocusedIndex(clamped);
      setKeyboardActive(true);
    } else {
      setFocusedIndex(null);
      setKeyboardActive(false);
    }
  }, [resetKey, initiallyActive, initialIndex, itemCount > 0]);

  // 列表长度缩短时防止越界
  useEffect(() => {
    if (itemCount <= 0) {
      setFocusedIndex(null);
      setKeyboardActive(false);
      return;
    }
    setFocusedIndex((prev) =>
      prev === null ? null : Math.min(prev, itemCount - 1),
    );
  }, [itemCount]);

  const scrollIndexIntoView = useCallback(
    (index: number) => {
      const container = containerRef.current;
      if (!container) return;
      const node = container.querySelector<HTMLElement>(
        `[data-kb-nav-index="${index}"]`,
      );
      if (node) {
        node.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    },
    [containerRef],
  );

  // 外部交还焦点（如从左侧导航栏按 D/Space 进入内容区）
  useEffect(() => {
    if (enterFocusSignal === lastEnterSignalRef.current) return;
    lastEnterSignalRef.current = enterFocusSignal;
    if (enterFocusSignal <= 0 || itemCount <= 0) return;
    const prev = focusedRef.current;
    const targetIdx =
      prev !== null
        ? Math.min(Math.max(0, prev), itemCount - 1)
        : Math.min(Math.max(0, initialIndex), itemCount - 1);
    setFocusedIndex(targetIdx);
    setKeyboardActive(true);
    requestAnimationFrame(() => scrollIndexIntoView(targetIdx));
  }, [enterFocusSignal, itemCount, initialIndex, scrollIndexIntoView]);

  // 外部收回焦点（如切入左侧导航栏焦点时）
  useEffect(() => {
    if (clearFocusSignal === lastClearSignalRef.current) return;
    lastClearSignalRef.current = clearFocusSignal;
    if (clearFocusSignal <= 0) return;
    setKeyboardActive(false);
  }, [clearFocusSignal]);

  // 仅当真正移动鼠标（> 10px）时退出键盘焦点态，避免滚动导致光标相对移动误取消
  useEffect(() => {
    if (disabled || !keyboardActive) return;
    const onMouseMove = (e: MouseEvent) => {
      const prev = lastMousePosRef.current;
      if (!prev) {
        lastMousePosRef.current = { x: e.clientX, y: e.clientY };
        return;
      }
      if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 10) {
        lastMousePosRef.current = null;
        setKeyboardActive(false);
      }
    };
    window.addEventListener("mousemove", onMouseMove, { passive: true });
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      lastMousePosRef.current = null;
    };
  }, [disabled, keyboardActive]);

  useEffect(() => {
    if (disabled || itemCount <= 0) return;

    const moveByDirection = (dir: NavDirection, fast: boolean) => {
      const current = focusedRef.current;
      if (!activeRef.current || current === null) {
        const anchor =
          current !== null && current >= 0 && current < itemCount
            ? current
            : initialIndex;
        const startIdx = Math.min(Math.max(0, anchor), itemCount - 1);
        setFocusedIndex(startIdx);
        setKeyboardActive(true);
        requestAnimationFrame(() => scrollIndexIntoView(startIdx));
        return;
      }

      const step = fast ? (layout === "list" ? 5 : 3) : 1;
      let next = current;

      if (layout === "list") {
        if (dir === "left" && onBoundaryLeftRef.current) {
          setKeyboardActive(false);
          onBoundaryLeftRef.current();
          return;
        }
        if (dir === "up" || dir === "left") {
          next = Math.max(0, current - step);
        } else {
          next = Math.min(itemCount - 1, current + step);
        }
      } else if (dir === "left") {
        if (onBoundaryLeftRef.current) {
          const container = containerRef.current;
          const cards = container ? collectNavCards(container) : [];
          if (
            cards.length > 0
              ? isAtGridLeftEdge(cards, current)
              : current === 0
          ) {
            setKeyboardActive(false);
            onBoundaryLeftRef.current();
            return;
          }
        }
        next = Math.max(0, current - (fast ? 5 : 1));
      } else if (dir === "right") {
        next = Math.min(itemCount - 1, current + (fast ? 5 : 1));
      } else {
        const container = containerRef.current;
        if (container) {
          const cards = collectNavCards(container);
          next = findVerticalNeighbor(cards, current, dir, step);
        } else {
          next =
            dir === "up"
              ? Math.max(0, current - step)
              : Math.min(itemCount - 1, current + step);
        }
      }

      setFocusedIndex(next);
      setKeyboardActive(true);
      requestAnimationFrame(() => scrollIndexIntoView(next));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;

      const dir = resolveNavDirection(e);
      if (dir) {
        e.preventDefault();
        moveByDirection(dir, e.shiftKey);
        return;
      }

      if (activeRef.current && focusedRef.current !== null) {
        if (
          onShiftConfirmRef.current &&
          matchesShortcutWithShift(e, shortcuts.confirm)
        ) {
          e.preventDefault();
          onShiftConfirmRef.current(focusedRef.current);
          return;
        }
        if (matchesShortcut(e, shortcuts.confirm)) {
          if (
            ignoreSpaceConfirm &&
            e.code === "Space" &&
            !e.ctrlKey &&
            !e.altKey &&
            !e.metaKey &&
            !e.shiftKey
          ) {
            return;
          }
          e.preventDefault();
          onConfirmRef.current(focusedRef.current);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    disabled,
    itemCount,
    layout,
    initialIndex,
    shortcuts.confirm,
    ignoreSpaceConfirm,
    containerRef,
    scrollIndexIntoView,
  ]);

  const activeFocusIndex = keyboardActive ? focusedIndex : null;

  return {
    activeFocusIndex,
    keyboardActive,
    setFocusedIndex,
    setKeyboardActive,
  };
}
