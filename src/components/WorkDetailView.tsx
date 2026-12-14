import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  Circle,
  FolderOpen,
  Heart,
  Play,
  Shuffle,
} from "lucide-react";
import {
  chapterCoverUrl,
  fetchWorkDetail,
  patchWork,
  revealInExplorer,
  updateChapterProgress,
  workCoverUrl,
  type ChapterItem,
  type RandomPickRequest,
  type WorkDetailResponse,
} from "../api/client";
import { CoverImage } from "./CoverImage";

interface WorkDetailViewProps {
  workId: number;
  onBack: () => void;
  onOpenReader: (
    chapterId: number,
    initialPage?: number,
    randomScope?: RandomPickRequest,
  ) => void;
  onRandomPick: (scope: RandomPickRequest) => void;
  refreshSignal: number;
}

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function WorkDetailView({
  workId,
  onBack,
  onOpenReader,
  onRandomPick,
  refreshSignal,
}: WorkDetailViewProps) {
  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchWorkDetail(workId);
      setDetail(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const handleToggleFavorite = async () => {
    if (!detail) return;
    const next = !detail.work.favorite;
    const updated = await patchWork(detail.work.id, { favorite: next });
    setDetail(updated);
  };

  const handleToggleChapterRead = async (
    e: React.MouseEvent,
    ch: ChapterItem,
  ) => {
    e.stopPropagation();
    const nextRead = !ch.is_read;
    const targetPage = nextRead
      ? Math.max(0, ch.page_count - 1)
      : 0;
    await updateChapterProgress(ch.id, targetPage, nextRead);
    void load();
  };

  if (loading && !detail) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-on-surface-variant">
        加载中…
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
        <p className="text-sm text-error">{error ?? "未找到作品"}</p>
        <button
          type="button"
          onClick={onBack}
          className="cursor-pointer rounded-full bg-surface-container-high px-4 py-1.5 text-xs text-on-surface"
        >
          返回书架
        </button>
      </div>
    );
  }

  const { work, chapters, root_path } = detail;
  const fullWorkPath = `${root_path.replace(/[\\/]+$/, "")}\\${work.rel_path.replace(/\//g, "\\")}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-outline-variant/60 bg-surface-container-lowest/70 px-5">
        <button
          type="button"
          onClick={onBack}
          className="flex cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" />
          返回书架
        </button>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void revealInExplorer(fullWorkPath)}
            className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
            title="在文件资源管理器中打开"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            定位目录
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto flex max-w-5xl flex-col gap-6">
          {/* 顶部作品信息头 */}
          <div className="flex flex-col gap-6 sm:flex-row">
            <CoverImage
              src={workCoverUrl(work.id, work.cover_version)}
              alt={work.display_title}
              className="aspect-[2/3] w-44 shrink-0 rounded-xl shadow-lg"
            />

            <div className="flex min-w-0 flex-1 flex-col justify-between gap-4">
              <div>
                <h1 className="text-xl font-semibold text-on-surface select-text">
                  {work.display_title}
                </h1>
                {work.translated_title &&
                  work.translated_title !== work.original_title && (
                    <p className="mt-1 text-xs text-on-surface-variant select-text">
                      {work.original_title}
                    </p>
                  )}

                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-on-surface-variant">
                  {work.artist && (
                    <span className="rounded-full bg-surface-container-high px-2.5 py-0.5 text-on-surface">
                      {work.artist}
                    </span>
                  )}
                  <span>
                    共 {work.chapter_count} 篇 · 已读 {work.read_chapter_count} 篇
                  </span>
                </div>

                <p className="mt-2 truncate font-mono text-[11px] text-on-surface-variant/75 select-text">
                  {work.rel_path}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() =>
                    onOpenReader(work.resume_chapter_id, undefined, {
                      work_id: work.id,
                    })
                  }
                  className="flex cursor-pointer items-center gap-2 rounded-full bg-primary px-5 py-2 text-xs font-semibold text-on-primary transition-opacity hover:opacity-90"
                >
                  <Play className="h-3.5 w-3.5" fill="currentColor" />
                  {work.last_read_at ? "继续阅读" : "开始阅读"}
                </button>

                <button
                  type="button"
                  onClick={() => void handleToggleFavorite()}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium transition-colors ${
                    work.favorite
                      ? "bg-primary-container text-on-primary-container"
                      : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                  }`}
                >
                  <Heart
                    className="h-3.5 w-3.5"
                    fill={work.favorite ? "currentColor" : "none"}
                  />
                  {work.favorite ? "已收藏" : "收藏"}
                </button>

                <button
                  type="button"
                  onClick={() =>
                    onRandomPick({
                      work_id: work.id,
                      exclude_work_id: work.id,
                    })
                  }
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-4 py-2 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
                >
                  <Shuffle className="h-3.5 w-3.5" />
                  随机抽篇
                </button>
              </div>
            </div>
          </div>

          {/* 篇目列表 */}
          <div className="flex flex-col gap-2">
            <h2 className="text-xs font-medium tracking-wide text-on-surface-variant">
              全部篇目（{chapters.length}）
            </h2>

            <div className="flex flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-low">
              {chapters.map((ch) => {
                const progressPct =
                  ch.page_count > 0
                    ? Math.min(
                        100,
                        Math.round(
                          ((ch.is_read ? ch.page_count : ch.read_page + (ch.last_read_at ? 1 : 0)) /
                            ch.page_count) *
                            100,
                        ),
                      )
                    : 0;

                return (
                  <div
                    key={ch.id}
                    onClick={() =>
                      onOpenReader(ch.id, ch.read_page, { work_id: work.id })
                    }
                    className="group flex cursor-pointer items-center gap-3.5 px-4 py-3 transition-colors hover:bg-surface-container-high"
                  >
                    <CoverImage
                      src={chapterCoverUrl(ch.id, ch.updated_at)}
                      alt={ch.display_title}
                      className="h-14 w-10 shrink-0 rounded-md"
                    />

                    <div className="min-w-0 flex-1">
                      <div
                        className={`truncate text-sm font-medium ${
                          ch.is_read
                            ? "text-on-surface-variant"
                            : "text-on-surface"
                        }`}
                      >
                        {ch.display_title}
                      </div>
                      <div className="mt-1 flex items-center gap-2.5 text-[11px] text-on-surface-variant">
                        <span className="uppercase">{ch.source_type}</span>
                        {ch.page_count > 0 && (
                          <span>
                            {ch.is_read
                              ? `${ch.page_count} 页`
                              : ch.read_page > 0
                                ? `第 ${ch.read_page + 1} / ${ch.page_count} 页`
                                : `${ch.page_count} 页`}
                          </span>
                        )}
                        {ch.file_size > 0 && (
                          <span>{formatFileSize(ch.file_size)}</span>
                        )}
                      </div>
                      {ch.page_count > 0 && progressPct > 0 && (
                        <div className="mt-1.5 h-1 w-40 overflow-hidden rounded-full bg-surface-container-highest">
                          <div
                            className={`h-full ${
                              ch.is_read ? "bg-tertiary" : "bg-primary"
                            }`}
                            style={{ width: `${progressPct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={(e) => void handleToggleChapterRead(e, ch)}
                      title={ch.is_read ? "标为未读" : "标为已读"}
                      className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                    >
                      {ch.is_read ? (
                        <CheckCircle2 className="h-4 w-4 text-tertiary" />
                      ) : (
                        <Circle className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
