/**
 * 严格移植自 Mihon Vienna：
 * - ChapterReadingSession.kt（完成判定、末尾收尾区、单页防误标）
 * - ChapterProgressUi.kt（未读进度条封顶 totalPages - 1，最后一格保留给真正已读）
 */

const MAX_TAIL_COMPLETION_PAGES = 3;

export interface ChapterProgressDecision {
  pageIndex: number;
  completed: boolean;
}

export interface ChapterProgressUi {
  readPages: number;
  totalPages: number;
  fraction: number;
  percent: number;
}

/**
 * Mihon Vienna 末尾收尾区起始 0-based 页索引：
 * `max(max(0, totalPages - 3), ceil(totalPages * 4 / 5) - 1)`
 * 即必须同时满足「处于最后 20%」且「距末页不超过 3 页」。
 */
export function tailCompletionStartIndex(totalPages: number): number {
  if (totalPages <= 0) return Number.MAX_SAFE_INTEGER;
  const lastThreePagesStart = Math.max(0, totalPages - MAX_TAIL_COMPLETION_PAGES);
  const eightyPercentPageNumber = Math.floor((totalPages * 4 + 4) / 5);
  return Math.max(lastThreePagesStart, eightyPercentPageNumber - 1);
}

/**
 * 单篇阅读会话状态机：
 * 1. 单页篇目（totalPages <= 1）永不自动标记为已读，必须手动标；
 * 2. 刚打开停在初始页、未发生任何真实翻页/滚动/跳页交互时，绝不自动标已读；
 * 3. 在发生真实阅读交互后：
 *    - 翻到最后一页（pageIndex === totalPages - 1）→ 立刻判定 completed = true；
 *    - 退出阅读器 / 切集 / 切随机时，若当前处于末尾收尾区 → 判定 completed = true；
 * 4. 原本已是已读态的篇目，不再重复触发完成（后端亦保留原 marked_read_at）。
 */
export class ChapterReadingSession {
  private readonly totalPages: number;
  private readonly lastIndex: number;
  private readonly alreadyRead: boolean;
  private hasUserInteracted = false;
  private completedTriggered = false;

  constructor(totalPages: number, alreadyRead: boolean) {
    this.totalPages = Math.max(0, totalPages);
    this.lastIndex = this.totalPages - 1;
    this.alreadyRead = alreadyRead;
  }

  /** 标记用户已发生真实的翻页、滚动、滑条拖动或缩略图点选。 */
  markUserInteraction(): void {
    this.hasUserInteracted = true;
  }

  hasInteracted(): boolean {
    return this.hasUserInteracted;
  }

  /** 翻页停稳时调用。 */
  onSettled(pageIndex: number): ChapterProgressDecision | null {
    return this.evaluate(pageIndex, false);
  }

  /** 退出阅读器、切篇或随机换本前调用，应用末尾收尾区完结判定。 */
  onExit(pageIndex: number): ChapterProgressDecision | null {
    return this.evaluate(pageIndex, true);
  }

  private evaluate(
    pageIndex: number,
    completingOnExit: boolean,
  ): ChapterProgressDecision | null {
    if (this.totalPages <= 0 || pageIndex < 0 || pageIndex > this.lastIndex) {
      return null;
    }

    // 未发生真实翻页交互前不写入进度，避免「刚打开看一眼就误判在看/看完」
    if (!this.hasUserInteracted) {
      return null;
    }

    // 单页篇目没有可验证阅读行为的翻页动作，永不自动标已读
    if (this.totalPages === 1) {
      return { pageIndex: 0, completed: false };
    }

    if (this.alreadyRead || this.completedTriggered) {
      return { pageIndex, completed: false };
    }

    const reachedEnd = pageIndex === this.lastIndex;
    const inTailOnExit =
      completingOnExit && pageIndex >= tailCompletionStartIndex(this.totalPages);
    const completed = reachedEnd || inTailOnExit;

    if (completed) {
      this.completedTriggered = true;
    }

    return {
      pageIndex: completed ? this.lastIndex : pageIndex,
      completed,
    };
  }
}

/**
 * 严格复刻 Mihon `Chapter.toChapterProgressUi()`：
 * - `pageCount <= 0` 时返回 `null`（不展示确定进度条）；
 * - `isRead == true` 时展示 `pageCount / pageCount`（100%）；
 * - `isRead == false` 时将展示页数封顶于 `pageCount - 1`，确保最后一格严格保留给真正读完的篇目。
 */
export function computeChapterProgressUi(
  readPageZeroBased: number,
  pageCount: number,
  isRead: boolean,
  hasReadActivity: boolean,
): ChapterProgressUi | null {
  if (pageCount <= 0) return null;

  let readPages: number;
  if (isRead) {
    readPages = pageCount;
  } else {
    const rawOneBased =
      readPageZeroBased <= 0 && !hasReadActivity ? 0 : readPageZeroBased + 1;
    readPages = Math.max(0, Math.min(rawOneBased, Math.max(0, pageCount - 1)));
  }

  const fraction = Math.max(0, Math.min(1, readPages / pageCount));
  return {
    readPages,
    totalPages: pageCount,
    fraction,
    percent: Math.round(fraction * 100),
  };
}
