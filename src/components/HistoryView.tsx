import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Circle,
  Clock,
  Flag,
  Heart,
  Play,
} from "lucide-react";
import {
  chapterCoverUrl,
  fetchHistory,
  setChapterFlag,
  setChapterGoodDoujin,
  updateChapterProgress,
  type ChapterItem,
} from "../api/client";
import { computeChapterProgressUi } from "../reader/readingSession";
import { ContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { CoverImage } from "./CoverImage";

interface HistoryViewProps {
  onOpenReader: (chapterId: number, initialPage?: number) => void;
  onOpenWork: (workId: number) => void;
  onNotify: (msg: string) => void;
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
  onOpenWork,
  onNotify,
  refreshSignal,
}: HistoryViewProps) {
  const [items, setItems] = useState<ChapterItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [menuState, setMenuState] = useState<{
    x: number;
    y: number;
    chapter: ChapterItem;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchHistory(150);
      setItems(res);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const buildMenuEntries = (ch: ChapterItem): ContextMenuEntry[] => [
    {
      type: "item",
      id: "resume",
      label: "继续阅读",
      icon: Play,
      onSelect: () => onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page),
    },
    {
      type: "item",
      id: "work",
      label: "打开所属作品",
      icon: BookOpen,
      onSelect: () => onOpenWork(ch.work_id),
    },
    { type: "divider", id: "d1" },
    {
      type: "item",
      id: "good_doujin",
      label: ch.is_good_doujin ? "移出好本子" : "标为好本子",
      icon: Heart,
      iconClassName: ch.is_good_doujin ? "text-good-doujin" : undefined,
      onSelect: () => {
        void setChapterGoodDoujin(ch.id, !ch.is_good_doujin)
          .then(() => {
            onNotify(ch.is_good_doujin ? "已移出好本子" : "已加入好本子");
            void load();
          })
          .catch(() => {});
      },
    },
    {
      type: "item",
      id: "flag",
      label: ch.is_flagged ? "取消标记" : "添加标记",
      icon: Flag,
      iconClassName: ch.is_flagged ? "text-flag" : undefined,
      onSelect: () => {
        void setChapterFlag(ch.id, !ch.is_flagged)
          .then(() => void load())
          .catch(() => {});
      },
    },
    {
      type: "item",
      id: "read",
      label: ch.is_read ? "标为未读" : "标为已读",
      icon: ch.is_read ? Circle : CheckCircle2,
      onSelect: () => {
        const nextRead = !ch.is_read;
        const targetPage = nextRead ? Math.max(0, ch.page_count - 1) : 0;
        void updateChapterProgress(ch.id, targetPage, { isRead: nextRead })
          .then(() => void load())
          .catch(() => {});
      },
    },
  ];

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
            {items.map((ch) => {
              const prog = computeChapterProgressUi(
                ch.read_page,
                ch.page_count,
                ch.is_read,
                Boolean(ch.last_read_at),
              );
              const displayTime = ch.last_opened_at ?? ch.last_read_at;
              return (
                <div
                  key={ch.id}
                  onClick={() =>
                    onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page)
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenuState({ x: e.clientX, y: e.clientY, chapter: ch });
                  }}
                  className="flex cursor-pointer items-center gap-4 px-4 py-3 transition-colors hover:bg-surface-container-high"
                >
                  <CoverImage
                    src={chapterCoverUrl(ch.id, ch.updated_at)}
                    alt={ch.display_title}
                    className={`h-16 w-11 shrink-0 rounded-md ${
                      ch.is_read ? "opacity-60" : ""
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`truncate text-sm font-medium ${
                          ch.is_read
                            ? "text-on-surface-variant"
                            : "text-on-surface"
                        }`}
                      >
                        {ch.display_title}
                      </span>
                      {ch.is_good_doujin && (
                        <Heart
                          className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                          fill="currentColor"
                        />
                      )}
                      {ch.is_flagged && (
                        <Flag
                          className="h-3.5 w-3.5 shrink-0 text-flag"
                          fill="currentColor"
                        />
                      )}
                    </div>
                    {ch.work_title !== ch.display_title && (
                      <div className="mt-0.5 truncate text-xs text-on-surface-variant">
                        {ch.work_title}
                      </div>
                    )}
                    <div className="mt-1 flex items-center gap-3 text-[11px] text-on-surface-variant">
                      {prog ? (
                        <span className="font-mono">
                          {prog.readPages} / {prog.totalPages} 页
                        </span>
                      ) : (
                        <span>第 {ch.read_page + 1} 页</span>
                      )}
                      {ch.is_read && (
                        <span className="text-tertiary">已读</span>
                      )}
                    </div>
                    {prog && prog.percent > 0 && (
                      <div className="mt-1.5 h-1 max-w-xs overflow-hidden rounded-full bg-surface-container-highest">
                        <div
                          className={`h-full ${
                            ch.is_read ? "bg-tertiary" : "bg-primary"
                          }`}
                          style={{ width: `${prog.percent}%` }}
                        />
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 text-xs text-on-surface-variant">
                    {formatTime(displayTime)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {menuState && (
        <ContextMenu
          x={menuState.x}
          y={menuState.y}
          header={menuState.chapter.display_title}
          entries={buildMenuEntries(menuState.chapter)}
          onClose={() => setMenuState(null)}
        />
      )}
    </div>
  );
}
