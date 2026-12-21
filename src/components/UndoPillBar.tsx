import { useEffect, useState } from "react";
import { Loader2, Undo2, X } from "lucide-react";
import { UNDO_PILL_MS, type UndoPillState } from "../hooks/useUndoPill";

interface UndoPillBarProps {
  pill: UndoPillState | null;
  onUndo: () => void;
  onDismiss: () => void;
  onHoverChange: (hovered: boolean) => void;
  /** 若删页撤销条同时在场，略微上移避免重叠 */
  lifted?: boolean;
}

/**
 * 全局 5 秒可撤销悬浮胶囊（与移动端 Mihon UndoPillHost + PC 删页撤销条统一视觉语言）：
 * - 鼠标悬停时暂停倒计时与细进度条；
 * - 支持点击「撤销」或按 Ctrl+Z 精准回滚。
 */
export function UndoPillBar({
  pill,
  onUndo,
  onDismiss,
  onHoverChange,
  lifted = false,
}: UndoPillBarProps) {
  const [progressPct, setProgressPct] = useState(100);

  useEffect(() => {
    if (!pill || pill.undoing) {
      setProgressPct(0);
      return;
    }
    if (pill.paused) {
      setProgressPct(
        Math.max(0, Math.min(100, (pill.remainingMs / UNDO_PILL_MS) * 100)),
      );
      return;
    }

    let rafId = 0;
    const tick = () => {
      const rem = Math.max(0, pill.deadlineMs - Date.now());
      setProgressPct(Math.max(0, Math.min(100, (rem / UNDO_PILL_MS) * 100)));
      if (rem > 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    tick();
    return () => window.cancelAnimationFrame(rafId);
  }, [pill]);

  if (!pill) return null;

  return (
    <div
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      onClick={(e) => e.stopPropagation()}
      className={`fixed left-1/2 z-[60] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 overflow-hidden rounded-2xl border border-outline-variant/65 bg-surface-container-highest/96 text-xs text-on-surface shadow-2xl backdrop-blur-md transition-[bottom] duration-150 ${
        lifted ? "bottom-28" : "bottom-14"
      }`}
    >
      <div className="flex items-center gap-3 px-4 py-2.5">
        {pill.undoing ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
            <span className="font-medium">正在撤销…</span>
          </>
        ) : (
          <>
            <span className="truncate font-medium">{pill.message}</span>
            <div className="h-3.5 w-px shrink-0 bg-outline-variant/55" />
            <button
              type="button"
              onClick={onUndo}
              title="撤销此操作（Ctrl+Z）"
              className="flex shrink-0 cursor-pointer items-center gap-1 rounded-lg px-2 py-0.5 font-semibold text-secondary transition-colors hover:bg-secondary/16"
            >
              <Undo2 className="h-3.5 w-3.5" />
              撤销
            </button>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="关闭提示"
              className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant/75 transition-colors hover:bg-surface-container hover:text-on-surface"
            >
              <X className="h-3 w-3" />
            </button>
          </>
        )}
      </div>

      {!pill.undoing && (
        <div className="h-[2px] w-full bg-outline-variant/25">
          <div
            className="h-full bg-secondary transition-[width] duration-75 ease-linear"
            style={{ width: `${progressPct.toFixed(1)}%` }}
          />
        </div>
      )}
    </div>
  );
}
