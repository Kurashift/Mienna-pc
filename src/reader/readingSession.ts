/**
 * 严格移植自 Mihon Vienna：
 * - ChapterReadingSession.kt（完成判定、末尾收尾区、单页防误标）
 * - ChapterProgressUi.kt（未读进度条封顶 totalPages - 1，最后一格保留给真正已读）
 */

const MAX_TAIL_COMPLETION_PAGES = 3;

export type ChapterEntryDirection = "direct" | "forward" | "backward";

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
 * 严格对齐手机端 `ReaderChapter.resumePageIndex()`：
 * - 已读篇目重看从第 1 页（0）开始；
 * - 未读篇目若有中途进度且未越界至末页，精准落回该中途页；
 * - 防止旧数据中「未读但 read_page >= page_count - 1」导致一打开就落在末页误判完结。
 */
export function resolveResumePageIndex(
  chapter: {
    is_read: boolean;
    read_page: number;
    page_count: number;
  },
  actualPageCount?: number,
): number {
  if (chapter.is_read) return 0;
  const total = Math.max(0, actualPageCount ?? chapter.page_count);
  const saved = Math.max(0, chapter.read_page);
  if (total <= 1) return 0;
  if (saved > 0 && saved < total - 1) return saved;
  return 0;
}

/**
 * 单篇阅读会话状态机（完整移植自 Mihon Vienna `ChapterReadingSession.kt`）：
 * 1. 单页篇目（totalPages <= 1）永不自动标记为已读，必须手动标；
 * 2. 刚打开停在初始页、未发生任何真实翻页/滚动/跳页交互时，绝不自动标已读；
 * 3. `protectedBackwardEntry`：从下一篇回翻到上一未读篇末尾时，锁定写进度，直到往回翻过保存边界再往前看才解锁，防止回翻误标已读；
 * 4. `protectedForwardEntry`：进入未读完中途篇目时，若临时在保存页之前翻看，不降级已保存的中途进度，回到保存页或之后才解锁推进；
 * 5. 在解锁并发生真实阅读交互后：
 *    - 翻到最后一页（pageIndex === totalPages - 1）→ 立刻判定 completed = true；
 *    - 退出阅读器 / 切集 / 切随机时，若当前处于末尾收尾区 → 判定 completed = true；
 * 6. 原本已是已读态的篇目，不再覆写低页码（仅由调用方刷新历史时间戳与时长）。
 */
export class ChapterReadingSession {
  private readonly totalPages: number;
  private readonly lastIndex: number;
  private readonly alreadyRead: boolean;
  private readonly protectedBackwardEntry: boolean;
  private readonly backwardUnlockIndex: number;
  private readonly protectedForwardEntry: boolean;
  private readonly forwardUnlockIndex: number;
  private reachedBackwardUnlockBoundary = false;
  private normalReadingStarted: boolean;
  private lastObservedPageIndex: number | null = null;
  private hasUserInteracted = false;
  private completedTriggered = false;

  constructor(
    totalPages: number,
    alreadyRead: boolean,
    entryDirection: ChapterEntryDirection = "direct",
    savedReadPage = 0,
  ) {
    this.totalPages = Math.max(0, totalPages);
    this.lastIndex = this.totalPages - 1;
    this.alreadyRead = alreadyRead;

    const clampedSaved =
      this.totalPages > 0
        ? Math.max(0, Math.min(savedReadPage, this.lastIndex))
        : 0;
    this.protectedBackwardEntry =
      entryDirection === "backward" && !alreadyRead && this.totalPages > 1;
    this.backwardUnlockIndex =
      clampedSaved > 0 && clampedSaved < this.lastIndex
        ? clampedSaved
        : Math.min(2, Math.max(0, this.lastIndex));

    this.protectedForwardEntry =
      entryDirection === "forward" &&
      !alreadyRead &&
      clampedSaved > 0 &&
      clampedSaved < this.lastIndex;
    this.forwardUnlockIndex = clampedSaved;

    this.normalReadingStarted =
      !this.protectedBackwardEntry && !this.protectedForwardEntry;
  }

  /** 标记用户已发生真实的翻页、滚动、滑条拖动或缩略图点选。 */
  markUserInteraction(pageIndex?: number): void {
    this.hasUserInteracted = true;
    if (pageIndex !== undefined) {
      this.onUserPageSelected(pageIndex);
    }
  }

  /** 观察用户主动翻页/滚动选中的页码，用于解锁前后向防降级保护。 */
  onUserPageSelected(pageIndex: number): void {
    if (pageIndex < 0 || pageIndex > this.lastIndex) return;

    if (this.protectedBackwardEntry && !this.normalReadingStarted) {
      const prev = this.lastObservedPageIndex;
      this.lastObservedPageIndex = pageIndex;
      if (pageIndex <= this.backwardUnlockIndex) {
        this.reachedBackwardUnlockBoundary = true;
      }
      if (
        this.reachedBackwardUnlockBoundary &&
        prev !== null &&
        prev <= this.backwardUnlockIndex &&
        pageIndex > this.backwardUnlockIndex
      ) {
        this.normalReadingStarted = true;
      }
    }

    this.maybeUnlockForward(pageIndex);
  }

  private maybeUnlockForward(pageIndex: number): void {
    if (
      this.protectedForwardEntry &&
      !this.normalReadingStarted &&
      pageIndex >= this.forwardUnlockIndex &&
      pageIndex <= this.lastIndex
    ) {
      this.normalReadingStarted = true;
    }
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
      // 已读篇目重看保持末页进度，不降级
      return { pageIndex: this.lastIndex, completed: false };
    }

    this.maybeUnlockForward(pageIndex);
    if (!this.normalReadingStarted) {
      return null;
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
 * 严格复刻 Mihon `chapterProgressUi()`（含 #169 未翻页 0/N 口径）：
 * - `pageCount <= 0` 时返回 `null`（不展示确定进度条）；
 * - `isRead == true` 时展示 `pageCount / pageCount`（100%）；
 * - `isRead == false` 时：未翻页（`readPageZeroBased <= 0`）展示 `0 / pageCount`，
 *   已翻页则展示 `min(readPageZeroBased + 1, pageCount - 1)`，确保最后一格严格保留给真正读完的篇目。
 */
export function computeChapterProgressUi(
  readPageZeroBased: number,
  pageCount: number,
  isRead: boolean,
  _hasReadActivity = false,
): ChapterProgressUi | null {
  if (pageCount <= 0) return null;

  let readPages: number;
  if (isRead) {
    readPages = pageCount;
  } else {
    const rawOneBased =
      readPageZeroBased <= 0 ? 0 : readPageZeroBased + 1;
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
