import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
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
  el: HTMLElement;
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
/** 单按临界阻尼弹簧自然频率（rad/s）：柔和起步、约 260ms 丝滑收尾、零起步顿挫 */
const SPRING_OMEGA_TAP = 15.5;
/** 长按巡航目标自然频率（rad/s）：平滑渐变逼近、零锯齿瞬移、离散行阶跃自然滤成匀速丝绸轨迹 */
const SPRING_OMEGA_HOLD = 25;

/** 主机/Steam 式渐进加速节拍：起步稳速跟眼，长按丝滑提速且封顶在清晰可读巡航速度 */
function computeRepeatIntervalMs(holdAfterDelayMs: number, fast: boolean): number {
  let interval: number;
  if (holdAfterDelayMs < 340) {
    const t = holdAfterDelayMs / 340;
    interval = 120 - t * 28; // 120ms → 92ms
  } else if (holdAfterDelayMs < 960) {
    const t = (holdAfterDelayMs - 340) / 620;
    interval = 92 - t * 20; // 92ms → 72ms
  } else {
    const t = Math.min(1, (holdAfterDelayMs - 960) / 500);
    interval = 72 - t * 6; // 72ms → 66ms (~15 行/秒)
  }
  return fast ? Math.max(54, interval * 0.8) : interval;
}

/** 一次性测算并缓存所有卡片在滚动文档坐标系下的行分布与 DOM 引用（滚动期间 0 次重排 / 0 次 querySelector） */
function buildGridGeometry(
  container: HTMLElement,
  itemCount: number,
  layout: "grid" | "list",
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
      el,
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

  if (layout === "list") {
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      rows.push([card]);
      posByIndex.set(card.index, { row: i, col: 0, card });
    }
  } else {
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
  }

  return {
    rows,
    posByIndex,
    containerWidth: container.clientWidth,
    itemCount,
    builtAt: performance.now(),
  };
}

/** 测量单张卡片的文档纵坐标（仅作缓存未就绪时的兜底） */
function readCardDocBounds(
  container: HTMLElement,
  index: number,
): { docTop: number; docBottom: number; cx: number; el: HTMLElement } | null {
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
    el: node,
  };
}

/**
 * 零重渲染、单 rAF 物理弹簧键盘导航 Hook：
 * - 焦点高亮通过纯 DOM 属性 `data-kb-focused="true"` 增量切换（导航全程 0 次 React 重渲染，稳住 500+ 卡片 120fps）；
 * - 按键连发节拍与临界阻尼弹簧合并在同一 VSync `rAF` 时钟域内推进，零时钟错拍、零硬拉瞬移、零蓄力甩尾；
 * - 鼠标滚轮滑到页面下方后再按方向键，优先就近认领当前视口内可见卡片，绝不把页面拉回顶部；
 * - 网格与列表模式均行内撞墙即停（A/D 永不跨栏或跳行），竖向移动记住列中心；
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
  const focusedRef = useRef<number | null>(
    initiallyActive && itemCount > 0
      ? Math.min(Math.max(0, initialIndex), itemCount - 1)
      : null,
  );
  const activeRef = useRef<boolean>(initiallyActive && itemCount > 0);
  const highlightedElRef = useRef<HTMLElement | null>(null);

  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;
  const onShiftConfirmRef = useRef(onShiftConfirm);
  onShiftConfirmRef.current = onShiftConfirm;
  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);

  const geomCacheRef = useRef<GridGeometry | null>(null);
  const preferredCxRef = useRef<number | null>(null);

  const masterRafRef = useRef<number | null>(null);
  const lastRafTimeRef = useRef<number>(0);

  const springRef = useRef<{
    active: boolean;
    current: number;
    target: number;
    velocity: number;
    omega: number;
    targetOmega: number;
  }>({
    active: false,
    current: 0,
    target: 0,
    velocity: 0,
    omega: SPRING_OMEGA_TAP,
    targetOmega: SPRING_OMEGA_TAP,
  });

  const holdRef = useRef<{
    heldCodes: Map<string, NavDirection>;
    vHold: AxisHoldState | null;
    hHold: AxisHoldState | null;
    shiftHeld: boolean;
  }>({
    heldCodes: new Map(),
    vHold: null,
    hHold: null,
    shiftHeld: false,
  });

  const itemCountRef = useRef(itemCount);
  itemCountRef.current = itemCount;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const initialIndexRef = useRef(initialIndex);
  initialIndexRef.current = initialIndex;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  const invalidateGeom = useCallback(() => {
    geomCacheRef.current = null;
  }, []);

  /** 纯 DOM 增量同步焦点框与容器导航态（O(1)，零 React 重渲染） */
  const syncDomFocus = useCallback(
    (preferredEl?: HTMLElement | null) => {
      const container = containerRef.current;
      const shouldShow =
        !disabledRef.current &&
        activeRef.current &&
        focusedRef.current !== null &&
        focusedRef.current >= 0 &&
        focusedRef.current < itemCountRef.current;

      let nextEl: HTMLElement | null = null;
      if (shouldShow && container) {
        const idx = focusedRef.current!;
        if (preferredEl && preferredEl.isConnected) {
          nextEl = preferredEl;
        } else {
          const cachedEl = geomCacheRef.current?.posByIndex.get(idx)?.card.el;
          if (cachedEl && cachedEl.isConnected) {
            nextEl = cachedEl;
          } else {
            nextEl = container.querySelector<HTMLElement>(
              `[data-kb-nav-index="${idx}"]`,
            );
          }
        }
      }

      const prevEl = highlightedElRef.current;
      if (prevEl && prevEl !== nextEl) {
        prevEl.removeAttribute("data-kb-focused");
      }
      if (nextEl) {
        if (nextEl.getAttribute("data-kb-focused") !== "true") {
          nextEl.setAttribute("data-kb-focused", "true");
        }
        highlightedElRef.current = nextEl;
      } else {
        highlightedElRef.current = null;
      }

      if (container) {
        if (shouldShow) {
          if (container.getAttribute("data-kb-nav-active") !== "true") {
            container.setAttribute("data-kb-nav-active", "true");
          }
        } else if (container.hasAttribute("data-kb-nav-active")) {
          container.removeAttribute("data-kb-nav-active");
        }
      }
    },
    [containerRef],
  );

  const stopMasterLoop = useCallback(() => {
    if (masterRafRef.current !== null) {
      window.cancelAnimationFrame(masterRafRef.current);
      masterRafRef.current = null;
    }
    lastRafTimeRef.current = 0;
  }, []);

  const stopSpring = useCallback(() => {
    springRef.current.active = false;
    springRef.current.velocity = 0;
    springRef.current.omega = SPRING_OMEGA_TAP;
    springRef.current.targetOmega = SPRING_OMEGA_TAP;
    const h = holdRef.current;
    if (!h.vHold && !h.hHold) {
      stopMasterLoop();
    }
  }, [stopMasterLoop]);

  const clearAllHolds = useCallback(() => {
    const h = holdRef.current;
    h.heldCodes.clear();
    h.vHold = null;
    h.hHold = null;
    h.shiftHeld = false;
    if (!springRef.current.active) {
      stopMasterLoop();
    }
  }, [stopMasterLoop]);

  const getGeometry = useCallback(
    (allowReuseDuringHold: boolean): GridGeometry | null => {
      const container = containerRef.current;
      if (!container) return null;
      const count = itemCountRef.current;
      const cached = geomCacheRef.current;
      const now = performance.now();
      if (
        cached &&
        cached.itemCount === count &&
        Math.abs(cached.containerWidth - container.clientWidth) <= 1 &&
        (allowReuseDuringHold || now - cached.builtAt < 350)
      ) {
        return cached;
      }
      const next = buildGridGeometry(container, count, layoutRef.current);
      geomCacheRef.current = next;
      return next;
    },
    [containerRef],
  );

  /** 在当前滚动视口内挑选最符合直觉的初始落焦卡片（避免滚到下面按方向键跳回顶部） */
  const pickViewportAnchor = useCallback(
    (
      preferBottom: boolean,
    ): {
      index: number;
      cx: number | null;
      el: HTMLElement | null;
      bounds: { docTop: number; docBottom: number } | null;
    } => {
      const container = containerRef.current;
      const count = itemCountRef.current;
      if (!container || count <= 0) {
        return {
          index: Math.min(Math.max(0, initialIndexRef.current), Math.max(0, count - 1)),
          cx: null,
          el: null,
          bounds: null,
        };
      }

      const viewTop = container.scrollTop;
      const viewBottom = viewTop + container.clientHeight;

      // 1) 若之前记录的下标此刻就在当前视口中，优先原地续接不乱跳
      const prev = focusedRef.current;
      if (prev !== null && prev >= 0 && prev < count) {
        const prevBounds = readCardDocBounds(container, prev);
        if (
          prevBounds &&
          prevBounds.docBottom > viewTop + 12 &&
          prevBounds.docTop < viewBottom - 12
        ) {
          return {
            index: prev,
            cx: prevBounds.cx,
            el: prevBounds.el,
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
            el: chosen.el,
            bounds: { docTop: chosen.docTop, docBottom: chosen.docBottom },
          };
        }
      }

      const fallbackIdx = Math.min(Math.max(0, initialIndexRef.current), count - 1);
      return { index: fallbackIdx, cx: null, el: null, bounds: null };
    },
    [containerRef, getGeometry],
  );

  // 前向声明 masterLoop 启动器引用，让 ensureIndexVisible 与按键监听共用同一 VSync rAF
  const ensureMasterLoopRef = useRef<() => void>(() => {});

  /** 更新弹簧滚动目标（绝不硬拉瞬移，完全交由单 rAF 临界阻尼弹簧丝滑推进） */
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

      const s = springRef.current;
      const effectiveViewTop = s.active ? s.target : container.scrollTop;
      const maxScroll = Math.max(0, container.scrollHeight - viewHeight);
      const margin = Math.min(84, Math.floor(viewHeight * 0.15));

      let target = effectiveViewTop;
      if (bounds.docTop < effectiveViewTop + margin) {
        target = Math.max(0, bounds.docTop - margin);
      } else if (bounds.docBottom > effectiveViewTop + viewHeight - margin) {
        target = Math.min(maxScroll, bounds.docBottom - viewHeight + margin);
      }

      if (Math.abs(target - effectiveViewTop) < 1 && !s.active) return;

      if (!s.active) {
        s.active = true;
        s.current = container.scrollTop;
        s.velocity = 0;
        s.omega = SPRING_OMEGA_TAP;
      }

      s.target = target;
      s.targetOmega = isRepeat ? SPRING_OMEGA_HOLD : SPRING_OMEGA_TAP;
      ensureMasterLoopRef.current();
    },
    [containerRef],
  );

  const stepDirection = useCallback(
    (dir: NavDirection, fast: boolean, isRepeat: boolean) => {
      const count = itemCountRef.current;
      if (count <= 0) return;

      const current = focusedRef.current;

      // 静默态首次按键唤醒：优先认领当前视口内可见卡片，绝不把滚条拉回最顶部
      if (!activeRef.current || current === null) {
        const picked = pickViewportAnchor(dir === "up");
        preferredCxRef.current = picked.cx;
        focusedRef.current = picked.index;
        activeRef.current = true;
        syncDomFocus(picked.el);
        ensureIndexVisible(picked.index, isRepeat, picked.bounds);
        return;
      }

      const geom = getGeometry(isRepeat);
      if (!geom || geom.rows.length === 0) {
        return;
      }

      if (layoutRef.current === "list") {
        // 单列列表：左右方向行内撞墙即停（安全容错，不跨栏也不跳行）
        if (dir === "left" || dir === "right") {
          return;
        }
        const step = fast ? (isRepeat ? 3 : 5) : 1;
        const next =
          dir === "up"
            ? Math.max(0, current - step)
            : Math.min(count - 1, current + step);
        if (next === current) return;
        const nextCard = geom.posByIndex.get(next)?.card;
        focusedRef.current = next;
        activeRef.current = true;
        syncDomFocus(nextCard?.el ?? null);
        ensureIndexVisible(
          next,
          isRepeat,
          nextCard ? { docTop: nextCard.docTop, docBottom: nextCard.docBottom } : null,
        );
        return;
      }

      const pos = geom.posByIndex.get(current);
      if (!pos) {
        const picked = pickViewportAnchor(dir === "up");
        preferredCxRef.current = picked.cx;
        focusedRef.current = picked.index;
        activeRef.current = true;
        syncDomFocus(picked.el);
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
      syncDomFocus(targetCard.el);
      ensureIndexVisible(targetCard.index, isRepeat, {
        docTop: targetCard.docTop,
        docBottom: targetCard.docBottom,
      });
    },
    [pickViewportAnchor, getGeometry, syncDomFocus, ensureIndexVisible],
  );

  // 统一单 VSync rAF 主循环：按键连发节拍 + 临界阻尼弹簧滚动同帧同步推进
  const ensureMasterLoop = useCallback(() => {
    if (masterRafRef.current !== null) return;

    const tick = (frameNow: number) => {
      masterRafRef.current = null;
      const el = containerRef.current;
      const h = holdRef.current;
      const s = springRef.current;

      // 始终使用 rAF 自身的 VSync 时钟域计算 dt，首帧按 1/60s 起步避免顿一拍
      const prevTime = lastRafTimeRef.current;
      const dt =
        prevTime > 0
          ? Math.min(0.034, Math.max(0.001, (frameNow - prevTime) / 1000))
          : 1 / 60;
      lastRafTimeRef.current = frameNow;

      // 1) 推进横纵独立按住节拍（按住 S 顺手点 A/D 互不干扰）
      if (!disabledRef.current && itemCountRef.current > 0) {
        if (h.vHold && frameNow >= h.vHold.nextStepAt) {
          const holdAfter = Math.max(
            0,
            frameNow - h.vHold.startedAt - REPEAT_DELAY_MS,
          );
          stepDirection(h.vHold.dir, h.shiftHeld, true);
          h.vHold.nextStepAt =
            frameNow + computeRepeatIntervalMs(holdAfter, h.shiftHeld);
        }
        if (h.hHold && frameNow >= h.hHold.nextStepAt) {
          const holdAfter = Math.max(
            0,
            frameNow - h.hHold.startedAt - REPEAT_DELAY_MS,
          );
          stepDirection(h.hHold.dir, h.shiftHeld, true);
          h.hHold.nextStepAt =
            frameNow + computeRepeatIntervalMs(holdAfter, h.shiftHeld);
        }
      }

      // 2) 推进 C1 连续临界阻尼弹簧（刚度平滑过渡，绝无瞬移锯齿）
      if (s.active && el) {
        const desiredOmega = h.vHold ? SPRING_OMEGA_HOLD : s.targetOmega;
        s.omega += (desiredOmega - s.omega) * Math.min(1, 10 * dt);

        const x = s.current - s.target;
        const exp = Math.exp(-s.omega * dt);
        const temp = s.velocity + s.omega * x;
        const nextX = (x + temp * dt) * exp;
        const nextV = (s.velocity - temp * s.omega * dt) * exp;

        s.current = s.target + nextX;
        s.velocity = nextV;

        if (!h.vHold && Math.abs(nextX) < 0.45 && Math.abs(nextV) < 6) {
          el.scrollTop = s.target;
          s.current = s.target;
          s.velocity = 0;
          s.active = false;
        } else {
          el.scrollTop = s.current;
        }
      } else if (s.active && !el) {
        s.active = false;
        s.velocity = 0;
      }

      if (s.active || h.vHold || h.hHold) {
        masterRafRef.current = window.requestAnimationFrame(tick);
      } else {
        lastRafTimeRef.current = 0;
      }
    };

    lastRafTimeRef.current = 0;
    masterRafRef.current = window.requestAnimationFrame(tick);
  }, [containerRef, stepDirection]);

  ensureMasterLoopRef.current = ensureMasterLoop;

  const setFocusedIndex = useCallback(
    (next: number | null) => {
      const count = itemCountRef.current;
      if (next === null || count <= 0) {
        focusedRef.current = null;
      } else {
        focusedRef.current = Math.min(Math.max(0, next), count - 1);
      }
      syncDomFocus();
    },
    [syncDomFocus],
  );

  const setKeyboardActive = useCallback(
    (active: boolean) => {
      activeRef.current = active && itemCountRef.current > 0;
      if (!activeRef.current) {
        clearAllHolds();
      }
      syncDomFocus();
    },
    [clearAllHolds, syncDomFocus],
  );

  const getActiveFocusIndex = useCallback((): number | null => {
    if (!activeRef.current || focusedRef.current === null) return null;
    if (focusedRef.current < 0 || focusedRef.current >= itemCountRef.current) {
      return null;
    }
    return focusedRef.current;
  }, []);

  const isKeyboardActive = useCallback((): boolean => {
    return activeRef.current && focusedRef.current !== null;
  }, []);

  /** 外部（如搜索框按 ↓ / Enter）主动将焦点交给当前视口首张可见卡片 */
  const activateFirstVisible = useCallback(() => {
    const count = itemCountRef.current;
    if (count <= 0) return;
    invalidateGeom();
    const container = containerRef.current;
    if (!container) {
      focusedRef.current = 0;
      activeRef.current = true;
      syncDomFocus();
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
    syncDomFocus(chosen?.el ?? null);
    if (chosen) {
      ensureIndexVisible(idx, false, {
        docTop: chosen.docTop,
        docBottom: chosen.docBottom,
      });
    }
  }, [containerRef, invalidateGeom, getGeometry, syncDomFocus, ensureIndexVisible]);

  // 永久关闭容器的浏览器滚动锚定，防止懒加载封面解码微调 scrollTop 与弹簧打架
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const prevAnchor = container.style.overflowAnchor;
    container.style.overflowAnchor = "none";
    const stop = () => stopSpring();
    container.addEventListener("wheel", stop, { passive: true });
    container.addEventListener("pointerdown", stop, { passive: true });
    return () => {
      container.style.overflowAnchor = prevAnchor;
      container.removeEventListener("wheel", stop);
      container.removeEventListener("pointerdown", stop);
      stopSpring();
    };
  }, [containerRef, stopSpring]);

  // 筛选/目录切换时重置焦点与几何缓存
  useLayoutEffect(() => {
    clearAllHolds();
    stopSpring();
    invalidateGeom();
    preferredCxRef.current = null;
    if (initiallyActive && itemCount > 0) {
      focusedRef.current = Math.min(Math.max(0, initialIndex), itemCount - 1);
      activeRef.current = true;
    } else {
      focusedRef.current = null;
      activeRef.current = false;
    }
    syncDomFocus();
  }, [
    resetKey,
    initiallyActive,
    initialIndex,
    itemCount > 0,
    clearAllHolds,
    stopSpring,
    invalidateGeom,
    syncDomFocus,
  ]);

  // 列表长度变化或列表重绘后兜底保持 DOM 焦点属性一致
  useLayoutEffect(() => {
    invalidateGeom();
    if (itemCount <= 0) {
      focusedRef.current = null;
      activeRef.current = false;
    } else if (focusedRef.current !== null && focusedRef.current >= itemCount) {
      focusedRef.current = itemCount - 1;
    }
    syncDomFocus();
  }, [itemCount, layout, disabled, invalidateGeom, syncDomFocus]);

  // 卸载清理
  useEffect(() => {
    return () => {
      clearAllHolds();
      stopSpring();
      stopMasterLoop();
      if (highlightedElRef.current) {
        highlightedElRef.current.removeAttribute("data-kb-focused");
        highlightedElRef.current = null;
      }
      containerRef.current?.removeAttribute("data-kb-nav-active");
    };
  }, [clearAllHolds, stopSpring, stopMasterLoop, containerRef]);

  // 仅当真正移动鼠标（> 10px）时退出键盘焦点态，避免滚动导致光标相对移动误取消
  useEffect(() => {
    if (disabled) return;
    const onMouseMove = (e: MouseEvent) => {
      if (!activeRef.current) {
        lastMousePosRef.current = null;
        return;
      }
      const prev = lastMousePosRef.current;
      if (!prev) {
        lastMousePosRef.current = { x: e.clientX, y: e.clientY };
        return;
      }
      if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) > 10) {
        lastMousePosRef.current = null;
        activeRef.current = false;
        clearAllHolds();
        syncDomFocus();
      }
    };
    window.addEventListener("mousemove", onMouseMove, { passive: true });
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      lastMousePosRef.current = null;
    };
  }, [disabled, clearAllHolds, syncDomFocus]);

  useEffect(() => {
    if (disabled || itemCount <= 0) {
      clearAllHolds();
      stopSpring();
      syncDomFocus();
      return;
    }

    const recomputeAxisFromHeld = (axis: "vertical" | "horizontal") => {
      const h = holdRef.current;
      let lastDir: NavDirection | null = null;
      h.heldCodes.forEach((d) => {
        const isV = d === "up" || d === "down";
        if ((axis === "vertical") === isV) {
          lastDir = d;
        }
      });
      if (axis === "vertical") {
        if (!lastDir) {
          h.vHold = null;
        } else if (!h.vHold || h.vHold.dir !== lastDir) {
          const now = performance.now();
          h.vHold = {
            dir: lastDir,
            startedAt: now,
            nextStepAt: now + REPEAT_DELAY_MS,
          };
        }
      } else {
        if (!lastDir) {
          h.hHold = null;
        } else if (!h.hHold || h.hHold.dir !== lastDir) {
          const now = performance.now();
          h.hHold = {
            dir: lastDir,
            startedAt: now,
            nextStepAt: now + REPEAT_DELAY_MS,
          };
        }
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableElement(e.target)) return;

      const h = holdRef.current;
      if (e.key === "Shift") {
        h.shiftHeld = true;
      }

      const dir = resolveNavDirection(e);
      if (dir) {
        e.preventDefault();
        h.shiftHeld = e.shiftKey;

        // 屏蔽系统 30Hz OS repeat（由统一 VSync rAF 节拍精准接管）
        if (e.repeat && h.heldCodes.has(e.code)) {
          return;
        }

        const isVertical = dir === "up" || dir === "down";
        h.heldCodes.delete(e.code);
        h.heldCodes.set(e.code, dir);

        const now = performance.now();
        if (isVertical) {
          h.vHold = { dir, startedAt: now, nextStepAt: now + REPEAT_DELAY_MS };
        } else {
          h.hHold = { dir, startedAt: now, nextStepAt: now + REPEAT_DELAY_MS };
        }

        const otherAxisRepeating = isVertical
          ? Boolean(h.hHold && now - h.hHold.startedAt >= REPEAT_DELAY_MS)
          : Boolean(h.vHold && now - h.vHold.startedAt >= REPEAT_DELAY_MS);
        stepDirection(dir, e.shiftKey, otherAxisRepeating);
        ensureMasterLoop();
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
      const h = holdRef.current;
      if (e.key === "Shift") {
        h.shiftHeld = false;
      }
      const releasedDir = h.heldCodes.get(e.code);
      if (!releasedDir) return;
      h.heldCodes.delete(e.code);
      if (releasedDir === "up" || releasedDir === "down") {
        recomputeAxisFromHeld("vertical");
      } else {
        recomputeAxisFromHeld("horizontal");
      }
      if (!h.vHold && !h.hHold && !springRef.current.active) {
        stopMasterLoop();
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
    shortcuts.confirm,
    ignoreSpaceConfirm,
    clearAllHolds,
    stopSpring,
    stopMasterLoop,
    syncDomFocus,
    stepDirection,
    ensureMasterLoop,
  ]);

  return {
    getActiveFocusIndex,
    isKeyboardActive,
    setFocusedIndex,
    setKeyboardActive,
    activateFirstVisible,
  };
}
