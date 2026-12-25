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
  /** 暂停监听（例如弹窗/阅读器/下拉菜单覆盖在上方时） */
  disabled?: boolean;
  /** 列表模式（单列）上下直算下标；网格模式按缓存的行坐标 O(1) 游走且行内撞墙即停 */
  layout?: "grid" | "list";
  /** 初次进入时默认高亮的下标（例如选集抽屉或缩略页的当前项） */
  initialIndex?: number;
  /** 是否一打开即显现焦点框（浮层抽屉适合 true；书架/详情画廊保持 false 静默） */
  initiallyActive?: boolean;
  /** 按确认键（Space / Enter / Num5）时回调 */
  onConfirm: (index: number) => void;
  /** 按 Shift + 确认键时的次动作回调（如在历史/清单页直达作品详情） */
  onShiftConfirm?: (index: number) => void;
  /** 任意条目重置信号（例如切换筛选或目录时重置焦点） */
  resetKey?: string | number;
  /** 将裸 Space 的确认行为交由外部（例如长按空格抓起排序）仲裁，Enter/Numpad5 仍正常即时确认 */
  ignoreSpaceConfirm?: boolean;
}

interface CardGeom {
  index: number;
  cx: number;
  docTop: number;
  docBottom: number;
  height: number;
}

interface GridGeometry {
  rows: CardGeom[][];
  posByIndex: Map<number, { row: number; col: number; card: CardGeom }>;
  containerWidth: number;
  itemCount: number;
  builtAt: number;
}

interface AxisHoldState {
  dir: NavDirection;
  startedAt: number;
  nextStepAt: number;
}

const REPEAT_DELAY_MS = 230;
/** 单按临界阻尼弹簧自然频率（rad/s）：约 240ms 丝滑起止、零起步顿挫、连点速度无缝衔接 */
const SPRING_OMEGA_TAP = 19;
/** 长按连发高刚度紧跟频率（rad/s）：高刷顺滑且紧贴焦点不积压蓄力 */
const SPRING_OMEGA_HOLD = 44;

/** 主机/Steam 式渐进加速节拍：起步稳速可读，长按丝滑提速，松手即停 */
function computeRepeatIntervalMs(holdAfterDelayMs: number, fast: boolean): number {
  let interval: number;
  if (holdAfterDelayMs < 320) {
    const t = holdAfterDelayMs / 320;
    interval = 115 - t * 30; // 115ms → 85ms
  } else if (holdAfterDelayMs < 900) {
    const t = (holdAfterDelayMs - 320) / 580;
    interval = 85 - t * 33; // 85ms → 52ms
  } else {
    const t = Math.min(1, (holdAfterDelayMs - 900) / 600);
    interval = 52 - t * 14; // 52ms → 38ms
  }
  return fast ? Math.max(32, interval * 0.78) : interval;
}

/** 一次性测算并缓存所有卡片在滚动文档坐标系下的行分布（滚动期间坐标不变，后续 O(1) 查表零重排） */
function buildGridGeometry(
  container: HTMLElement,
  itemCount: number,
): GridGeometry {
  const cRect = container.getBoundingClientRect();
  const scrollTop = container.scrollTop;
  const nodes = container.querySelectorAll<HTMLElement>("[data-kb-nav-index]");
  const cards: CardGeom[] = [];

  nodes.forEach((el) => {
    const idx = Number(el.dataset.kbNavIndex);
    if (!Number.isFinite(idx)) return;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    cards.push({
      index: idx,
      cx: r.left - cRect.left + r.width / 2,
      docTop: r.top - cRect.top + scrollTop,
      docBottom: r.bottom - cRect.top + scrollTop,
      height: r.height,
    });
  });

  cards.sort((a, b) => a.index - b.index);

  const rows: CardGeom[][] = [];
  const posByIndex = new Map<
    number,
    { row: number; col: number; card: CardGeom }
  >();

  for (const card of cards) {
    const cy = card.docTop + card.height / 2;
    const prevRow = rows[rows.length - 1];
    if (!prevRow) {
      rows.push([card]);
      continue;
    }
    const refCard = prevRow[0];
    const refCy = refCard.docTop + refCard.height / 2;
    const rowTol = Math.max(16, Math.min(card.height, refCard.height) * 0.45);
    if (Math.abs(cy - refCy) <= rowTol) {
      prevRow.push(card);
    } else {
      rows.push([card]);
    }
  }

  for (let r = 0; r < rows.length; r++) {
    rows[r].sort((a, b) => a.cx - b.cx);
    for (let c = 0; c < rows[r].length; c++) {
      posByIndex.set(rows[r][c].index, { row: r, col: c, card: rows[r][c] });
    }
  }

  return {
    rows,
    posByIndex,
    containerWidth: container.clientWidth,
    itemCount,
    builtAt: performance.now(),
  };
}

/** 测量单张卡片的文档纵坐标（用于列表模式 O(1) 定位或缓存兜底） */
function readCardDocBounds(
  container: HTMLElement,
  index: number,
): { docTop: number; docBottom: number; cx: number } | null {
  const node = container.querySelector<HTMLElement>(
    `[data-kb-nav-index="${index}"]`,
  );
  if (!node) return null;
  const cRect = container.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  const scrollTop = container.scrollTop;
  return {
    docTop: r.top - cRect.top + scrollTop,
    docBottom: r.bottom - cRect.top + scrollTop,
    cx: r.left - cRect.left + r.width / 2,
  };
}

/**
 * 静默式网格/列表单手键盘导航 Hook：
 * - 鼠标浏览时完全静默不显示焦点框；
 * - 滚轮滑到页面下方后再按方向键时，优先就近认领当前视口内可见卡片，绝不把页面拉回顶部；
 * - 网格模式行内撞墙即停（A/D 永不跨栏或跳行），竖向移动记住列中心；
 * - 短按逐格微调 + 105ms 轻量平滑跟焦；长按采用主机/Steam 式渐进加速节拍 + 即时紧跟滚动，
 *   支持横纵双轴独立按键（按住 S 时顺手点 A/D 不打断下滑也不突兀加速），零蓄力甩尾、松手即停；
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
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);

  const geomCacheRef = useRef<GridGeometry | null>(null);
  const preferredCxRef = useRef<number | null>(null);
  const scrollAnimRafRef = useRef<number | null>(null);
  const scrollSpringRef = useRef<{
    active: boolean;
    current: number;
    target: number;
    velocity: number;
    omega: number;
    lastTime: number;
  }>({
    active: false,
    current: 0,
    target: 0,
    velocity: 0,
    omega: SPRING_OMEGA_TAP,
    lastTime: 0,
  });

  const cancelScrollAnim = useCallback(() => {
    if (scrollAnimRafRef.current !== null) {
      window.cancelAnimationFrame(scrollAnimRafRef.current);
      scrollAnimRafRef.current = null;
    }
    scrollSpringRef.current.active = false;
    scrollSpringRef.current.velocity = 0;
  }, []);

  const invalidateGeom = useCallback(() => {
    geomCacheRef.current = null;
  }, []);

  const getGeometry = useCallback(
    (allowReuseDuringHold: boolean): GridGeometry | null => {
      const container = containerRef.current;
      if (!container) return null;
      const cached = geomCacheRef.current;
      const now = performance.now();
      if (
        cached &&
        cached.itemCount === itemCount &&
        Math.abs(cached.containerWidth - container.clientWidth) <= 1 &&
        (allowReuseDuringHold || now - cached.builtAt < 350)
      ) {
        return cached;
      }
      const next = buildGridGeometry(container, itemCount);
      geomCacheRef.current = next;
      return next;
    },
    [containerRef, itemCount],
  );

  /** 将指定下标滚入舒适可视区域：基于临界阻尼弹簧，单按柔和起止且连点速度连续，长按高刚度紧跟零蓄力 */
  const ensureIndexVisible = useCallback(
    (
      index: number,
      isRepeat: boolean,
      precomputedBounds?: { docTop: number; docBottom: number } | null,
    ) => {
      const container = containerRef.current;
      if (!container) return;

      let bounds = precomputedBounds ?? null;
      if (!bounds) {
        const cachedCard = geomCacheRef.current?.posByIndex.get(index)?.card;
        if (cachedCard) {
          bounds = { docTop: cachedCard.docTop, docBottom: cachedCard.docBottom };
        } else {
          const measured = readCardDocBounds(container, index);
          if (measured) {
            bounds = { docTop: measured.docTop, docBottom: measured.docBottom };
          }
        }
      }
      if (!bounds) return;

      const viewHeight = container.clientHeight;
      if (viewHeight <= 0) return;

      const s = scrollSpringRef.current;
      const effectiveViewTop = s.active ? s.target : container.scrollTop;
      const maxScroll = Math.max(0, container.scrollHeight - viewHeight);
      const margin = Math.min(72, Math.floor(viewHeight * 0.14));

      let target = effectiveViewTop;
      if (bounds.docTop < effectiveViewTop + margin) {
        target = Math.max(0, bounds.docTop - margin);
      } else if (bounds.docBottom > effectiveViewTop + viewHeight - margin) {
        target = Math.min(maxScroll, bounds.docBottom - viewHeight + margin);
      }

      if (Math.abs(target - effectiveViewTop) < 1 && !s.active) return;

      const now = performance.now();
      if (!s.active) {
        s.active = true;
        s.current = container.scrollTop;
        s.velocity = 0;
        s.lastTime = now;
      }

      s.target = target;
      s.omega = isRepeat ? SPRING_OMEGA_HOLD : SPRING_OMEGA_TAP;

      // 长按高速巡航时限制最大追踪滞后，杜绝任何蓄力残留，松手即轻柔稳停在眼前
      if (isRepeat) {
        const maxLag = Math.max(160, (bounds.docBottom - bounds.docTop) * 0.65);
        const lag = s.target - s.current;
        if (Math.abs(lag) > maxLag) {
          s.current = s.target - Math.sign(lag) * maxLag;
          container.scrollTop = s.current;
        }
      }

      if (scrollAnimRafRef.current !== null) return;

      const tick = (frameNow: number) => {
        const el = containerRef.current;
        if (!el || !s.active) {
          scrollAnimRafRef.current = null;
          s.active = false;
          return;
        }
        const dt = Math.min(0.05, Math.max(0.001, (frameNow - s.lastTime) / 1000));
        s.lastTime = frameNow;

        const x = s.current - s.target;
        const exp = Math.exp(-s.omega * dt);
        const temp = s.velocity + s.omega * x;
        const nextX = (x + temp * dt) * exp;
        const nextV = (s.velocity - temp * s.omega * dt) * exp;

        s.current = s.target + nextX;
        s.velocity = nextV;

        if (Math.abs(nextX) < 0.5 && Math.abs(nextV) < 8) {
          el.scrollTop = s.target;
          s.current = s.target;
          s.velocity = 0;
          s.active = false;
          scrollAnimRafRef.current = null;
          return;
        }

        el.scrollTop = s.current;
        scrollAnimRafRef.current = window.requestAnimationFrame(tick);
      };

      scrollAnimRafRef.current = window.requestAnimationFrame(tick);
    },
    [containerRef],
  );

  /** 在当前滚动视口内挑选最符合直觉的初始落焦卡片（避免滚到下面按方向键跳回顶部） */
  const pickViewportAnchor = useCallback(
    (preferBottom: boolean): { index: number; cx: number | null; bounds: { docTop: number; docBottom: number } | null } => {
      const container = containerRef.current;
      if (!container || itemCount <= 0) {
        return {
          index: Math.min(Math.max(0, initialIndex), Math.max(0, itemCount - 1)),
          cx: null,
          bounds: null,
        };
      }

      const viewTop = container.scrollTop;
      const viewBottom = viewTop + container.clientHeight;

      // 1) 若之前记录的下标此刻就在当前视口中，优先原地续接不乱跳
      const prev = focusedRef.current;
      if (prev !== null && prev >= 0 && prev < itemCount) {
        const prevBounds = readCardDocBounds(container, prev);
        if (
          prevBounds &&
          prevBounds.docBottom > viewTop + 12 &&
          prevBounds.docTop < viewBottom - 12
        ) {
          return {
            index: prev,
            cx: prevBounds.cx,
            bounds: { docTop: prevBounds.docTop, docBottom: prevBounds.docBottom },
          };
        }
      }

      // 2) 否则扫描当前视口内的可见卡片，选第一张完整可见卡（按上键唤醒时优先末行首卡）
      const geom = getGeometry(false);
      if (geom && geom.rows.length > 0) {
        const fullRows: CardGeom[][] = [];
        const partialRows: CardGeom[][] = [];
        for (const row of geom.rows) {
          const first = row[0];
          const fullyVisible =
            first.docTop >= viewTop - 8 && first.docBottom <= viewBottom + 8;
          const overlaps =
            first.docBottom > viewTop + 10 && first.docTop < viewBottom - 10;
          if (fullyVisible) {
            fullRows.push(row);
          } else if (overlaps) {
            partialRows.push(row);
          }
        }
        const pool = fullRows.length > 0 ? fullRows : partialRows;
        if (pool.length > 0) {
          const chosenRow = preferBottom ? pool[pool.length - 1] : pool[0];
          const chosen = chosenRow[0];
          return {
            index: chosen.index,
            cx: chosen.cx,
            bounds: { docTop: chosen.docTop, docBottom: chosen.docBottom },
          };
        }
      }

      const fallbackIdx = Math.min(Math.max(0, initialIndex), itemCount - 1);
      return { index: fallbackIdx, cx: null, bounds: null };
    },
    [containerRef, itemCount, initialIndex, getGeometry],
  );

  /** 外部（如搜索框按 ↓ / Enter）主动将焦点交给当前视口首张可见卡片 */
  const activateFirstVisible = useCallback(() => {
    if (itemCount <= 0) return;
    invalidateGeom();
    const container = containerRef.current;
    if (!container) {
      setFocusedIndex(0);
      setKeyboardActive(true);
      return;
    }
    const viewTop = container.scrollTop;
    const viewBottom = viewTop + container.clientHeight;
    const geom = getGeometry(false);
    let chosen: CardGeom | null = null;
    if (geom && geom.rows.length > 0) {
      for (const row of geom.rows) {
        const first = row[0];
        if (first.docTop >= viewTop - 8 && first.docBottom <= viewBottom + 8) {
          chosen = first;
          break;
        }
      }
      if (!chosen) {
        for (const row of geom.rows) {
          const first = row[0];
          if (first.docBottom > viewTop + 10 && first.docTop < viewBottom - 10) {
            chosen = first;
            break;
          }
        }
      }
      if (!chosen) {
        chosen = geom.rows[0][0];
      }
    }
    const idx = chosen ? chosen.index : 0;
    preferredCxRef.current = chosen ? chosen.cx : null;
    focusedRef.current = idx;
    activeRef.current = true;
    setFocusedIndex(idx);
    setKeyboardActive(true);
    if (chosen) {
      ensureIndexVisible(idx, false, {
        docTop: chosen.docTop,
        docBottom: chosen.docBottom,
      });
    }
  }, [containerRef, itemCount, invalidateGeom, getGeometry, ensureIndexVisible]);

  // 筛选/目录切换时重置焦点与几何缓存
  useEffect(() => {
    cancelScrollAnim();
    invalidateGeom();
    preferredCxRef.current = null;
    if (initiallyActive && itemCount > 0) {
      const clamped = Math.min(Math.max(0, initialIndex), itemCount - 1);
      setFocusedIndex(clamped);
      setKeyboardActive(true);
    } else {
      setFocusedIndex(null);
      setKeyboardActive(false);
    }
  }, [resetKey, initiallyActive, initialIndex, itemCount > 0, cancelScrollAnim, invalidateGeom]);

  // 列表长度变化时防止越界并失效几何缓存
  useEffect(() => {
    invalidateGeom();
    if (itemCount <= 0) {
      setFocusedIndex(null);
      setKeyboardActive(false);
      return;
    }
    setFocusedIndex((prev) =>
      prev === null ? null : Math.min(prev, itemCount - 1),
    );
  }, [itemCount, invalidateGeom]);

  // 用户手动滚轮或按压容器时立即让出平滑滚动控制权
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const stop = () => cancelScrollAnim();
    container.addEventListener("wheel", stop, { passive: true });
    container.addEventListener("pointerdown", stop, { passive: true });
    return () => {
      container.removeEventListener("wheel", stop);
      container.removeEventListener("pointerdown", stop);
      cancelScrollAnim();
    };
  }, [containerRef, cancelScrollAnim]);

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
    if (disabled || itemCount <= 0) {
      cancelScrollAnim();
      return;
    }

    const heldCodes = new Map<string, NavDirection>();
    let vHold: AxisHoldState | null = null;
    let hHold: AxisHoldState | null = null;
    let shiftHeld = false;
    let tickerRaf: number | null = null;

    const stopTicker = () => {
      if (tickerRaf !== null) {
        window.cancelAnimationFrame(tickerRaf);
        tickerRaf = null;
      }
    };

    const clearAllHolds = () => {
      heldCodes.clear();
      vHold = null;
      hHold = null;
      shiftHeld = false;
      stopTicker();
    };

    const stepDirection = (
      dir: NavDirection,
      fast: boolean,
      isRepeat: boolean,
    ) => {
      const current = focusedRef.current;

      // 静默态首次按键唤醒：优先认领当前视口内可见卡片，绝不把滚条拉回最顶部
      if (!activeRef.current || current === null) {
        const picked = pickViewportAnchor(dir === "up");
        preferredCxRef.current = picked.cx;
        focusedRef.current = picked.index;
        activeRef.current = true;
        setFocusedIndex(picked.index);
        setKeyboardActive(true);
        ensureIndexVisible(picked.index, isRepeat, picked.bounds);
        return;
      }

      if (layout === "list") {
        // 单列列表：左右方向行内撞墙即停（安全容错，不跨栏也不跳行）
        if (dir === "left" || dir === "right") {
          return;
        }
        const step = fast ? (isRepeat ? 4 : 5) : 1;
        const next =
          dir === "up"
            ? Math.max(0, current - step)
            : Math.min(itemCount - 1, current + step);
        if (next === current) return;
        focusedRef.current = next;
        activeRef.current = true;
        setFocusedIndex(next);
        setKeyboardActive(true);
        ensureIndexVisible(next, isRepeat);
        return;
      }

      // 网格模式：基于缓存的行坐标 O(1) 定位
      const geom = getGeometry(isRepeat);
      if (!geom || geom.rows.length === 0) {
        return;
      }

      const pos = geom.posByIndex.get(current);
      if (!pos) {
        const picked = pickViewportAnchor(dir === "up");
        preferredCxRef.current = picked.cx;
        focusedRef.current = picked.index;
        activeRef.current = true;
        setFocusedIndex(picked.index);
        setKeyboardActive(true);
        ensureIndexVisible(picked.index, isRepeat, picked.bounds);
        return;
      }

      let targetCard: CardGeom = pos.card;

      if (dir === "left" || dir === "right") {
        // 行内撞墙即停：不跨栏，不跳行
        const rowCards = geom.rows[pos.row];
        const step = fast ? 3 : 1;
        const nextCol =
          dir === "left"
            ? Math.max(0, pos.col - step)
            : Math.min(rowCards.length - 1, pos.col + step);
        if (nextCol === pos.col) return;
        targetCard = rowCards[nextCol];
        preferredCxRef.current = targetCard.cx;
      } else {
        const rowStep = fast ? (isRepeat ? 2 : 3) : 1;
        const nextRow =
          dir === "up"
            ? Math.max(0, pos.row - rowStep)
            : Math.min(geom.rows.length - 1, pos.row + rowStep);
        if (nextRow === pos.row) return;
        const targetRow = geom.rows[nextRow];
        const targetCx = preferredCxRef.current ?? pos.card.cx;
        let best = targetRow[0];
        let bestDx = Math.abs(best.cx - targetCx);
        for (let i = 1; i < targetRow.length; i++) {
          const dx = Math.abs(targetRow[i].cx - targetCx);
          if (dx < bestDx) {
            best = targetRow[i];
            bestDx = dx;
          }
        }
        targetCard = best;
      }

      if (targetCard.index === current) return;
      focusedRef.current = targetCard.index;
      activeRef.current = true;
      setFocusedIndex(targetCard.index);
      setKeyboardActive(true);
      ensureIndexVisible(targetCard.index, isRepeat, {
        docTop: targetCard.docTop,
        docBottom: targetCard.docBottom,
      });
    };

    const runTicker = (now: number) => {
      tickerRaf = null;
      if (!vHold && !hHold) return;

      // 竖轴与横轴独立推进：按住 S 顺手点 A/D 时绝不互相打断或突兀加速
      if (vHold && now >= vHold.nextStepAt) {
        const holdAfter = Math.max(0, now - vHold.startedAt - REPEAT_DELAY_MS);
        stepDirection(vHold.dir, shiftHeld, true);
        vHold.nextStepAt = now + computeRepeatIntervalMs(holdAfter, shiftHeld);
      }
      if (hHold && now >= hHold.nextStepAt) {
        const holdAfter = Math.max(0, now - hHold.startedAt - REPEAT_DELAY_MS);
        stepDirection(hHold.dir, shiftHeld, true);
        hHold.nextStepAt = now + computeRepeatIntervalMs(holdAfter, shiftHeld);
      }

      if (vHold || hHold) {
        tickerRaf = window.requestAnimationFrame(runTicker);
      }
    };

    const ensureTickerRunning = () => {
      if (tickerRaf === null && (vHold || hHold)) {
        tickerRaf = window.requestAnimationFrame(runTicker);
      }
    };

    const recomputeAxisFromHeld = (axis: "vertical" | "horizontal") => {
      let lastDir: NavDirection | null = null;
      heldCodes.forEach((d) => {
        const isV = d === "up" || d === "down";
        if ((axis === "vertical") === isV) {
          lastDir = d;
        }
      });
      if (axis === "vertical") {
        if (!lastDir) {
          vHold = null;
        } else if (!vHold || vHold.dir !== lastDir) {
          const now = performance.now();
          vHold = {
            dir: lastDir,
            startedAt: now,
            nextStepAt: now + REPEAT_DELAY_MS,
          };
        }
      } else {
        if (!lastDir) {
          hHold = null;
        } else if (!hHold || hHold.dir !== lastDir) {
          const now = performance.now();
          hHold = {
            dir: lastDir,
            startedAt: now,
            nextStepAt: now + REPEAT_DELAY_MS,
          };
        }
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableElement(e.target)) return;

      if (e.key === "Shift") {
        shiftHeld = true;
      }

      const dir = resolveNavDirection(e);
      if (dir) {
        e.preventDefault();
        shiftHeld = e.shiftKey;

        // 屏蔽系统 30Hz OS repeat（由自研渐进加速 ticker 精准接管，杜绝慢爬与蓄力）
        if (e.repeat && heldCodes.has(e.code)) {
          return;
        }

        const isVertical = dir === "up" || dir === "down";
        // 更新按住映射（删除再插入保持最新按下序）
        heldCodes.delete(e.code);
        heldCodes.set(e.code, dir);

        const now = performance.now();
        if (isVertical) {
          vHold = { dir, startedAt: now, nextStepAt: now + REPEAT_DELAY_MS };
        } else {
          hHold = { dir, startedAt: now, nextStepAt: now + REPEAT_DELAY_MS };
        }

        // 若另一轴已经在持续连发，本次插按视为连发期即刻微调，避免平滑动画打架
        const otherAxisRepeating = isVertical
          ? Boolean(hHold && now - hHold.startedAt >= REPEAT_DELAY_MS)
          : Boolean(vHold && now - vHold.startedAt >= REPEAT_DELAY_MS);
        stepDirection(dir, e.shiftKey, otherAxisRepeating);
        ensureTickerRunning();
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

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Shift") {
        shiftHeld = false;
      }
      const releasedDir = heldCodes.get(e.code);
      if (!releasedDir) return;
      heldCodes.delete(e.code);
      if (releasedDir === "up" || releasedDir === "down") {
        recomputeAxisFromHeld("vertical");
      } else {
        recomputeAxisFromHeld("horizontal");
      }
      if (!vHold && !hHold) {
        stopTicker();
      }
    };

    const onWindowBlur = () => {
      clearAllHolds();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearAllHolds();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearAllHolds();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    disabled,
    itemCount,
    layout,
    shortcuts.confirm,
    ignoreSpaceConfirm,
    cancelScrollAnim,
    pickViewportAnchor,
    getGeometry,
    ensureIndexVisible,
  ]);

  const activeFocusIndex = keyboardActive ? focusedIndex : null;

  return {
    activeFocusIndex,
    keyboardActive,
    setFocusedIndex,
    setKeyboardActive,
    activateFirstVisible,
  };
}
