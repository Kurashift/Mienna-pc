import { useCallback, useEffect, useRef, useState } from "react";
import {
  deleteChapterPages,
  type DeleteChapterPagesResponse,
} from "../api/client";

export const PAGE_DELETE_UNDO_MS = 5000;

export interface PendingPageDeletionBatch {
  chapterId: number;
  entryNames: string[];
  revision: number;
  deadlineMs: number;
  remainingMs: number;
  paused: boolean;
  committing: boolean;
}

interface UsePageDeletionQueueOptions {
  onCommitted: (chapterId: number, resp: DeleteChapterPagesResponse) => void;
  onFailed: (chapterId: number, message: string) => void;
}

/**
 * 对齐移动端 Mihon `ReaderPageDeletionService` 的 App 级 5 秒延迟删页队列：
 * - 零确认弹窗：触发删除后立刻隐藏对应页，启动 5 秒撤销窗口；
 * - 连续删除同一篇目的多页自动合批并重置 5 秒计时；
 * - 退出阅读器后仍保留在 App 顶层托管，直到用户点撤销或倒计时结束原子落盘。
 */
export function usePageDeletionQueue({
  onCommitted,
  onFailed,
}: UsePageDeletionQueueOptions) {
  const [batch, setBatch] = useState<PendingPageDeletionBatch | null>(null);
  const batchRef = useRef<PendingPageDeletionBatch | null>(null);
  batchRef.current = batch;

  const timerRef = useRef<number | null>(null);
  const revisionRef = useRef<number>(0);
  const callbacksRef = useRef({ onCommitted, onFailed });
  callbacksRef.current = { onCommitted, onFailed };

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const executeCommit = useCallback(
    async (chapterId: number, entryNames: string[]) => {
      if (entryNames.length === 0) return;
      try {
        const resp = await deleteChapterPages(chapterId, entryNames);
        setBatch((curr) =>
          curr && curr.chapterId === chapterId && curr.committing ? null : curr,
        );
        callbacksRef.current.onCommitted(chapterId, resp);
      } catch (err) {
        setBatch((curr) =>
          curr && curr.chapterId === chapterId && curr.committing ? null : curr,
        );
        callbacksRef.current.onFailed(
          chapterId,
          err instanceof Error ? err.message : "删除页面失败",
        );
      }
    },
    [],
  );

  const commitCurrent = useCallback(() => {
    clearTimer();
    const curr = batchRef.current;
    if (!curr || curr.committing || curr.entryNames.length === 0) return;
    const { chapterId, entryNames } = curr;
    const committingBatch: PendingPageDeletionBatch = {
      ...curr,
      paused: false,
      committing: true,
      remainingMs: 0,
    };
    batchRef.current = committingBatch;
    setBatch(committingBatch);
    void executeCommit(chapterId, entryNames);
  }, [clearTimer, executeCommit]);

  const scheduleCommit = useCallback(
    (delayMs: number) => {
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        commitCurrent();
      }, Math.max(0, delayMs));
    },
    [clearTimer, commitCurrent],
  );

  const queueDelete = useCallback(
    (chapterId: number, entryNames: string[]) => {
      const cleaned = Array.from(
        new Set(entryNames.map((n) => n.trim()).filter(Boolean)),
      );
      if (cleaned.length === 0) return;

      const curr = batchRef.current;
      // 若之前存在其他章节尚未提交的待删队列，先后台立即落盘旧章节，绝不跨章丢失
      if (curr && !curr.committing && curr.chapterId !== chapterId) {
        clearTimer();
        void executeCommit(curr.chapterId, curr.entryNames);
      }

      const merged =
        curr && !curr.committing && curr.chapterId === chapterId
          ? Array.from(new Set([...curr.entryNames, ...cleaned]))
          : cleaned;

      const nextRev = ++revisionRef.current;
      const now = Date.now();
      const nextBatch: PendingPageDeletionBatch = {
        chapterId,
        entryNames: merged,
        revision: nextRev,
        deadlineMs: now + PAGE_DELETE_UNDO_MS,
        remainingMs: PAGE_DELETE_UNDO_MS,
        paused: false,
        committing: false,
      };
      batchRef.current = nextBatch;
      setBatch(nextBatch);
      scheduleCommit(PAGE_DELETE_UNDO_MS);
    },
    [clearTimer, executeCommit, scheduleCommit],
  );

  const undo = useCallback(() => {
    const curr = batchRef.current;
    if (!curr || curr.committing) return;
    clearTimer();
    batchRef.current = null;
    setBatch(null);
  }, [clearTimer]);

  const setPaused = useCallback(
    (paused: boolean) => {
      const curr = batchRef.current;
      if (!curr || curr.committing || curr.paused === paused) return;

      if (paused) {
        clearTimer();
        const remaining = Math.max(250, curr.deadlineMs - Date.now());
        const nextBatch: PendingPageDeletionBatch = {
          ...curr,
          paused: true,
          remainingMs: remaining,
        };
        batchRef.current = nextBatch;
        setBatch(nextBatch);
      } else {
        const remaining = Math.max(250, curr.remainingMs);
        const nextBatch: PendingPageDeletionBatch = {
          ...curr,
          paused: false,
          deadlineMs: Date.now() + remaining,
          remainingMs: remaining,
        };
        batchRef.current = nextBatch;
        setBatch(nextBatch);
        scheduleCommit(remaining);
      }
    },
    [clearTimer, scheduleCommit],
  );

  useEffect(() => {
    return () => {
      clearTimer();
    };
  }, [clearTimer]);

  return {
    batch,
    queueDelete,
    undo,
    setPaused,
    commitCurrent,
  };
}
