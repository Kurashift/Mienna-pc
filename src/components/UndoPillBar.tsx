import { useEffect, useState } from "react";
import { Loader2, Undo2, X } from "lucide-react";
import { UNDO_PILL_MS, type UndoPillState } from "../hooks/useUndoPill";

const PILL_EXIT_MS = 120;

interface UndoPillBarProps {
  pill: UndoPillState | null;
  onUndo: () => void;
  onDismiss: () => void;
  onHoverChange: (hovered: boolean) => void;
  /** 若删页撤销条同时在场，略微上移避免重叠 */
  lifted?: boolean;
}

/**
 * 全局 5 秒可撤销悬浮胶囊（进出场对齐移动端 Mihon PillHost，保留 PC 端柔和倒计时细条）：
 * - 胶囊本体轻柔淡入上浮 / 淡出下沉，新操作顶替时原地换字不重弹；
 * - 底部细条由纯 CSS scaleX 驱动，首帧即满并匀速向左倒计时，悬停无缝定格；
 * - 支持点击「撤销」或按 Ctrl+Z 精准回滚。
 */
export function UndoPillBar({
  pill,
  onUndo,
  onDismiss,
  onHoverChange,
  lifted = false,
}: UndoPillBarProps) {
  const [renderedPill, setRenderedPill] = useState<UndoPillState | null>(pill);

  useEffect(() => {
    if (pill) {
      setRenderedPill(pill);
      return;
    }
    if (!renderedPill) return;
    const timer = window.setTimeout(() => {
      setRenderedPill(null);
    }, PILL_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [pill, renderedPill]);

  const active = pill ?? renderedPill;
  if (!active) return null;

  const exiting = pill === null;

  return (
    <div
      className={`fixed left-1/2 z-[60] w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 transition-[bottom] duration-150 ${
        lifted ? "bottom-28" : "bottom-14"
      } ${exiting ? "pointer-events-none" : ""}`}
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
          {active.undoing ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              <span className="font-medium">正在撤销…</span>
            </>
          ) : (
            <>
              <span className="truncate font-medium">{active.message}</span>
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

        {!active.undoing && (
          <div className="h-[2px] w-full bg-outline-variant/20">
            <div
              key={active.revision}
              className="animate-pill-countdown h-full w-full bg-secondary/55"
              style={{
                animationDuration: `${UNDO_PILL_MS}ms`,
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
