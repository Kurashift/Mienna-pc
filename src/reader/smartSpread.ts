export interface PageDimension {
  index: number;
  entry_name: string;
  width: number;
  height: number;
  is_landscape: boolean;
}

export type ReadingMode = "smart_spread" | "single" | "webtoon";
export type ReadingDirection = "rtl" | "ltr";

export interface SpreadSlot {
  /** 屏索引（从 0 开始） */
  spreadIndex: number;
  /** 本屏包含的逻辑页码（按阅读顺序：单页 `[p]`，双页 `[p1, p2]`） */
  pages: number[];
  /** 是否为横图独占屏 */
  isLandscapeSingle: boolean;
}

export const DEFAULT_LANDSCAPE_RATIO = 1.05;

export function isLandscapePage(
  page: PageDimension,
  threshold = DEFAULT_LANDSCAPE_RATIO,
): boolean {
  if (page.width > 0 && page.height > 0) {
    return page.width > page.height * threshold;
  }
  return page.is_landscape;
}

/**
 * 智能横竖图跨页分组算法（严格遵循 docs/architecture.md 5.1 节）：
 * - 横图（width > height * 1.05）强制独占整屏，绝不与相邻竖图硬拼；
 * - 连续两张竖图配对为同一屏并排显示；
 * - spreadOffset = 1 时第 1 页（封面）单独显示，按 `O` 键可在 1/0 间切换修正错位。
 */
export function buildSpreads(
  pages: PageDimension[],
  spreadOffset: number,
  threshold = DEFAULT_LANDSCAPE_RATIO,
): SpreadSlot[] {
  const spreads: SpreadSlot[] = [];
  let i = 0;

  while (i < pages.length) {
    const current = pages[i];
    const currentLandscape = isLandscapePage(current, threshold);

    if (spreadOffset === 1 && i === 0) {
      spreads.push({
        spreadIndex: spreads.length,
        pages: [current.index],
        isLandscapeSingle: currentLandscape,
      });
      i += 1;
      continue;
    }

    if (currentLandscape) {
      spreads.push({
        spreadIndex: spreads.length,
        pages: [current.index],
        isLandscapeSingle: true,
      });
      i += 1;
      continue;
    }

    const next = pages[i + 1];
    if (next && !isLandscapePage(next, threshold)) {
      spreads.push({
        spreadIndex: spreads.length,
        pages: [current.index, next.index],
        isLandscapeSingle: false,
      });
      i += 2;
    } else {
      spreads.push({
        spreadIndex: spreads.length,
        pages: [current.index],
        isLandscapeSingle: false,
      });
      i += 1;
    }
  }

  return spreads;
}

/** 按 RTL / LTR 决定屏幕上从左到右渲染的页码顺序。 */
export function visualOrderForSpread(
  slot: SpreadSlot,
  direction: ReadingDirection,
): number[] {
  if (slot.pages.length === 2 && direction === "rtl") {
    return [slot.pages[1], slot.pages[0]];
  }
  return slot.pages;
}

/** 给定逻辑页码，定位包含该页的屏索引（用于切换模式或按 O 修正错位时锚定位置）。 */
export function findSpreadIndexForPage(
  spreads: SpreadSlot[],
  pageIndex: number,
): number {
  if (spreads.length === 0) return 0;
  const clamped = Math.max(0, pageIndex);
  const found = spreads.findIndex((s) => s.pages.includes(clamped));
  return found >= 0 ? found : spreads.length - 1;
}

/** 返回本屏对应的最新已读页码（双页屏返回第二页索引，确保末屏完整触发已读）。 */
export function progressPageForSpread(slot: SpreadSlot): number {
  return slot.pages[slot.pages.length - 1] ?? 0;
}

/** 格式化屏页码显示（如 `1` 或 `2-3`）。 */
export function formatSpreadLabel(slot: SpreadSlot): string {
  if (slot.pages.length === 2) {
    return `${slot.pages[0] + 1}-${slot.pages[1] + 1}`;
  }
  return `${(slot.pages[0] ?? 0) + 1}`;
}
