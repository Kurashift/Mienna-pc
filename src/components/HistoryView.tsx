import { useEffect, useState } from "react";
import { Clock } from "lucide-react";
import {
  chapterCoverUrl,
  fetchHistory,
  type ChapterItem,
} from "../api/client";
import { CoverImage } from "./CoverImage";

interface HistoryViewProps {
  onOpenReader: (chapterId: number, initialPage?: number) => void;
  refreshSignal: number;
}

function formatTime(ms: number | null): string {
  if (!ms) return "";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ms).toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function HistoryView({
  onOpenReader,
  refreshSignal,
}: HistoryViewProps) {
  const [items, setItems] = useState<ChapterItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void fetchHistory(120)
      .then((res) => {
        if (!cancelled) setItems(res);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshSignal]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-outline-variant/60 bg-surface-container-lowest/70 px-6">
        <div className="flex items-center gap-2.5">
          <h1 className="text-base font-semibold text-on-surface">阅读历史</h1>
          <span className="text-xs text-on-surface-variant">{items.length}</span>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        {!loading && items.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-on-surface-variant">
            <Clock className="h-7 w-7 opacity-40" />
            <span className="text-xs">暂无阅读记录</span>
          </div>
        ) : (
          <div className="mx-auto flex max-w-4xl flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-low">
            {items.map((ch) => (
              <div
                key={ch.id}
                onClick={() => onOpenReader(ch.id, ch.read_page)}
                className="flex cursor-pointer items-center gap-4 px-4 py-3 transition-colors hover:bg-surface-container-high"
              >
                <CoverImage
                  src={chapterCoverUrl(ch.id, ch.updated_at)}
                  alt={ch.display_title}
                  className="h-16 w-11 shrink-0 rounded-md"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-on-surface">
                    {ch.display_title}
                  </div>
                  <div className="mt-0.5 truncate text-xs text-on-surface-variant">
                    {ch.work_title}
                  </div>
                  <div className="mt-1 flex items-center gap-3 text-[11px] text-on-surface-variant">
                    <span>
                      {ch.page_count > 0
                        ? `第 ${Math.min(ch.read_page + 1, ch.page_count)} / ${ch.page_count} 页`
                        : `第 ${ch.read_page + 1} 页`}
                    </span>
                    {ch.is_read && (
                      <span className="text-tertiary">已读</span>
                    )}
                  </div>
                </div>
                <span className="shrink-0 text-xs text-on-surface-variant">
                  {formatTime(ch.last_read_at)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
