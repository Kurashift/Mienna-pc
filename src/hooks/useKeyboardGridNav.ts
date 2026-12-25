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

interface HorizontalHoldState {
  dir: "left" | "right";
  startedAt: number;
  nextStepAt: number;
}

interface VerticalHoldState {
  dir: "up" | "down";
  startedAt: number;
  glideEngaged: boolean;
  edgeStepAt: number;
}

/** 竖向短按转连续滑行阈值（ms）：短按保持精准单步，按住即无缝接入连续像素滑行 */
const VERTICAL_GLIDE_DELAY_MS = 190;
/** 横向长按连发延迟与步频（ms） */
const HORIZONTAL_REPEAT_DELAY_MS = 230;
const HORIZONTAL_REPEAT_INTERVAL_MS = 115;
/** 到达滚动顶/底端后，焦点继续走到首/末行余下条目的清晰步频 */
const EDGE_ROW_STEP_MS = 135;
/** 单按临界阻尼弹簧自然频率（rad/s）：柔和起止，约 250ms 丝滑到位 */
const SPRING_OMEGA_TAP = 15.5;

/** 连续像素滑行的可读速度曲线（px/s）：零脉冲、封面轨迹全程清晰可读 */
function computeContinuousGlideSpeed(
  glideElapsedSec: number,
  layout: "grid" | "list",
  fast: boolean,
): number {
  const base = layout === "list" ? 520 : 820;
  const cruise = layout === "list" ? 1320 : 2020;
  // 0 → 1.7s 平滑 S 曲线加速，绝不突兀飙飞
  const t = Math.min(1, Math.max(0, glideElapsedSec / 1.7));
  const eased = t * t * (3 - 2 * t);
  const speed = base + (cruise - base) * eased;
  return fast ? speed * 1.8 : speed;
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

/** 二分查找与指定文档纵坐标最匹配的行下标（O(log N) 零扫描） */
function findRowAtDocY(rows: CardGeom[][], docY: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rowMid = rows[mid][0];
    if (rowMid.docBottom < docY) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  // 与前一行中心比较，确保边界平滑过渡不跳动
  if (lo > 0) {
    const cur = rows[lo][0];
    const prev = rows[lo - 1][0];
    const curCy = (cur.docTop + cur.docBottom) * 0.5;
    const prevCy = (prev.docTop + prev.docBottom) * 0.5;
    if (Math.abs(docY - prevCy) < Math.abs(docY - curCy)) {
      return lo - 1;
    }
  }
  return lo;
}

function pickCardInRowByCx(row: CardGeom[], targetCx: number | null): CardGeom {
  if (targetCx === null || row.length <= 1) return row[0];
  let best = row[0];
  let bestDx = Math.abs(best.cx - targetCx);
  for (let i = 1; i < row.length; i++) {
    const dx = Math.abs(row[i].cx - targetCx);
    if (dx < bestDx) {
      best = row[i];
      bestDx = dx;
    }
  }
  return best;
}

/**
 * 零重渲染、双模无缝接力（短按弹簧 + 长按连续像素滑行）键盘导航 Hook：
 * - 焦点高亮纯 DOM 属性增量切换（`data-kb-focused="true"`），导航全程 0 次 React 重渲染；
 * - 短按 W/S/A/D：精准逐格微调 + 柔和临界阻尼弹簧；
 * - 长按 W/S（>190ms）：无缝继承当前速度切入**逐帧连续像素滑行**（彻底消除离散行阶跃脉冲与残影），
 *   封面以清晰可读的轨迹丝滑流过，焦点框沉稳跟在视口阅读带沿当前列追踪；松手 ~110ms 轻柔刹停；
 * - 长按 S 途中顺手按 A/D 仅轻切一列，完全不打断竖向连续滑行；
 * - 滚轮滑到页面下方后再按方向键，优先就近认领当前视口内可见卡片，绝不拉回顶部；
 * - 网格与列表模式均行内撞墙即停（A/D 永不跨栏或跳行）。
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

  /** 短按单步使用的临界阻尼弹簧状态 */
  const springRef = useRef<{
    active: boolean;
    current: number;
    target: number;
    velocity: number;
  }>({
    active: false,
    current: 0,
    target: 0,
    velocity: 0,
  });

  /** 长按竖向使用的连续像素滑行 + 松手轻柔刹车状态 */
  const glideRef = useRef<{
    active: boolean;
    braking: boolean;
    dir: "up" | "down";
    startedAt: number;
    scrollPos: number;
    velocity: number;
    anchorViewportY: number;
  }>({
    active: false,
    braking: false,
    dir: "down",
    startedAt: 0,
    scrollPos: 0,
    velocity: 0,
    anchorViewportY: 0,
  });

  const holdRef = useRef<{
    heldCodes: Map<string, NavDirection>;
    vHold: VerticalHoldState | null;
    hHold: HorizontalHoldState | null;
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

  const stopMotion = useCallback(() => {
    springRef.current.active = false;
    springRef.current.velocity = 0;
    glideRef.current.active = false;
    glideRef.current.braking = false;
    glideRef.current.velocity = 0;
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
    if (glideRef.current.active && !glideRef.current.braking) {
      glideRef.current.braking = true;
    }
    if (!springRef.current.active && !glideRef.current.active) {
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

  const ensureMasterLoopRef = useRef<() => void>(() => {});

  /** 短按单步的柔和临界阻尼弹簧滚动 */
  const ensureIndexVisibleTap = useCallback(
    (
      index: number,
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

      // 若此刻刚从长按刹车切回单点，平滑接管刹车余速避免顿挫
      const g = glideRef.current;
      let carryVelocity = 0;
      let carryCurrent = container.scrollTop;
      if (g.active && g.braking) {
        carryVelocity = g.velocity;
        carryCurrent = g.scrollPos;
        g.active = false;
        g.braking = false;
        g.velocity = 0;
      }

      const s = springRef.current;
      const effectiveViewTop = s.active ? s.target : carryCurrent;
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
        s.current = carryCurrent;
        s.velocity = carryVelocity;
      }

      s.target = target;
      ensureMasterLoopRef.current();
    },
    [containerRef],
  );

  const stepDirection = useCallback(
    (
      dir: NavDirection,
      fast: boolean,
      opts?: { reuseGeom?: boolean; skipScroll?: boolean },
    ) => {
      const count = itemCountRef.current;
      if (count <= 0) return;

      const current = focusedRef.current;
      const reuseGeom = opts?.reuseGeom ?? false;
      const skipScroll = opts?.skipScroll ?? false;

      if (!activeRef.current || current === null) {
        const picked = pickViewportAnchor(dir === "up");
        preferredCxRef.current = picked.cx;
        focusedRef.current = picked.index;
        activeRef.current = true;
        syncDomFocus(picked.el);
        if (!skipScroll) {
          ensureIndexVisibleTap(picked.index, picked.bounds);
        }
        return;
      }

      const geom = getGeometry(reuseGeom);
      if (!geom || geom.rows.length === 0) return;

      if (layoutRef.current === "list") {
        if (dir === "left" || dir === "right") return;
        const step = fast ? 5 : 1;
        const next =
          dir === "up"
            ? Math.max(0, current - step)
            : Math.min(count - 1, current + step);
        if (next === current) return;
        const nextCard = geom.posByIndex.get(next)?.card;
        focusedRef.current = next;
        activeRef.current = true;
        syncDomFocus(nextCard?.el ?? null);
        if (!skipScroll) {
          ensureIndexVisibleTap(
            next,
            nextCard ? { docTop: nextCard.docTop, docBottom: nextCard.docBottom } : null,
          );
        }
        return;
      }

      const pos = geom.posByIndex.get(current);
      if (!pos) {
        const picked = pickViewportAnchor(dir === "up");
        preferredCxRef.current = picked.cx;
        focusedRef.current = picked.index;
        activeRef.current = true;
        syncDomFocus(picked.el);
        if (!skipScroll) {
          ensureIndexVisibleTap(picked.index, picked.bounds);
        }
        return;
      }

      let targetCard: CardGeom = pos.card;

      if (dir === "left" || dir === "right") {
        // 行内撞墙即停：不跨栏、不跳行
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
        const rowStep = fast ? 3 : 1;
        const nextRow =
          dir === "up"
            ? Math.max(0, pos.row - rowStep)
            : Math.min(geom.rows.length - 1, pos.row + rowStep);
        if (nextRow === pos.row) return;
        targetCard = pickCardInRowByCx(
          geom.rows[nextRow],
          preferredCxRef.current ?? pos.card.cx,
        );
      }

      if (targetCard.index === current) return;
      focusedRef.current = targetCard.index;
      activeRef.current = true;
      syncDomFocus(targetCard.el);
      if (!skipScroll) {
        ensureIndexVisibleTap(targetCard.index, {
          docTop: targetCard.docTop,
          docBottom: targetCard.docBottom,
        });
      }
    },
    [pickViewportAnchor, getGeometry, syncDomFocus, ensureIndexVisibleTap],
  );

  /** 根据当前连续滑行位置，将焦点沉稳对齐到阅读带内的当前列卡片（0 React 重渲染，保证单向不回跳） */
  const syncFocusToGlideAnchor = useCallback(
    (scrollPos: number, anchorViewportY: number, dirSign: 1 | -1) => {
      const geom = getGeometry(true);
      if (!geom || geom.rows.length === 0) return;
      const targetDocY = scrollPos + anchorViewportY;
      let rowIdx = findRowAtDocY(geom.rows, targetDocY);
      // 滑行期间保证焦点行单调顺行，杜绝锚点回中时偶发回跳一行
      const curPos =
        focusedRef.current !== null
          ? geom.posByIndex.get(focusedRef.current)
          : undefined;
      if (curPos) {
        if (dirSign > 0 && rowIdx < curPos.row) rowIdx = curPos.row;
        if (dirSign < 0 && rowIdx > curPos.row) rowIdx = curPos.row;
      }
      const card = pickCardInRowByCx(geom.rows[rowIdx], preferredCxRef.current);
      if (card.index !== focusedRef.current || !activeRef.current) {
        focusedRef.current = card.index;
        activeRef.current = true;
        syncDomFocus(card.el);
      }
    },
    [getGeometry, syncDomFocus],
  );

  // 统一单 VSync rAF 主循环：短按弹簧 / 长按连续像素滑行 / 松手轻柔刹车 / 横向按住全部同帧推进
  const ensureMasterLoop = useCallback(() => {
    if (masterRafRef.current !== null) return;

    const tick = (frameNow: number) => {
      masterRafRef.current = null;
      const el = containerRef.current;
      const h = holdRef.current;
      const s = springRef.current;
      const g = glideRef.current;

      const prevTime = lastRafTimeRef.current;
      const dt =
        prevTime > 0
          ? Math.min(0.034, Math.max(0.001, (frameNow - prevTime) / 1000))
          : 1 / 60;
      lastRafTimeRef.current = frameNow;

      // 1) 横向长按（独立轴：竖向滑行期间按住 A/D 只切列，完全不打断竖向连续滑行）
      if (!disabledRef.current && itemCountRef.current > 0 && h.hHold) {
        if (frameNow >= h.hHold.nextStepAt) {
          stepDirection(h.hHold.dir, h.shiftHeld, {
            reuseGeom: true,
            skipScroll: g.active,
          });
          h.hHold.nextStepAt = frameNow + HORIZONTAL_REPEAT_INTERVAL_MS;
        }
      }

      // 2) 竖向长按：超过 190ms 无缝接管进入逐帧连续像素滑行（零脉冲）
      if (!disabledRef.current && itemCountRef.current > 0 && h.vHold && el) {
        const vh = el.clientHeight;
        const maxScroll = Math.max(0, el.scrollHeight - vh);

        if (
          !h.vHold.glideEngaged &&
          frameNow - h.vHold.startedAt >= VERTICAL_GLIDE_DELAY_MS
        ) {
          h.vHold.glideEngaged = true;
          h.vHold.edgeStepAt = frameNow;

          // 无缝继承单步弹簧此刻的位置与速度，190ms 交接零顿挫
          const carryPos = s.active
            ? s.current
            : g.active
              ? g.scrollPos
              : el.scrollTop;
          const carryVel = s.active
            ? s.velocity
            : g.active
              ? g.velocity
              : 0;
          s.active = false;
          s.velocity = 0;

          const geom = getGeometry(false);
          const curCard =
            focusedRef.current !== null
              ? geom?.posByIndex.get(focusedRef.current)?.card
              : undefined;
          let initAnchorY = h.vHold.dir === "down" ? vh * 0.56 : vh * 0.44;
          if (curCard) {
            const cardCenterY =
              (curCard.docTop + curCard.docBottom) * 0.5 - carryPos;
            initAnchorY = Math.min(vh * 0.82, Math.max(vh * 0.18, cardCenterY));
            if (preferredCxRef.current === null) {
              preferredCxRef.current = curCard.cx;
            }
          }

          g.active = true;
          g.braking = false;
          g.dir = h.vHold.dir;
          g.startedAt = frameNow;
          g.scrollPos = carryPos;
          g.velocity = carryVel;
          g.anchorViewportY = initAnchorY;
        }

        if (h.vHold.glideEngaged && g.active) {
          g.dir = h.vHold.dir;
          g.braking = false;

          const dirSign = g.dir === "down" ? 1 : -1;
          const atScrollLimit =
            (dirSign > 0 && g.scrollPos >= maxScroll - 0.5) ||
            (dirSign < 0 && g.scrollPos <= 0.5);

          if (atScrollLimit) {
            // 滚条已到顶/底：平滑归零速度并把焦点稳步走到首/末行剩余卡片
            g.velocity = 0;
            g.scrollPos = dirSign > 0 ? maxScroll : 0;
            el.scrollTop = g.scrollPos;
            if (frameNow >= h.vHold.edgeStepAt) {
              stepDirection(g.dir, false, { reuseGeom: true, skipScroll: true });
              h.vHold.edgeStepAt = frameNow + EDGE_ROW_STEP_MS;
            }
          } else {
            const elapsedSec = Math.max(0, (frameNow - g.startedAt) / 1000);
            const targetSpeed = computeContinuousGlideSpeed(
              elapsedSec,
              layoutRef.current,
              h.shiftHeld,
            );
            const desiredVel = dirSign * targetSpeed;
            g.velocity += (desiredVel - g.velocity) * Math.min(1, 9.5 * dt);

            const nextPos = Math.max(
              0,
              Math.min(maxScroll, g.scrollPos + g.velocity * dt),
            );
            g.scrollPos = nextPos;
            el.scrollTop = nextPos;

            // 焦点锚点缓缓滑向舒适阅读带（下滑 56% / 上滑 44%），视线轨迹始终居中清晰
            const desiredAnchorY = g.dir === "down" ? vh * 0.56 : vh * 0.44;
            g.anchorViewportY +=
              (desiredAnchorY - g.anchorViewportY) * Math.min(1, 2.2 * dt);

            syncFocusToGlideAnchor(nextPos, g.anchorViewportY, dirSign);
            h.vHold.edgeStepAt = frameNow + EDGE_ROW_STEP_MS;
          }
        }
      }

      // 3) 松手后的轻柔收尾刹车（约 110ms 顺滑停在眼前卡片，零蓄力）
      if (g.active && g.braking && el) {
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
        g.velocity *= Math.exp(-18 * dt);
        const nextPos = Math.max(
          0,
          Math.min(maxScroll, g.scrollPos + g.velocity * dt),
        );
        g.scrollPos = nextPos;
        el.scrollTop = nextPos;
        syncFocusToGlideAnchor(
          nextPos,
          g.anchorViewportY,
          g.velocity >= 0 ? 1 : -1,
        );

        if (
          Math.abs(g.velocity) < 28 ||
          (g.velocity > 0 && nextPos >= maxScroll - 0.5) ||
          (g.velocity < 0 && nextPos <= 0.5)
        ) {
          g.velocity = 0;
          g.active = false;
          g.braking = false;
        }
      } else if (g.active && !el) {
        g.active = false;
        g.braking = false;
        g.velocity = 0;
      }

      // 4) 短按单步临界阻尼弹簧推进（未处于连续滑行时运行）
      if (!g.active && s.active && el) {
        const x = s.current - s.target;
        const exp = Math.exp(-SPRING_OMEGA_TAP * dt);
        const temp = s.velocity + SPRING_OMEGA_TAP * x;
        const nextX = (x + temp * dt) * exp;
        const nextV = (s.velocity - temp * SPRING_OMEGA_TAP * dt) * exp;

        s.current = s.target + nextX;
        s.velocity = nextV;

        if (Math.abs(nextX) < 0.45 && Math.abs(nextV) < 6) {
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

      if (s.active || g.active || h.vHold || h.hHold) {
        masterRafRef.current = window.requestAnimationFrame(tick);
      } else {
        lastRafTimeRef.current = 0;
      }
    };

    lastRafTimeRef.current = 0;
    masterRafRef.current = window.requestAnimationFrame(tick);
  }, [containerRef, getGeometry, stepDirection, syncFocusToGlideAnchor]);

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
      ensureIndexVisibleTap(idx, {
        docTop: chosen.docTop,
        docBottom: chosen.docBottom,
      });
    }
  }, [containerRef, invalidateGeom, getGeometry, syncDomFocus, ensureIndexVisibleTap]);

  // 永久关闭容器的浏览器滚动锚定，防止懒加载封面解码微调 scrollTop 与滑行打架
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const prevAnchor = container.style.overflowAnchor;
    container.style.overflowAnchor = "none";
    const stop = () => stopMotion();
    container.addEventListener("wheel", stop, { passive: true });
    container.addEventListener("pointerdown", stop, { passive: true });
    return () => {
      container.style.overflowAnchor = prevAnchor;
      container.removeEventListener("wheel", stop);
      container.removeEventListener("pointerdown", stop);
      stopMotion();
    };
  }, [containerRef, stopMotion]);

  // 筛选/目录切换时重置焦点与几何缓存
  useLayoutEffect(() => {
    clearAllHolds();
    stopMotion();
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
    stopMotion,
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
      stopMotion();
      stopMasterLoop();
      if (highlightedElRef.current) {
        highlightedElRef.current.removeAttribute("data-kb-focused");
        highlightedElRef.current = null;
      }
      containerRef.current?.removeAttribute("data-kb-nav-active");
    };
  }, [clearAllHolds, stopMotion, stopMasterLoop, containerRef]);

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
      stopMotion();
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
          if (glideRef.current.active) {
            glideRef.current.braking = true;
          }
        } else if (!h.vHold || h.vHold.dir !== lastDir) {
          const now = performance.now();
          h.vHold = {
            dir: lastDir as "up" | "down",
            startedAt: now,
            glideEngaged: glideRef.current.active,
            edgeStepAt: now,
          };
          if (glideRef.current.active) {
            glideRef.current.braking = false;
            glideRef.current.dir = lastDir as "up" | "down";
            glideRef.current.startedAt = now;
          }
        }
      } else {
        if (!lastDir) {
          h.hHold = null;
        } else if (!h.hHold || h.hHold.dir !== lastDir) {
          const now = performance.now();
          h.hHold = {
            dir: lastDir as "left" | "right",
            startedAt: now,
            nextStepAt: now + HORIZONTAL_REPEAT_DELAY_MS,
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

        // 屏蔽系统 30Hz OS repeat（由连续速度主循环精准接管）
        if (e.repeat && h.heldCodes.has(e.code)) {
          return;
        }

        const isVertical = dir === "up" || dir === "down";
        h.heldCodes.delete(e.code);
        h.heldCodes.set(e.code, dir);

        const now = performance.now();
        if (isVertical) {
          h.vHold = {
            dir,
            startedAt: now,
            glideEngaged: false,
            edgeStepAt: now,
          };
          // 首次按下立即单步响应（短按精准选卡，按住超 190ms 自动无缝接力连续滑行）
          stepDirection(dir, e.shiftKey, {
            reuseGeom: false,
            skipScroll: false,
          });
        } else {
          h.hHold = {
            dir,
            startedAt: now,
            nextStepAt: now + HORIZONTAL_REPEAT_DELAY_MS,
          };
          // 若竖向正在连续滑行，横向只切列，完全不打断竖向连续滑行
          stepDirection(dir, e.shiftKey, {
            reuseGeom: glideRef.current.active,
            skipScroll: glideRef.current.active,
          });
        }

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
      if (
        !h.vHold &&
        !h.hHold &&
        !springRef.current.active &&
        !glideRef.current.active
      ) {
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
    stopMotion,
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
