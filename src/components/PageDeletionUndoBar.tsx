import { useEffect, useState } from "react";
import { Loader2, Trash2, Undo2 } from "lucide-react";
import {
  PAGE_DELETE_UNDO_MS,
  type PendingPageDeletionBatch,
} from "../hooks/usePageDeletionQueue";

const PILL_EXIT_MS = 120;

interface PageDeletionUndoBarProps {
  batch: PendingPageDeletionBatch | null;
  onUndo: () => void;
  onHoverChange: (hovered: boolean) => void;
}

/**
 * 5 秒可撤销删页悬浮胶囊（对齐移动端 Mihon ReaderPageDeletionHost，保留 PC 端柔和倒计时细条）：
 * - 胶囊轻柔淡入上浮 / 淡出下沉，连续删页合批时原地更新计数并干净重置倒计时；
 * - 底部细条由纯 CSS scaleX 驱动，首帧即满并匀速向左收缩，悬停无缝定格。
 */
export function PageDeletionUndoBar({
  batch,
  onUndo,
  onHoverChange,
}: PageDeletionUndoBarProps) {
  const [renderedBatch, setRenderedBatch] =
    useState<PendingPageDeletionBatch | null>(batch);

  useEffect(() => {
    if (batch) {
      setRenderedBatch(batch);
      return;
    }
    if (!renderedBatch) return;
    const timer = window.setTimeout(() => {
      setRenderedBatch(null);
    }, PILL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [batch, renderedBatch]);

  const active = batch ?? renderedBatch;
  if (!active) return null;

  const exiting = batch === null;

  return (
    <div
      className={`fixed bottom-14 left-1/2 z-[60] w-max -translate-x-1/2 ${
        exiting ? "pointer-events-none" : ""
      }`}
    >
      <div
        onMouseEnter={() => {
          if (!exiting) onHoverChange(true);
        }}
        onMouseLeave={() => onHoverChange(false)}
        onClick={(e) => e.stopPropagation()}
        className={`overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-highest/96 text-xs text-on-surface shadow-xl backdrop-blur-md ${
          exiting ? "animate-pill-exit" : "animate-pill-enter"
        }`}
      >
        <div className="flex items-center gap-3 px-4 py-2.5">
          {active.committing ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              <span className="font-medium">
                正在删除 {active.entryNames.length} 页…
              </span>
            </>
          ) : (
            <>
              <Trash2 className="h-3.5 w-3.5 shrink-0 text-error" />
              <span className="font-medium">
                已删除 {active.entryNames.length} 页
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

        {!active.committing && (
          <div className="h-[2px] w-full bg-outline-variant/20">
            <div
              key={active.revision}
              className="animate-pill-countdown h-full w-full bg-primary/65"
              style={{
                animationDuration: `${PAGE_DELETE_UNDO_MS}ms`,
                animationPlayState:
                  active.paused || exiting ? "paused" : "running",
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
