import { useEffect, useRef, useState, type RefObject } from "react";
import {
  isEditableElement,
  matchesShortcut,
  resolveNavDirection,
  type NavDirection,
  type ShortcutMap,
} from "../shortcuts";

export interface KeyboardReorderState {
  /** 当前已进入抓起态的卡片 gestureId */
  grabbedId: number;
  /** 实时预览顺序（喂入渲染列表以触发 FLIP 平滑让位） */
  previewIds: number[];
  /** 是否相对抓起前实际改变了位置 */
  hasMoved: boolean;
}

interface UseKeyboardReorderOptions {
  containerRef: RefObject<HTMLElement | null>;
  /** 当前展示的有序 gestureId 列表（篇目正 ID / 文件夹负 ID） */
  orderedIds: number[];
  /** 读取当前处于激活态的键盘焦点下标（null 表示未处于键盘导航态） */
  getActiveFocusIndex: () => number | null;
  layout: "grid" | "list";
  shortcuts: ShortcutMap;
  /** 外部禁用（弹窗/多选/阅读器/条目不足 2 个等） */
  disabled?: boolean;
  /** 未触发抓起时的短按空格回落：照常打开当前卡片 */
  onShortPressConfirm: (index: number) => void;
  /** 每次挪位后同步更新键盘导航焦点下标 */
  onFocusIndexChange: (index: number) => void;
  /** 松开空格且位置有变化时提交新排序 */
  onCommitOrder: (newOrderedIds: number[]) => void;
}

interface CardGeom {
  index: number;
  cx: number;
  cy: number;
  top: number;
  bottom: number;
}

function collectCardGeoms(container: HTMLElement): CardGeom[] {
  const nodes = container.querySelectorAll<HTMLElement>("[data-kb-nav-index]");
  const out: CardGeom[] = [];
  nodes.forEach((el) => {
    const idx = Number(el.dataset.kbNavIndex);
    if (!Number.isFinite(idx)) return;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    out.push({
      index: idx,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      top: r.top,
      bottom: r.bottom,
    });
  });
  out.sort((a, b) => a.index - b.index);
  return out;
}

/** 按真实渲染坐标找上/下行中水平中心最接近的槽位下标（兼容动态列数） */
function findVerticalTargetIndex(
  container: HTMLElement | null,
  currentIdx: number,
  total: number,
  dir: "up" | "down",
  steps: number,
): number {
  if (!container || total <= 1) return currentIdx;
  const cards = collectCardGeoms(container);
  if (cards.length === 0) {
    return dir === "up"
      ? Math.max(0, currentIdx - steps)
      : Math.min(total - 1, currentIdx + steps);
  }
  let cur = currentIdx;
  for (let s = 0; s < steps; s++) {
    const curCard = cards.find((c) => c.index === cur);
    if (!curCard) break;
    const rowTol = Math.max(12, (curCard.bottom - curCard.top) * 0.35);
    const candidates = cards.filter((c) =>
      dir === "down"
        ? c.cy > curCard.cy + rowTol
        : c.cy < curCard.cy - rowTol,
    );
    if (candidates.length === 0) {
      // 已到首行或末行时，按上/下允许顺势贴边到第 0 格或最后一格
      cur = dir === "up" ? 0 : total - 1;
      break;
    }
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

function sameOrder(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const HOLD_ARM_MS = 220;

/**
 * 漫画详情页键盘长按空格重排状态机：
 * - 短按空格（未超 220ms 且未按方向键）：照常触发确认打开；
 * - 按住空格超 220ms，或按住期间立刻按 WASD/方向键/小键盘 8426：无缝抓起当前焦点卡片并实时移位；
 * - 松开空格：若顺序有变则提交持久化，无变化则静默放下不误打开；
 * - 抓起期间按 Esc / Tab 或窗口失焦：取消排序并平滑回位。
 */
export function useKeyboardReorder({
  containerRef,
  orderedIds,
  getActiveFocusIndex,
  layout,
  shortcuts,
  disabled = false,
  onShortPressConfirm,
  onFocusIndexChange,
  onCommitOrder,
}: UseKeyboardReorderOptions) {
  const [reorderState, setReorderState] =
    useState<KeyboardReorderState | null>(null);

  const sessionRef = useRef<{
    mode: "holding" | "grabbing";
    grabbedId: number;
    initialIndex: number;
    currentIndex: number;
    initialIds: number[];
    previewIds: number[];
    armTimer: number | null;
  } | null>(null);

  const orderedIdsRef = useRef(orderedIds);
  orderedIdsRef.current = orderedIds;
  const getActiveFocusRef = useRef(getActiveFocusIndex);
  getActiveFocusRef.current = getActiveFocusIndex;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const shortcutsRef = useRef(shortcuts);
  shortcutsRef.current = shortcuts;
  const onShortPressRef = useRef(onShortPressConfirm);
  onShortPressRef.current = onShortPressConfirm;
  const onFocusIndexChangeRef = useRef(onFocusIndexChange);
  onFocusIndexChangeRef.current = onFocusIndexChange;
  const onCommitOrderRef = useRef(onCommitOrder);
  onCommitOrderRef.current = onCommitOrder;

  const cancelSession = () => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.armTimer !== null) {
      window.clearTimeout(s.armTimer);
    }
    const restoreIndex = s.initialIndex;
    const wasGrabbing = s.mode === "grabbing";
    sessionRef.current = null;
    setReorderState(null);
    if (wasGrabbing) {
      onFocusIndexChangeRef.current(restoreIndex);
    }
  };

  // 外部禁用或列表切换时安全取消
  useEffect(() => {
    if (disabled) {
      cancelSession();
    }
  }, [disabled]);

  useEffect(() => {
    return () => {
      const s = sessionRef.current;
      if (s?.armTimer !== null && s?.armTimer !== undefined) {
        window.clearTimeout(s.armTimer);
      }
      sessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (disabled) return;

    const scrollCardIntoView = (id: number) => {
      window.requestAnimationFrame(() => {
        const container = containerRef.current;
        if (!container) return;
        const el = container.querySelector<HTMLElement>(
          `[data-chapter-card-id="${id}"]`,
        );
        el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
    };

    const promoteToGrabbing = () => {
      const s = sessionRef.current;
      if (!s || s.mode === "grabbing") return;
      if (s.armTimer !== null) {
        window.clearTimeout(s.armTimer);
        s.armTimer = null;
      }
      s.mode = "grabbing";
      setReorderState({
        grabbedId: s.grabbedId,
        previewIds: s.previewIds,
        hasMoved: !sameOrder(s.previewIds, s.initialIds),
      });
    };

    const moveGrabbed = (dir: NavDirection, fast: boolean) => {
      const s = sessionRef.current;
      if (!s) return;
      if (s.mode === "holding") {
        promoteToGrabbing();
      }
      const len = s.previewIds.length;
      if (len <= 1) return;

      const curIdx = s.currentIndex;
      let targetIdx = curIdx;

      if (layoutRef.current === "list") {
        const step = fast ? 5 : 1;
        if (dir === "up" || dir === "left") {
          targetIdx = Math.max(0, curIdx - step);
        } else {
          targetIdx = Math.min(len - 1, curIdx + step);
        }
      } else if (dir === "left") {
        targetIdx = Math.max(0, curIdx - (fast ? 3 : 1));
      } else if (dir === "right") {
        targetIdx = Math.min(len - 1, curIdx + (fast ? 3 : 1));
      } else {
        targetIdx = findVerticalTargetIndex(
          containerRef.current,
          curIdx,
          len,
          dir,
          fast ? 2 : 1,
        );
      }

      if (targetIdx === curIdx) return;
      const nextIds = s.previewIds.slice();
      const [moved] = nextIds.splice(curIdx, 1);
      nextIds.splice(targetIdx, 0, moved);
      s.previewIds = nextIds;
      s.currentIndex = targetIdx;

      setReorderState({
        grabbedId: s.grabbedId,
        previewIds: nextIds,
        hasMoved: !sameOrder(nextIds, s.initialIds),
      });
      onFocusIndexChangeRef.current(targetIdx);
      scrollCardIntoView(s.grabbedId);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) return;

      const s = sessionRef.current;

      // 正在按住或抓起期间的键位仲裁（capture 阶段优先拦截，防止误触发页面返回或滚动）
      if (s) {
        if (e.code === "Space") {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (
          e.key === "Escape" ||
          matchesShortcut(e, shortcutsRef.current.goBack)
        ) {
          e.preventDefault();
          e.stopPropagation();
          cancelSession();
          return;
        }
        const dir = resolveNavDirection(e);
        if (dir) {
          e.preventDefault();
          e.stopPropagation();
          moveGrabbed(dir, e.shiftKey);
          return;
        }
        return;
      }

      // 空闲态：仅当键盘焦点正落在某张卡片上，按下裸 Space 时接管
      if (
        e.code === "Space" &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        !e.shiftKey
      ) {
        const focusIdx = getActiveFocusRef.current();
        const ids = orderedIdsRef.current;
        if (focusIdx === null || focusIdx < 0 || focusIdx >= ids.length) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (e.repeat) return;

        // 仅 1 张卡片时无需排序，直接短按确认
        if (ids.length <= 1) {
          onShortPressRef.current(focusIdx);
          return;
        }

        const grabbedId = ids[focusIdx];
        const snapshot = ids.slice();
        const timer = window.setTimeout(() => {
          promoteToGrabbing();
        }, HOLD_ARM_MS);

        sessionRef.current = {
          mode: "holding",
          grabbedId,
          initialIndex: focusIdx,
          currentIndex: focusIdx,
          initialIds: snapshot,
          previewIds: snapshot,
          armTimer: timer,
        };
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      const s = sessionRef.current;
      if (!s) return;
      e.preventDefault();
      e.stopPropagation();

      if (s.armTimer !== null) {
        window.clearTimeout(s.armTimer);
      }

      if (s.mode === "holding") {
        const confirmIdx = s.initialIndex;
        sessionRef.current = null;
        onShortPressRef.current(confirmIdx);
        return;
      }

      // Grabbing 态松开空格：有改动则提交排序，无改动则静默放下
      const changed = !sameOrder(s.previewIds, s.initialIds);
      const finalIds = s.previewIds;
      sessionRef.current = null;
      setReorderState(null);
      if (changed) {
        onCommitOrderRef.current(finalIds);
      }
    };

    const onBlur = () => {
      cancelSession();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [disabled, containerRef]);

  return {
    reorderState,
    isGrabbing: reorderState !== null,
    cancel: cancelSession,
  };
}
