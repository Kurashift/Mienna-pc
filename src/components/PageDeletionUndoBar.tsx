import { useEffect, useState } from "react";
import { Loader2, Trash2, Undo2 } from "lucide-react";
import {
  PAGE_DELETE_UNDO_MS,
  type PendingPageDeletionBatch,
} from "../hooks/usePageDeletionQueue";

interface PageDeletionUndoBarProps {
  batch: PendingPageDeletionBatch | null;
  onUndo: () => void;
  onHoverChange: (hovered: boolean) => void;
}

/**
 * 5 秒可撤销删页悬浮胶囊（对齐移动端 Mihon ReaderPageDeletionHost）：
 * 悬停时暂停倒计时，支持在阅读器内或退回书架后无缝撤销。
 */
export function PageDeletionUndoBar({
  batch,
  onUndo,
  onHoverChange,
}: PageDeletionUndoBarProps) {
  const [progressPct, setProgressPct] = useState(100);

  useEffect(() => {
    if (!batch || batch.committing) {
      setProgressPct(0);
      return;
    }
    if (batch.paused) {
      setProgressPct(
        Math.max(0, Math.min(100, (batch.remainingMs / PAGE_DELETE_UNDO_MS) * 100)),
      );
      return;
    }

    let rafId = 0;
    const tick = () => {
      const rem = Math.max(0, batch.deadlineMs - Date.now());
      setProgressPct(Math.max(0, Math.min(100, (rem / PAGE_DELETE_UNDO_MS) * 100)));
      if (rem > 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    tick();
    return () => window.cancelAnimationFrame(rafId);
  }, [batch]);

  if (!batch) return null;

  return (
    <div
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      onClick={(e) => e.stopPropagation()}
      className="fixed bottom-14 left-1/2 z-[60] w-max -translate-x-1/2 overflow-hidden rounded-2xl border border-outline-variant/65 bg-surface-container-highest/96 text-xs text-on-surface shadow-2xl backdrop-blur-md"
    >
      <div className="flex items-center gap-3 px-4 py-2.5">
        {batch.committing ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
            <span className="font-medium">
              正在删除 {batch.entryNames.length} 页…
            </span>
          </>
        ) : (
          <>
            <Trash2 className="h-3.5 w-3.5 shrink-0 text-error" />
            <span className="font-medium">
              已删除 {batch.entryNames.length} 页
            </span>
            <div className="h-3.5 w-px bg-outline-variant/55" />
            <button
              type="button"
              onClick={onUndo}
              className="flex cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 font-semibold text-primary transition-colors hover:bg-primary/14"
            >
              <Undo2 className="h-3.5 w-3.5" />
              撤销
            </button>
          </>
        )}
      </div>

      {!batch.committing && (
        <div className="h-[2px] w-full bg-outline-variant/25">
          <div
            className="h-full bg-primary transition-[width] duration-75 ease-linear"
            style={{ width: `${progressPct.toFixed(1)}%` }}
          />
        </div>
      )}
    </div>
  );
}
