import type {
  MarkFilterMode,
  ReadStatusFilter,
  SortDirection,
  WorkSort,
  WorkSummary,
} from "../api/client";

export type DateSortKey =
  | "updated"
  | "last_opened"
  | "finished_at"
  | "flagged_at"
  | "good_doujin_at";

type DateDimension = "reading" | "mark" | null;

const SORT_DIRS_STORAGE_KEY = "mienna.shelf.sortDirs.v1";

export function isDateSort(sort: WorkSort): boolean {
  return (
    sort === "updated" ||
    sort === "last_opened" ||
    sort === "last_read" ||
    sort === "finished_at" ||
    sort === "flagged_at" ||
    sort === "good_doujin_at"
  );
}

export function normalizeDateSort(sort: WorkSort): DateSortKey {
  if (sort === "last_read") return "last_opened";
  if (
    sort === "updated" ||
    sort === "last_opened" ||
    sort === "finished_at" ||
    sort === "flagged_at" ||
    sort === "good_doujin_at"
  ) {
    return sort;
  }
  return "updated";
}

function dateDimension(axis: DateSortKey): DateDimension {
  switch (axis) {
    case "last_opened":
    case "finished_at":
      return "reading";
    case "flagged_at":
    case "good_doujin_at":
      return "mark";
    case "updated":
      return null;
  }
}

export function dateAxisShortLabel(axis: DateSortKey): string {
  switch (axis) {
    case "updated":
      return "导入";
    case "last_opened":
      return "在看";
    case "finished_at":
      return "看完";
    case "flagged_at":
      return "标记";
    case "good_doujin_at":
      return "好本";
  }
}

export function dateAxisFullLabel(axis: DateSortKey): string {
  switch (axis) {
    case "updated":
      return "导入日期";
    case "last_opened":
      return "最近在看";
    case "finished_at":
      return "看完时间";
    case "flagged_at":
      return "标记时间";
    case "good_doujin_at":
      return "好本时间";
  }
}

export function sortShortLabel(sort: WorkSort): string {
  if (sort === "title") return "标题";
  if (sort === "chapters") return "篇数";
  return dateAxisShortLabel(normalizeDateSort(sort));
}

/**
 * 1:1 对齐 Mihon `LocalDateAxis.datesAvailableFor`：
 * 按当前阅读筛选与标记/个人清单筛选，按主体优先顺序返回可用日期轴，导入日期永远在末位。
 */
export function datesAvailableFor(
  statusFilter: ReadStatusFilter,
  markMode: MarkFilterMode,
  personalListId: number | undefined,
): DateSortKey[] {
  const axes: DateSortKey[] = [];
  if (statusFilter === "in_progress") {
    axes.push("last_opened");
  } else if (statusFilter === "finished") {
    axes.push("finished_at");
  }
  if (markMode === "flagged" || personalListId !== undefined) {
    axes.push("flagged_at");
  } else if (markMode === "good_doujin") {
    axes.push("good_doujin_at");
  }
  axes.push("updated");
  return axes;
}

/**
 * 1:1 对齐 Mihon `LocalDateAxis.followedDateAxis`：
 * - 非日期排序或「导入日期」永不被筛选切换劫持；
 * - 仅在所属维度内跟随切换（如 在看→看完 时 最近在看→看完时间）；
 * - 若所属维度不再提供任何事件日期（如切回 全部/剩余），则回落到中性的「标题」排序。
 */
export function followSortOnFilterChange(
  currentSort: WorkSort,
  available: DateSortKey[],
): WorkSort {
  if (!isDateSort(currentSort)) return currentSort;
  const currentAxis = normalizeDateSort(currentSort);
  if (available.includes(currentAxis)) return currentAxis;
  const dim = dateDimension(currentAxis);
  if (dim === null) return currentAxis;
  const replacement = available.find((a) => dateDimension(a) === dim);
  return replacement ?? "title";
}

export function defaultDirectionForSort(sort: WorkSort): SortDirection {
  return sort === "title" ? "asc" : "desc";
}

export function loadRememberedSortDirs(): Partial<Record<WorkSort, SortDirection>> {
  try {
    const raw = localStorage.getItem(SORT_DIRS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<WorkSort, SortDirection>> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === "asc" || v === "desc") {
        out[k as WorkSort] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveRememberedSortDir(
  sort: WorkSort,
  dir: SortDirection,
): void {
  try {
    const map = loadRememberedSortDirs();
    map[sort] = dir;
    localStorage.setItem(SORT_DIRS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 忽略
  }
}

export function getRememberedSortDir(sort: WorkSort): SortDirection {
  const map = loadRememberedSortDirs();
  return map[sort] ?? defaultDirectionForSort(sort);
}

export function workDateValueForSort(
  work: WorkSummary,
  sort: WorkSort,
): number | null {
  switch (normalizeDateSort(sort)) {
    case "updated":
      return work.date_added > 0 ? work.date_added : null;
    case "last_opened":
      return work.last_opened_at && work.last_opened_at > 0
        ? work.last_opened_at
        : null;
    case "finished_at":
      return work.finished_at && work.finished_at > 0 ? work.finished_at : null;
    case "flagged_at":
      return work.flagged_at && work.flagged_at > 0 ? work.flagged_at : null;
    case "good_doujin_at":
      return work.good_doujin_at && work.good_doujin_at > 0
        ? work.good_doujin_at
        : null;
  }
}

/**
 * Mihon 同款日期分段标题：今天 / 昨天 / 本周 / 本月 / 更早 / 未记录。
 */
export function dateBucketLabel(ms: number | null): string {
  if (!ms || ms <= 0) return "未记录";
  const now = new Date();
  const target = new Date(ms);
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime();
  const diffDays = Math.floor((startOfToday - startOfTarget) / 86_400_000);
  if (diffDays <= 0) return "今天";
  if (diffDays === 1) return "昨天";
  if (diffDays < 7) return "本周";
  if (
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth()
  ) {
    return "本月";
  }
  return "更早";
}
