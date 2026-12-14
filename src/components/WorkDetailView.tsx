import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  Archive,
  Check,
  CheckCircle2,
  Circle,
  Download,
  Edit3,
  FolderInput,
  FolderOpen,
  Heart,
  Play,
  Plus,
  RefreshCw,
  Shuffle,
  Tag,
  X,
} from "lucide-react";
import {
  addWorkTag,
  addWorkToCollection,
  chapterCoverUrl,
  exportTranslationsText,
  fetchCollections,
  fetchTags,
  fetchWorkDetail,
  fetchWorks,
  moveChaptersToWork,
  packChapterCbz,
  patchChapter,
  patchWork,
  removeWorkFromCollection,
  removeWorkTag,
  renameChapterOnDisk,
  renameWorkOnDisk,
  reparseWorkMetadata,
  revealInExplorer,
  saveTextWithDialog,
  updateChapterProgress,
  workCoverUrl,
  type ChapterItem,
  type CollectionItem,
  type RandomPickRequest,
  type TagItem,
  type TagNamespace,
  type WorkDetailResponse,
  type WorkSummary,
} from "../api/client";
import { CoverImage } from "./CoverImage";
import { StarRating } from "./StarRating";

interface WorkDetailViewProps {
  workId: number;
  onBack: () => void;
  onOpenReader: (
    chapterId: number,
    initialPage?: number,
    randomScope?: RandomPickRequest,
  ) => void;
  onRandomPick: (scope: RandomPickRequest) => void;
  onFilterByTag: (tag: TagItem) => void;
  onNotify: (msg: string) => void;
  refreshSignal: number;
}

const NAMESPACE_LABELS: Record<TagNamespace, string> = {
  artist: "画师",
  circle: "社团",
  parody: "原作",
  genre: "类型",
  custom: "自定义",
};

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
  onFilterByTag,
  onNotify,
  refreshSignal,
}: WorkDetailViewProps) {
  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [collections, setCollections] = useState<CollectionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 译名编辑
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

  // 作品磁盘重命名
  const [renamingWork, setRenamingWork] = useState(false);
  const [workRenameDraft, setWorkRenameDraft] = useState("");

  // 标签添加与自动补全
  const [tagNs, setTagNs] = useState<TagNamespace>("custom");
  const [tagInput, setTagInput] = useState("");
  const [tagSuggestions, setTagSuggestions] = useState<TagItem[]>([]);

  // 篇目内联操作状态（编辑译名 / 重命名 / 打包 / 移动）
  const [editingChapterId, setEditingChapterId] = useState<number | null>(null);
  const [chapterEditMode, setChapterEditMode] = useState<"translate" | "rename">("translate");
  const [chapterDraft, setChapterDraft] = useState("");
  const [packingChapterId, setPackingChapterId] = useState<number | null>(null);

  // 移动篇目弹窗
  const [movingChapter, setMovingChapter] = useState<ChapterItem | null>(null);
  const [targetWorks, setTargetWorks] = useState<WorkSummary[]>([]);
  const [targetWorkId, setTargetWorkId] = useState<number>(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [data, cols] = await Promise.all([
        fetchWorkDetail(workId),
        fetchCollections(),
      ]);
      setDetail(data);
      setCollections(cols);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  // 标签自动补全
  useEffect(() => {
    const q = tagInput.trim();
    if (!q) {
      setTagSuggestions([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchTags(q, tagNs).then(setTagSuggestions).catch(() => {});
    }, 150);
    return () => window.clearTimeout(timer);
  }, [tagInput, tagNs]);

  const handleToggleFavorite = async () => {
    if (!detail) return;
    const updated = await patchWork(detail.work.id, {
      favorite: !detail.work.favorite,
    });
    setDetail(updated);
  };

  const handleRatingChange = async (next: number | null) => {
    if (!detail) return;
    const updated = await patchWork(
      detail.work.id,
      next === null ? { clear_rating: true } : { rating: next },
    );
    setDetail(updated);
  };

  const handleSaveTranslatedTitle = async () => {
    if (!detail) return;
    const updated = await patchWork(detail.work.id, {
      translated_title: titleDraft,
    });
    setDetail(updated);
    setEditingTitle(false);
  };

  const handleRenameWorkDisk = async () => {
    if (!detail || !workRenameDraft.trim()) return;
    try {
      await renameWorkOnDisk(detail.work.id, workRenameDraft.trim());
      setRenamingWork(false);
      onNotify("磁盘目录重命名完成");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "重命名失败");
    }
  };

  const handleReparseMetadata = async () => {
    if (!detail) return;
    try {
      const updated = await reparseWorkMetadata(detail.work.id);
      setDetail(updated);
      onNotify("已重新解析元数据");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "重解析失败");
    }
  };

  const handleExportWorkTranslations = async (format: "json" | "csv") => {
    if (!detail) return;
    try {
      const content = await exportTranslationsText({
        format,
        work_id: detail.work.id,
      });
      const safeName = detail.work.original_title.replace(/[<>:"/\\|?*]/g, "_");
      const saved = await saveTextWithDialog(
        `${safeName}_translations.${format}`,
        content,
      );
      if (saved) onNotify(`已导出 ${format.toUpperCase()} 译名`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "导出译名失败");
    }
  };

  const handleAddTag = async (nameOverride?: string) => {
    if (!detail) return;
    const name = (nameOverride ?? tagInput).trim();
    if (!name) return;
    try {
      await addWorkTag(detail.work.id, tagNs, name);
      setTagInput("");
      setTagSuggestions([]);
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "添加标签失败");
    }
  };

  const handleRemoveTag = async (tagId: number) => {
    if (!detail) return;
    await removeWorkTag(detail.work.id, tagId);
    void load();
  };

  const handleToggleCollection = async (colId: number) => {
    if (!detail) return;
    const inCol = detail.collection_ids.includes(colId);
    if (inCol) {
      await removeWorkFromCollection(colId, detail.work.id);
    } else {
      await addWorkToCollection(colId, detail.work.id);
    }
    void load();
  };

  const handleToggleChapterRead = async (
    e: React.MouseEvent,
    ch: ChapterItem,
  ) => {
    e.stopPropagation();
    const nextRead = !ch.is_read;
    const targetPage = nextRead ? Math.max(0, ch.page_count - 1) : 0;
    await updateChapterProgress(ch.id, targetPage, nextRead);
    void load();
  };

  const handlePackCbz = async (e: React.MouseEvent, ch: ChapterItem) => {
    e.stopPropagation();
    setPackingChapterId(ch.id);
    try {
      const res = await packChapterCbz(ch.id);
      onNotify(`已无损打包为 ${res.new_rel_path}（原文件夹已进回收站）`);
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "打包 CBZ 失败");
    } finally {
      setPackingChapterId(null);
    }
  };

  const handleSaveChapterEdit = async () => {
    if (editingChapterId === null) return;
    try {
      if (chapterEditMode === "translate") {
        await patchChapter(editingChapterId, { translated_title: chapterDraft });
      } else {
        if (!chapterDraft.trim()) return;
        await renameChapterOnDisk(editingChapterId, chapterDraft.trim());
        onNotify("篇目磁盘重命名完成");
      }
      setEditingChapterId(null);
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "操作失败");
    }
  };

  const openMoveDialog = async (e: React.MouseEvent, ch: ChapterItem) => {
    e.stopPropagation();
    setMovingChapter(ch);
    try {
      const res = await fetchWorks({ limit: 500 });
      const candidates = res.items.filter((w) => w.id !== workId);
      setTargetWorks(candidates);
      setTargetWorkId(candidates[0]?.id ?? 0);
    } catch {
      setTargetWorks([]);
    }
  };

  const handleConfirmMove = async () => {
    if (!movingChapter || !targetWorkId) return;
    try {
      await moveChaptersToWork([movingChapter.id], targetWorkId);
      setMovingChapter(null);
      onNotify("篇目已事务化移动至目标作品");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "移动失败");
    }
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

  const { work, chapters, tags, collection_ids, root_path } = detail;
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

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleReparseMetadata()}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
            title="从文件名与 ComicInfo.xml / info.json 重新提取元数据（保留人工标签）"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            解析元数据
          </button>

          <button
            type="button"
            onClick={() => void handleExportWorkTranslations("json")}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
            title="导出本作品译名 JSON"
          >
            <Download className="h-3.5 w-3.5" />
            译名 JSON
          </button>

          <button
            type="button"
            onClick={() => {
              setWorkRenameDraft(work.original_title);
              setRenamingWork(true);
            }}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
            title="修改磁盘目录或文件名"
          >
            <Edit3 className="h-3.5 w-3.5" />
            磁盘重命名
          </button>

          <button
            type="button"
            onClick={() => void revealInExplorer(fullWorkPath)}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
            title="在文件资源管理器中定位"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            定位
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
              <div className="flex flex-col gap-2">
                {editingTitle ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleSaveTranslatedTitle();
                        if (e.key === "Escape") setEditingTitle(false);
                      }}
                      placeholder="输入中文译名（留空则回退原名）"
                      autoFocus
                      className="h-9 flex-1 rounded-xl bg-surface-container-high px-3 text-sm text-on-surface focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleSaveTranslatedTitle()}
                      className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-primary text-on-primary"
                    >
                      <Check className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingTitle(false)}
                      className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <h1 className="text-xl font-semibold text-on-surface select-text">
                      {work.display_title}
                    </h1>
                    <button
                      type="button"
                      onClick={() => {
                        setTitleDraft(work.translated_title ?? "");
                        setEditingTitle(true);
                      }}
                      title="编辑中文译名壳（不动原始文件名）"
                      className="mt-1 shrink-0 cursor-pointer rounded-full p-1 text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                {work.translated_title &&
                  work.translated_title !== work.original_title && (
                    <p className="text-xs text-on-surface-variant select-text">
                      原名：{work.original_title}
                    </p>
                  )}

                {renamingWork && (
                  <div className="flex items-center gap-2 rounded-xl bg-surface-container-low p-2">
                    <span className="shrink-0 text-xs text-on-surface-variant">
                      磁盘新名称
                    </span>
                    <input
                      type="text"
                      value={workRenameDraft}
                      onChange={(e) => setWorkRenameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void handleRenameWorkDisk();
                        if (e.key === "Escape") setRenamingWork(false);
                      }}
                      autoFocus
                      className="h-8 flex-1 rounded-lg bg-surface-container-high px-2.5 text-xs text-on-surface focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleRenameWorkDisk()}
                      className="cursor-pointer rounded-full bg-primary px-3 py-1 text-xs font-medium text-on-primary"
                    >
                      确认
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenamingWork(false)}
                      className="cursor-pointer rounded-full bg-surface-container-high px-2.5 py-1 text-xs text-on-surface-variant"
                    >
                      取消
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3 text-xs text-on-surface-variant">
                  {work.artist && (
                    <span className="rounded-full bg-surface-container-high px-2.5 py-0.5 text-on-surface">
                      {work.artist}
                    </span>
                  )}
                  {work.circle && (
                    <span className="rounded-full bg-surface-container-high px-2.5 py-0.5 text-on-surface-variant">
                      社团：{work.circle}
                    </span>
                  )}
                  <span>
                    共 {work.chapter_count} 篇 · 已读 {work.read_chapter_count} 篇
                  </span>
                </div>

                <div className="flex items-center gap-3 pt-0.5">
                  <StarRating
                    value={work.rating}
                    onChange={(next) => void handleRatingChange(next)}
                  />
                </div>

                <p className="truncate font-mono text-[11px] text-on-surface-variant/75 select-text">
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

          {/* 命名空间标签 + 自定义合集 */}
          <div className="grid grid-cols-1 gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-low p-4 lg:grid-cols-3">
            <div className="flex flex-col gap-2.5 lg:col-span-2">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-medium text-on-surface-variant">
                  <Tag className="h-3.5 w-3.5" />
                  命名空间标签（{tags.length}）
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {tags.map((tag) => (
                  <span
                    key={tag.id}
                    className="group inline-flex items-center gap-1 rounded-full bg-surface-container-high px-2.5 py-1 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => onFilterByTag(tag)}
                      className="flex cursor-pointer items-center gap-1 text-on-surface hover:text-primary"
                      title="按此标签筛选书架"
                    >
                      <span className="text-[10px] text-on-surface-variant">
                        {NAMESPACE_LABELS[tag.namespace]}
                      </span>
                      <span>{tag.name}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveTag(tag.id)}
                      className="cursor-pointer text-on-surface-variant/60 hover:text-error"
                      title="移除标签"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>

              <div className="relative flex items-center gap-1.5 pt-1">
                <select
                  value={tagNs}
                  onChange={(e) => setTagNs(e.target.value as TagNamespace)}
                  className="h-8 rounded-full bg-surface-container-high px-2.5 text-xs text-on-surface focus:outline-none"
                >
                  {(Object.keys(NAMESPACE_LABELS) as TagNamespace[]).map((ns) => (
                    <option key={ns} value={ns}>
                      {NAMESPACE_LABELS[ns]}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAddTag();
                    }
                  }}
                  placeholder="添加标签（回车确认）"
                  className="h-8 flex-1 rounded-full bg-surface-container-high px-3 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void handleAddTag()}
                  className="flex h-8 cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 text-xs text-on-surface hover:bg-surface-container-highest"
                >
                  <Plus className="h-3.5 w-3.5" />
                  添加
                </button>

                {tagSuggestions.length > 0 && (
                  <div className="absolute top-10 left-20 z-20 flex max-h-40 w-60 flex-col overflow-y-auto rounded-xl border border-outline-variant/60 bg-surface-container-high p-1 shadow-xl">
                    {tagSuggestions.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => void handleAddTag(s.name)}
                        className="flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-on-surface hover:bg-surface-container-highest"
                      >
                        <span>{s.name}</span>
                        <span className="text-[10px] text-on-surface-variant">
                          {s.work_count}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* 自定义合集（虚拟书架） */}
            <div className="flex flex-col gap-2 border-t border-outline-variant/40 pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
              <span className="text-xs font-medium text-on-surface-variant">
                所属虚拟合集
              </span>
              {collections.length === 0 ? (
                <span className="text-xs text-on-surface-variant/70">
                  暂无合集，可在书架顶栏或整理页新建
                </span>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {collections.map((col) => {
                    const active = collection_ids.includes(col.id);
                    return (
                      <button
                        key={col.id}
                        type="button"
                        onClick={() => void handleToggleCollection(col.id)}
                        className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                          active
                            ? "bg-secondary-container text-on-secondary-container"
                            : "bg-surface-container-high text-on-surface-variant hover:text-on-surface"
                        }`}
                      >
                        {col.name}
                      </button>
                    );
                  })}
                </div>
              )}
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
                          ((ch.is_read
                            ? ch.page_count
                            : ch.read_page + (ch.last_read_at ? 1 : 0)) /
                            ch.page_count) *
                            100,
                        ),
                      )
                    : 0;
                const isEditing = editingChapterId === ch.id;

                return (
                  <div
                    key={ch.id}
                    onClick={() => {
                      if (!isEditing) {
                        onOpenReader(ch.id, ch.read_page, { work_id: work.id });
                      }
                    }}
                    className="group flex cursor-pointer items-center gap-3.5 px-4 py-3 transition-colors hover:bg-surface-container-high"
                  >
                    <CoverImage
                      src={chapterCoverUrl(ch.id, ch.updated_at)}
                      alt={ch.display_title}
                      className="h-14 w-10 shrink-0 rounded-md"
                    />

                    <div className="min-w-0 flex-1">
                      {isEditing ? (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-1.5"
                        >
                          <span className="shrink-0 text-[11px] text-primary">
                            {chapterEditMode === "translate" ? "译名" : "磁盘名"}
                          </span>
                          <input
                            type="text"
                            value={chapterDraft}
                            onChange={(e) => setChapterDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleSaveChapterEdit();
                              if (e.key === "Escape") setEditingChapterId(null);
                            }}
                            autoFocus
                            className="h-7 flex-1 rounded-lg bg-surface-container-highest px-2 text-xs text-on-surface focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSaveChapterEdit()}
                            className="cursor-pointer rounded-full bg-primary px-2.5 py-1 text-[11px] text-on-primary"
                          >
                            保存
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingChapterId(null)}
                            className="cursor-pointer rounded-full bg-surface-container px-2 py-1 text-[11px] text-on-surface-variant"
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <>
                          <div
                            className={`truncate text-sm font-medium ${
                              ch.is_read
                                ? "text-on-surface-variant"
                                : "text-on-surface"
                            }`}
                          >
                            {ch.display_title}
                          </div>
                          {ch.translated_title &&
                            ch.translated_title !== ch.original_title && (
                              <div className="truncate text-[11px] text-on-surface-variant/75">
                                {ch.original_title}
                              </div>
                            )}
                        </>
                      )}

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

                    {/* 篇目整理快捷按钮 */}
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="flex shrink-0 items-center gap-1"
                    >
                      {ch.source_type === "dir" && (
                        <button
                          type="button"
                          disabled={packingChapterId === ch.id}
                          onClick={(e) => void handlePackCbz(e, ch)}
                          title="原位无损打包为 CBZ（原图夹进回收站）"
                          className="flex h-8 cursor-pointer items-center gap-1 rounded-full bg-surface-container px-2.5 text-[11px] text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-50"
                        >
                          <Archive className="h-3.5 w-3.5" />
                          {packingChapterId === ch.id ? "打包中…" : "打包CBZ"}
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setEditingChapterId(ch.id);
                          setChapterEditMode("translate");
                          setChapterDraft(ch.translated_title ?? "");
                        }}
                        title="编辑篇目中文译名"
                        className="flex h-8 cursor-pointer items-center rounded-full px-2 text-[11px] text-on-surface-variant opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        译名
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setEditingChapterId(ch.id);
                          setChapterEditMode("rename");
                          setChapterDraft(ch.original_title);
                        }}
                        title="修改篇目磁盘文件名"
                        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => void openMoveDialog(e, ch)}
                        title="移动篇目至其他作品合集"
                        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant opacity-0 transition-opacity group-hover:opacity-100 hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        <FolderInput className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => void handleToggleChapterRead(e, ch)}
                        title={ch.is_read ? "标为未读" : "标为已读"}
                        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        {ch.is_read ? (
                          <CheckCircle2 className="h-4 w-4 text-tertiary" />
                        ) : (
                          <Circle className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* 跨作品移动篇目对话框 */}
      {movingChapter && (
        <div
          onClick={() => setMovingChapter(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-md flex-col gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-on-surface">
                移动篇目到其他作品
              </h3>
              <button
                type="button"
                onClick={() => setMovingChapter(null)}
                className="cursor-pointer text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="truncate text-xs text-on-surface-variant">
              {movingChapter.display_title}
            </p>
            <select
              value={targetWorkId}
              onChange={(e) => setTargetWorkId(Number(e.target.value))}
              className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface focus:outline-none"
            >
              {targetWorks.map((tw) => (
                <option key={tw.id} value={tw.id}>
                  {tw.display_title}（{tw.chapter_count} 篇）
                </option>
              ))}
            </select>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMovingChapter(null)}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!targetWorkId}
                onClick={() => void handleConfirmMove()}
                className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
              >
                确认移动
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
