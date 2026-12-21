import { useCallback, useEffect, useRef, useState } from "react";
import { isEditableElement } from "../shortcuts";

export const UNDO_PILL_MS = 5000;

export interface UndoPillState {
  revision: number;
  message: string;
  deadlineMs: number;
  remainingMs: number;
  paused: boolean;
  undoing: boolean;
}

export type ShowUndoFn = (
  message: string,
  onUndo: () => Promise<void> | void,
) => void;

interface UseUndoPillOptions {
  onUndone?: () => void;
  onUndoFailed?: (message: string) => void;
}

/**
 * 全局 5 秒可撤销悬浮胶囊状态机（对齐手机端 Mihon UndoPillService）：
 * - 独立挂载于 App 顶层，切换标签页、进出详情页仍保持倒计时不断；
 * - 鼠标悬停暂停倒计时，移开后继续；
 * - 新操作平滑顶替旧胶囊（旧操作保持已提交状态，仅显式点击「撤销」或按 Ctrl+Z 才回滚）；
 * - Ctrl+Z 与单键 Z / Shift+Z 随机快捷键完全隔离零冲突。
 */
export function useUndoPill(options: UseUndoPillOptions = {}) {
  const [pill, setPill] = useState<UndoPillState | null>(null);
  const pillRef = useRef<UndoPillState | null>(null);
  pillRef.current = pill;

  const undoActionRef = useRef<(() => Promise<void> | void) | null>(null);
  const timerRef = useRef<number | null>(null);
  const revisionRef = useRef(0);
  const onUndoneRef = useRef(options.onUndone);
  onUndoneRef.current = options.onUndone;
  const onUndoFailedRef = useRef(options.onUndoFailed);
  onUndoFailedRef.current = options.onUndoFailed;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearTimer();
    undoActionRef.current = null;
    setPill(null);
  }, [clearTimer]);

  const scheduleDismiss = useCallback(
    (delayMs: number) => {
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        undoActionRef.current = null;
        setPill(null);
      }, Math.max(0, delayMs));
    },
    [clearTimer],
  );

  const show: ShowUndoFn = useCallback(
    (message, onUndo) => {
      clearTimer();
      const rev = ++revisionRef.current;
      const now = Date.now();
      undoActionRef.current = onUndo;
      setPill({
        revision: rev,
        message,
        deadlineMs: now + UNDO_PILL_MS,
        remainingMs: UNDO_PILL_MS,
        paused: false,
        undoing: false,
      });
      scheduleDismiss(UNDO_PILL_MS);
    },
    [clearTimer, scheduleDismiss],
  );

  const setPaused = useCallback(
    (paused: boolean) => {
      const current = pillRef.current;
      if (!current || current.undoing || current.paused === paused) return;
      if (paused) {
        clearTimer();
        const rem = Math.max(0, current.deadlineMs - Date.now());
        setPill({ ...current, paused: true, remainingMs: rem });
      } else {
        const rem = Math.max(250, current.remainingMs);
        setPill({
          ...current,
          paused: false,
          deadlineMs: Date.now() + rem,
          remainingMs: rem,
        });
        scheduleDismiss(rem);
      }
    },
    [clearTimer, scheduleDismiss],
  );

  const undo = useCallback(async () => {
    const current = pillRef.current;
    const action = undoActionRef.current;
    if (!current || current.undoing || !action) return;
    clearTimer();
    undoActionRef.current = null;
    setPill({ ...current, undoing: true, paused: true });
    try {
      await action();
      setPill(null);
      onUndoneRef.current?.();
    } catch (err) {
      setPill(null);
      onUndoFailedRef.current?.(
        err instanceof Error ? err.message : "撤销失败",
      );
    }
  }, [clearTimer]);

  // Ctrl+Z 快捷撤销（严格排除输入框、Shift/Alt 组合及无胶囊时）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!pillRef.current || pillRef.current.undoing) return;
      if (isEditableElement(e.target)) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "z"
      ) {
        e.preventDefault();
        void undo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [undo]);

  useEffect(() => clearTimer, [clearTimer]);

  return {
    pill,
    show,
    undo,
    dismiss,
    setPaused,
  };
}
