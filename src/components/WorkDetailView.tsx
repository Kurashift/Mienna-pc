import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Archive,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Download,
  Edit3,
  Flag,
  FolderInput,
  FolderOpen,
  Heart,
  LayoutGrid,
  List,
  ListChecks,
  ListPlus,
  MoreVertical,
  Play,
  Plus,
  RefreshCw,
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  addWorkTag,
  chapterCoverUrl,
  fetchCollections,
  fetchTags,
  fetchWorkDetail,
  fetchWorks,
  getLibrarySourceMode,
  isPhonePeerConfigured,
  moveChaptersToWork,
  packChapterCbz,
  patchChapter,
  patchWork,
  pullChapterFromPhone,
  pushChapterToPhone,
  removeWorkTag,
  renameChapterOnDisk,
  renameWorkOnDisk,
  reparseWorkMetadata,
  revealInExplorer,
  setChapterFlag,
  setChapterGoodDoujin,
  setWorkReadState,
  trashChapter,
  trashWork,
  updateChapterProgress,
  workCoverUrl,
  type ChapterItem,
  type CollectionItem,
  type MarkFilterMode,
  type RandomPickRequest,
  type TagItem,
  type TagNamespace,
  type WorkDetailResponse,
  type WorkSummary,
} from "../api/client";
import { computeChapterProgressUi } from "../reader/readingSession";
import { CategoryPickerModal } from "./CategoryPickerModal";
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import { DiceIcon } from "./MihonIcons";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import { getPersonalListColor, getPersonalListIcon } from "./personalListTheme";

type ChapterViewMode = "grid" | "list";

interface WorkDetailViewProps {
  workId: number;
  initialMarkFilter?: MarkFilterMode;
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

const CHAPTER_VIEW_KEY = "mienna.detail.chapterView";

const NAMESPACE_LABELS: Record<TagNamespace, string> = {
  artist: "画师",
  circle: "社团",
  parody: "原作",
  genre: "类型",
  custom: "自定义",
};

function loadChapterView(): ChapterViewMode {
  try {
    return localStorage.getItem(CHAPTER_VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function joinWinPath(rootPath: string, relPath: string): string {
  return `${rootPath.replace(/[\\/]+$/, "")}\\${relPath.replace(/\//g, "\\")}`;
}

function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function WorkDetailView({
  workId,
  initialMarkFilter = "none",
  onBack,
  onOpenReader,
  onRandomPick,
  onFilterByTag,
  onNotify,
  refreshSignal,
}: WorkDetailViewProps) {
  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [collections, setCollections] = useState<CollectionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [chapterView, setChapterView] =
    useState<ChapterViewMode>(loadChapterView);
  const [scopedMarkFilter, setScopedMarkFilter] =
    useState<MarkFilterMode>(initialMarkFilter);
  const [metaExpanded, setMetaExpanded] = useState(false);

  // 译名编辑
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

  // 标签添加与自动补全
  const [tagNs, setTagNs] = useState<TagNamespace>("custom");
  const [tagInput, setTagInput] = useState("");
  const [tagSuggestions, setTagSuggestions] = useState<TagItem[]>([]);

  // 各种弹窗与右键菜单
  const [moreMenuPos, setMoreMenuPos] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [chapterMenu, setChapterMenu] = useState<{
    x: number;
    y: number;
    chapter: ChapterItem;
  } | null>(null);
  const [promptAction, setPromptAction] = useState<
    | { kind: "rename_work"; initial: string }
    | { kind: "translate_chapter"; chapter: ChapterItem }
    | { kind: "rename_chapter"; chapter: ChapterItem }
    | null
  >(null);
  const [confirmTrash, setConfirmTrash] = useState<
    | { kind: "work"; title: string; path: string }
    | { kind: "chapter"; chapter: ChapterItem; path: string }
    | null
  >(null);

  // 移动篇目弹窗、分类设置弹窗与个人清单弹窗
  const [movingChapter, setMovingChapter] = useState<ChapterItem | null>(null);
  const [targetWorks, setTargetWorks] = useState<WorkSummary[]>([]);
  const [targetWorkId, setTargetWorkId] = useState<number>(0);
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [listPickerTarget, setListPickerTarget] = useState<
    | { kind: "work"; workId: number; title: string }
    | { kind: "chapter"; chapterId: number; title: string }
    | null
  >(null);

  useEffect(() => {
    setScopedMarkFilter(initialMarkFilter);
  }, [initialMarkFilter, workId]);

  const updateChapterView = (next: ChapterViewMode) => {
    setChapterView(next);
    try {
      localStorage.setItem(CHAPTER_VIEW_KEY, next);
    } catch {
      // 忽略
    }
  };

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

  useEffect(() => {
    const q = tagInput.trim();
    if (!q) {
      setTagSuggestions([]);
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchTags(q, tagNs)
        .then(setTagSuggestions)
        .catch(() => {});
    }, 150);
    return () => window.clearTimeout(timer);
  }, [tagInput, tagNs]);

  const displayedChapters = useMemo(() => {
    if (!detail) return [];
    if (scopedMarkFilter === "good_doujin") {
      return detail.chapters.filter((c) => c.is_good_doujin);
    }
    if (scopedMarkFilter === "flagged") {
      return detail.chapters.filter((c) => c.is_flagged);
    }
    return detail.chapters;
  }, [detail, scopedMarkFilter]);

  const handleSaveTranslatedTitle = async () => {
    if (!detail) return;
    const updated = await patchWork(detail.work.id, {
      translated_title: titleDraft,
    });
    setDetail(updated);
    setEditingTitle(false);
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

  const openMoveDialog = async (ch: ChapterItem) => {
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
          返回本库
        </button>
      </div>
    );
  }

  const {
    work,
    chapters,
    tags,
    collection_ids,
    work_personal_lists,
    root_path,
  } = detail;
  const fullWorkPath = joinWinPath(root_path, work.rel_path);
  const isFinished = work.read_status === "finished";

  const moreMenuEntries: ContextMenuEntry[] = [
    {
      type: "item",
      id: "read_all",
      label: isFinished ? "全部标为未读" : "全部标为已读",
      icon: isFinished ? Circle : CheckCircle2,
      onSelect: () => {
        void setWorkReadState(work.id, !isFinished)
          .then(setDetail)
          .catch(() => {});
      },
    },
    {
      type: "item",
      id: "reparse",
      label: "重新解析元数据",
      icon: RefreshCw,
      onSelect: () => {
        void reparseWorkMetadata(work.id)
          .then((u) => {
            setDetail(u);
            onNotify("已重新解析元数据");
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "重解析失败"),
          );
      },
    },
    {
      type: "item",
      id: "rename_disk",
      label: "磁盘重命名",
      icon: Edit3,
      onSelect: () =>
        setPromptAction({ kind: "rename_work", initial: work.original_title }),
    },
    {
      type: "item",
      id: "reveal",
      label: "在资源管理器中显示",
      icon: FolderOpen,
      onSelect: () => void revealInExplorer(fullWorkPath),
    },
    { type: "divider", id: "d1" },
    {
      type: "item",
      id: "trash_work",
      label: "移入回收站…",
      icon: Trash2,
      danger: true,
      onSelect: () =>
        setConfirmTrash({
          kind: "work",
          title: work.display_title,
          path: fullWorkPath,
        }),
    },
  ];

  const buildChapterMenuEntries = (ch: ChapterItem): ContextMenuEntry[] => {
    const chFullPath = joinWinPath(root_path, ch.rel_path);
    const entries: ContextMenuEntry[] = [
      {
        type: "item",
        id: "open",
        label: ch.read_page > 0 && !ch.is_read ? "继续阅读" : "开始阅读",
        icon: Play,
        onSelect: () =>
          onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page, {
            anchor_work_id: work.id,
          }),
      },
      {
        type: "item",
        id: "open_start",
        label: "从第 1 页重读",
        icon: Play,
        onSelect: () => onOpenReader(ch.id, 0, { anchor_work_id: work.id }),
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
        id: "personal_list",
        label: "加入个人清单…",
        icon: ListPlus,
        onSelect: () =>
          setListPickerTarget({
            kind: "chapter",
            chapterId: ch.id,
            title: ch.display_title,
          }),
      },
      {
        type: "item",
        id: "read_toggle",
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
      { type: "divider", id: "d2" },
      {
        type: "item",
        id: "translate",
        label: "编辑篇目译名",
        icon: Edit3,
        onSelect: () =>
          setPromptAction({ kind: "translate_chapter", chapter: ch }),
      },
      {
        type: "item",
        id: "rename",
        label: "磁盘重命名",
        icon: Edit3,
        onSelect: () =>
          setPromptAction({ kind: "rename_chapter", chapter: ch }),
      },
    ];

    if (ch.source_type === "dir") {
      entries.push({
        type: "item",
        id: "pack_cbz",
        label: "无损打包为 CBZ",
        icon: Archive,
        onSelect: () => {
          void packChapterCbz(ch.id)
            .then((res) => {
              onNotify(`已打包为 ${res.new_rel_path}（原目录已进回收站）`);
              void load();
            })
            .catch((err) =>
              onNotify(err instanceof Error ? err.message : "打包 CBZ 失败"),
            );
        },
      });
    }

    entries.push(
      {
        type: "item",
        id: "move",
        label: "移动到其他作品…",
        icon: FolderInput,
        onSelect: () => void openMoveDialog(ch),
      },
      {
        type: "item",
        id: "reveal",
        label: "在资源管理器中显示",
        icon: FolderOpen,
        onSelect: () => void revealInExplorer(chFullPath),
      },
      { type: "divider", id: "d3" },
      {
        type: "item",
        id: "trash",
        label: "移入回收站…",
        icon: Trash2,
        danger: true,
        onSelect: () =>
          setConfirmTrash({ kind: "chapter", chapter: ch, path: chFullPath }),
      },
    );

    return entries;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 极简顶栏 */}
      <header className="flex h-13 shrink-0 items-center justify-between border-b border-outline-variant/50 bg-surface-container-lowest/80 px-5">
        <button
          type="button"
          onClick={onBack}
          className="flex cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" />
          返回本库
        </button>

        <div className="flex items-center gap-1.5">
          {/* 章节封面网格 / 列表切换 */}
          <div className="flex items-center rounded-full bg-surface-container p-0.5">
            <button
              type="button"
              onClick={() => updateChapterView("grid")}
              title="章节封面网格"
              className={`flex h-7 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
                chapterView === "grid"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => updateChapterView("list")}
              title="章节列表"
              className={`flex h-7 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
                chapterView === "list"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              <List className="h-3.5 w-3.5" />
            </button>
          </div>

          {isPhonePeerConfigured() && detail && detail.chapters.length > 0 && (
            <button
              type="button"
              disabled={transferBusy}
              onClick={async () => {
                const isRemote = getLibrarySourceMode() === "remote";
                setTransferBusy(true);
                let okCount = 0;
                try {
                  for (const ch of detail.chapters) {
                    if (isRemote) {
                      await pullChapterFromPhone(ch.id);
                    } else {
                      await pushChapterToPhone(ch.id);
                    }
                    okCount += 1;
                  }
                  onNotify(
                    isRemote
                      ? `已将 ${okCount} 篇保存到电脑本机库`
                      : `已将 ${okCount} 篇推送到手机本地库`,
                  );
                } catch (err) {
                  onNotify(
                    `传输中断（已完成 ${okCount}/${detail.chapters.length}）：${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                } finally {
                  setTransferBusy(false);
                }
              }}
              title={
                getLibrarySourceMode() === "remote"
                  ? "将当前作品的全部篇目拉取保存到电脑本机书库"
                  : "将当前作品的全部篇目推送到已连接的手机本地库"
              }
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
            >
              {getLibrarySourceMode() === "remote" ? (
                <>
                  <Download className="h-3.5 w-3.5" />
                  存到电脑
                </>
              ) : (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  推到手机
                </>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setMoreMenuPos({ x: rect.right - 200, y: rect.bottom + 6 });
            }}
            title="更多作品操作"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            <MoreVertical className="h-4 w-4" />
          </button>
        </div>
      </header>

      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {/* 对齐 Mihon MangaInfoHeader 模糊封面背景渐变 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-72 overflow-hidden"
        >
          <img
            src={workCoverUrl(work.id, work.cover_version)}
            alt=""
            className="h-full w-full scale-110 object-cover opacity-22 blur-2xl"
          />
          <div className="absolute inset-0 bg-gradient-to-b from-background/40 via-background/75 to-background" />
        </div>

        <div className="relative z-10 mx-auto flex max-w-6xl flex-col gap-5 p-5">
          {/* 紧凑 Mihon 风格信息头 */}
          <div className="flex flex-col gap-5 sm:flex-row">
            <CoverImage
              src={workCoverUrl(work.id, work.cover_version)}
              alt={work.display_title}
              className="aspect-[2/3] w-36 shrink-0 rounded shadow-md"
            />

            <div className="flex min-w-0 flex-1 flex-col justify-between gap-3">
              <div className="flex flex-col gap-1.5">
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
                    <h1 className="text-lg font-semibold text-on-surface select-text">
                      {work.display_title}
                    </h1>
                    <button
                      type="button"
                      onClick={() => {
                        setTitleDraft(work.translated_title ?? "");
                        setEditingTitle(true);
                      }}
                      title="编辑中文译名"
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

                <div className="flex flex-wrap items-center gap-2.5 text-xs text-on-surface-variant">
                  <span className="font-mono">
                    {work.read_chapter_count}/{work.chapter_count} 篇已读
                  </span>
                  {work.good_doujin_count > 0 && (
                    <span className="flex items-center gap-1 text-good-doujin">
                      <Heart className="h-3 w-3" fill="currentColor" />
                      {work.good_doujin_count}
                    </span>
                  )}
                  {work.flagged_count > 0 && (
                    <span className="flex items-center gap-1 text-flag">
                      <Flag className="h-3 w-3" fill="currentColor" />
                      {work.flagged_count}
                    </span>
                  )}
                  <span className="truncate font-mono text-[11px] opacity-70 select-text">
                    {work.rel_path}
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onOpenReader(work.resume_chapter_id, undefined, {
                        anchor_work_id: work.id,
                      })
                    }
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-xs font-semibold text-on-primary transition-opacity hover:opacity-90"
                  >
                    <Play className="h-3.5 w-3.5" fill="currentColor" />
                    {work.last_opened_at ? "继续阅读" : "开始阅读"}
                  </button>

                  <button
                    type="button"
                    onClick={() => setCategoryPickerOpen(true)}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-medium transition-colors ${
                      collection_ids.length > 0
                        ? "bg-secondary-container text-on-secondary-container"
                        : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                    }`}
                  >
                    <Tag className="h-3.5 w-3.5" />
                    {collection_ids.length > 0
                      ? `书架分类 (${collection_ids.length})`
                      : "书架分类"}
                  </button>

                  {(() => {
                    const plCount = work_personal_lists.length;
                    const firstPl = plCount === 1 ? work_personal_lists[0] : null;
                    const FirstIcon = firstPl
                      ? getPersonalListIcon(firstPl.icon_key)
                      : plCount > 1
                        ? ListChecks
                        : ListPlus;
                    const firstColor = firstPl
                      ? getPersonalListColor(firstPl.color_key)
                      : null;
                    return (
                      <button
                        type="button"
                        onClick={() =>
                          setListPickerTarget({
                            kind: "work",
                            workId: work.id,
                            title: work.display_title,
                          })
                        }
                        className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-2 text-xs font-medium transition-colors ${
                          plCount > 0
                            ? "bg-secondary-container text-on-secondary-container"
                            : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <FirstIcon
                          className={`h-3.5 w-3.5 ${firstColor ? firstColor.textClass : ""}`}
                        />
                        {firstPl
                          ? firstPl.name
                          : plCount > 1
                            ? `个人清单 (${plCount})`
                            : "个人清单"}
                      </button>
                    );
                  })()}

                  {chapters.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        onRandomPick({ pool: "in_work", work_id: work.id })
                      }
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-2 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                    >
                      <DiceIcon className="h-4 w-4" />
                      本合集随机
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setMetaExpanded((v) => !v)}
                    className="ml-auto flex cursor-pointer items-center gap-1 rounded-full px-3 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                  >
                    <Tag className="h-3.5 w-3.5" />
                    <span>标签{tags.length > 0 ? ` (${tags.length})` : ""}</span>
                    {metaExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>

                {/* 作品级已归属个人清单彩色胶囊行（对齐 Mihon MangaInfoHeader） */}
                {work_personal_lists.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {work_personal_lists.map((pl) => {
                      const color = getPersonalListColor(pl.color_key);
                      const Icon = getPersonalListIcon(pl.icon_key);
                      return (
                        <button
                          key={pl.id}
                          type="button"
                          onClick={() =>
                            setListPickerTarget({
                              kind: "work",
                              workId: work.id,
                              title: work.display_title,
                            })
                          }
                          className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-opacity hover:opacity-85 ${color.softBgClass} ${color.textClass}`}
                        >
                          <Icon className="h-3 w-3" />
                          <span>{pl.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 默认折叠的标签与合集收纳面板 */}
          {metaExpanded && (
            <div className="grid grid-cols-1 gap-4 rounded-xl border border-outline-variant/50 bg-surface-container-low p-4 lg:grid-cols-3">
              <div className="flex flex-col gap-2.5 lg:col-span-2">
                <div className="flex flex-wrap gap-1.5">
                  {tags.map((tag) => (
                    <span
                      key={tag.id}
                      className="inline-flex items-center gap-1 rounded-full bg-surface-container-high px-2.5 py-1 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => onFilterByTag(tag)}
                        className="flex cursor-pointer items-center gap-1 text-on-surface hover:text-primary"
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
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>

                <div className="relative flex items-center gap-1.5">
                  <select
                    value={tagNs}
                    onChange={(e) => setTagNs(e.target.value as TagNamespace)}
                    className="h-8 rounded-full bg-surface-container-high px-2.5 text-xs text-on-surface focus:outline-none"
                  >
                    {(Object.keys(NAMESPACE_LABELS) as TagNamespace[]).map(
                      (ns) => (
                        <option key={ns} value={ns}>
                          {NAMESPACE_LABELS[ns]}
                        </option>
                      ),
                    )}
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

              {collections.length > 0 && (
                <div className="flex flex-col gap-2 border-t border-outline-variant/40 pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
                  <span className="text-xs text-on-surface-variant">
                    所属书架分类
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {collections
                      .filter((col) => collection_ids.includes(col.id))
                      .map((col) => (
                        <span
                          key={col.id}
                          className="rounded-full bg-secondary-container px-3 py-1 text-xs font-medium text-on-secondary-container"
                        >
                          {col.name}
                        </span>
                      ))}
                    <button
                      type="button"
                      onClick={() => setCategoryPickerOpen(true)}
                      className="cursor-pointer rounded-full bg-surface-container-high px-3 py-1 text-xs text-on-surface-variant hover:text-on-surface"
                    >
                      编辑分类
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 从好本子/标记入口进入时的聚焦提示条（复刻 Mihon） */}
          {scopedMarkFilter !== "none" && (
            <div className="flex items-center justify-between rounded-xl bg-surface-container px-4 py-2 text-xs">
              <span className="text-on-surface-variant">
                当前仅显示已标
                {scopedMarkFilter === "good_doujin" ? "「好本子」" : "「标记」"}
                的篇目（{displayedChapters.length} / {chapters.length}）
              </span>
              <button
                type="button"
                onClick={() => setScopedMarkFilter("none")}
                className="cursor-pointer rounded-full bg-surface-container-high px-3 py-1 font-medium text-primary hover:bg-surface-container-highest"
              >
                查看全部 {chapters.length} 篇
              </button>
            </div>
          )}

          {/* 篇目展示区：对齐 Mihon MangaChapterGridItem（封面下方固定 3 行等高标题 + 贴角进度 + 彩色清单角标） */}
          {chapterView === "grid" ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-3">
              {displayedChapters.map((ch) => {
                const prog = computeChapterProgressUi(
                  ch.read_page,
                  ch.page_count,
                  ch.is_read,
                  Boolean(ch.last_read_at),
                );
                const visibleListBadges = ch.personal_lists.slice(0, 2);
                const showFallbackFlag =
                  visibleListBadges.length === 0 && ch.is_flagged;
                const hasTopLeftBadges =
                  ch.is_read ||
                  ch.is_good_doujin ||
                  visibleListBadges.length > 0 ||
                  showFallbackFlag;
                return (
                  <article
                    key={ch.id}
                    onClick={() =>
                      onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page, {
                        anchor_work_id: work.id,
                      })
                    }
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setChapterMenu({ x: e.clientX, y: e.clientY, chapter: ch });
                    }}
                    className="group relative flex cursor-pointer flex-col"
                  >
                    <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
                      <CoverImage
                        src={chapterCoverUrl(ch.id, ch.cover_version)}
                        alt={ch.display_title}
                        className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.03] ${
                          ch.is_read ? "opacity-55" : ""
                        }`}
                      />

                      {/* 左上角合体状态徽标：已读 -> 好本子 -> 最多 2 个个人清单真实配色图标 */}
                      {hasTopLeftBadges && (
                        <div className="absolute top-1 left-1 flex items-center gap-1 rounded bg-cover-badge-bg px-1.5 py-0.5">
                          {ch.is_read && (
                            <CheckCircle2 className="h-3 w-3 text-tertiary" />
                          )}
                          {ch.is_good_doujin && (
                            <Heart
                              className="h-3 w-3 text-good-doujin"
                              fill="currentColor"
                            />
                          )}
                          {visibleListBadges.map((pl) => {
                            const Icon = getPersonalListIcon(pl.icon_key);
                            const color = getPersonalListColor(pl.color_key);
                            return (
                              <span key={pl.id} title={pl.name} className="flex">
                                <Icon className={`h-3 w-3 ${color.textClass}`} />
                              </span>
                            );
                          })}
                          {showFallbackFlag && (
                            <Flag
                              className="h-3 w-3 text-flag"
                              fill="currentColor"
                            />
                          )}
                        </div>
                      )}

                      {/* 右上角紧贴边角页数/进度底板 */}
                      {prog && (
                        <div className="absolute top-0 right-0 rounded-none rounded-bl bg-cover-badge-bg px-1.5 py-0.5 font-mono text-[10px] text-cover-badge-fg">
                          {prog.readPages > 0
                            ? `${prog.readPages}/${prog.totalPages}`
                            : `${prog.totalPages}P`}
                        </div>
                      )}

                      {prog && prog.percent > 0 && (
                        <div className="absolute right-0 bottom-0 left-0 h-1 bg-cover-badge-bg">
                          <div
                            className={`h-full ${
                              ch.is_read ? "bg-tertiary" : "bg-primary"
                            }`}
                            style={{ width: `${prog.percent}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {/* 标题移至封面下方，固定 3 行等高对齐（Mihon MangaChapterGridItem） */}
                    <h3
                      title={ch.display_title}
                      className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${
                        ch.is_read ? "text-on-surface-variant" : "text-on-surface"
                      }`}
                    >
                      {ch.display_title}
                    </h3>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-xl border border-outline-variant/50 bg-surface-container-low">
              {displayedChapters.map((ch) => {
                const prog = computeChapterProgressUi(
                  ch.read_page,
                  ch.page_count,
                  ch.is_read,
                  Boolean(ch.last_read_at),
                );
                return (
                  <div
                    key={ch.id}
                    onClick={() =>
                      onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page, {
                        anchor_work_id: work.id,
                      })
                    }
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setChapterMenu({ x: e.clientX, y: e.clientY, chapter: ch });
                    }}
                    className="group flex cursor-pointer items-center gap-3.5 px-4 py-2.5 transition-colors hover:bg-surface-container-high"
                  >
                    <CoverImage
                      src={chapterCoverUrl(ch.id, ch.cover_version)}
                      alt={ch.display_title}
                      className={`h-14 w-10 shrink-0 rounded ${
                        ch.is_read ? "opacity-55" : ""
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
                      <div className="mt-0.5 flex items-center gap-2.5 text-[11px] text-on-surface-variant">
                        <span className="uppercase">{ch.source_type}</span>
                        {prog && (
                          <span className="font-mono">
                            {prog.readPages}/{prog.totalPages} 页
                          </span>
                        )}
                        {ch.file_size > 0 && (
                          <span>{formatFileSize(ch.file_size)}</span>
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

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void setChapterGoodDoujin(ch.id, !ch.is_good_doujin)
                            .then(() => void load())
                            .catch(() => {});
                        }}
                        title={ch.is_good_doujin ? "移出好本子" : "标为好本子"}
                        className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full ${
                          ch.is_good_doujin
                            ? "text-good-doujin"
                            : "text-on-surface-variant/60 opacity-0 group-hover:opacity-100 hover:bg-surface-container-highest"
                        }`}
                      >
                        <Heart
                          className="h-3.5 w-3.5"
                          fill={ch.is_good_doujin ? "currentColor" : "none"}
                        />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          const nextRead = !ch.is_read;
                          const targetPage = nextRead
                            ? Math.max(0, ch.page_count - 1)
                            : 0;
                          void updateChapterProgress(ch.id, targetPage, {
                            isRead: nextRead,
                          })
                            .then(() => void load())
                            .catch(() => {});
                        }}
                        title={ch.is_read ? "标为未读" : "标为已读"}
                        className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        {ch.is_read ? (
                          <CheckCircle2 className="h-4 w-4 text-tertiary" />
                        ) : (
                          <Circle className="h-4 w-4 opacity-60" />
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 顶栏更多菜单 */}
      {moreMenuPos && (
        <ContextMenu
          x={moreMenuPos.x}
          y={moreMenuPos.y}
          entries={moreMenuEntries}
          onClose={() => setMoreMenuPos(null)}
        />
      )}

      {/* 章节右键菜单 */}
      {chapterMenu && (
        <ContextMenu
          x={chapterMenu.x}
          y={chapterMenu.y}
          header={chapterMenu.chapter.display_title}
          entries={buildChapterMenuEntries(chapterMenu.chapter)}
          onClose={() => setChapterMenu(null)}
        />
      )}

      {/* 输入类弹窗（译名 / 磁盘重命名） */}
      {promptAction && (
        <PromptDialog
          title={
            promptAction.kind === "rename_work"
              ? "磁盘目录重命名"
              : promptAction.kind === "translate_chapter"
                ? "编辑篇目译名"
                : "篇目磁盘重命名"
          }
          initialValue={
            promptAction.kind === "rename_work"
              ? promptAction.initial
              : promptAction.kind === "translate_chapter"
                ? (promptAction.chapter.translated_title ?? "")
                : promptAction.chapter.original_title
          }
          hint={
            promptAction.kind === "translate_chapter"
              ? `原名：${promptAction.chapter.original_title}（不动原始文件名）`
              : "将通过事务日志安全重命名本地磁盘文件/目录"
          }
          onSubmit={(val) => {
            const act = promptAction;
            setPromptAction(null);
            if (act.kind === "rename_work") {
              if (!val.trim()) return;
              void renameWorkOnDisk(work.id, val.trim())
                .then(() => {
                  onNotify("磁盘重命名完成");
                  void load();
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "重命名失败"),
                );
            } else if (act.kind === "translate_chapter") {
              void patchChapter(act.chapter.id, { translated_title: val })
                .then(() => void load())
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "保存失败"),
                );
            } else {
              if (!val.trim()) return;
              void renameChapterOnDisk(act.chapter.id, val.trim())
                .then(() => {
                  onNotify("篇目磁盘重命名完成");
                  void load();
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "重命名失败"),
                );
            }
          }}
          onCancel={() => setPromptAction(null)}
        />
      )}

      {/* 回收站二次确认弹窗 */}
      {confirmTrash && (
        <ConfirmDialog
          title={
            confirmTrash.kind === "work"
              ? "确认将整部作品移入回收站？"
              : "确认将此篇目移入回收站？"
          }
          description="本地磁盘对应文件/目录将移入 Windows 系统回收站（可从回收站恢复），并从书库索引移除。"
          detail={confirmTrash.path}
          confirmLabel="移入回收站"
          danger
          onConfirm={() => {
            const target = confirmTrash;
            setConfirmTrash(null);
            if (target.kind === "work") {
              void trashWork(work.id)
                .then(() => {
                  onNotify(`已将「${target.title}」移入系统回收站`);
                  onBack();
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "移入失败"),
                );
            } else {
              void trashChapter(target.chapter.id)
                .then(() => {
                  onNotify("已移入系统回收站");
                  if (chapters.length <= 1) {
                    onBack();
                  } else {
                    void load();
                  }
                })
                .catch((err) =>
                  onNotify(err instanceof Error ? err.message : "移入失败"),
                );
            }
          }}
          onCancel={() => setConfirmTrash(null)}
        />
      )}

      {/* 分类勾选弹窗 */}
      {categoryPickerOpen && (
        <CategoryPickerModal
          workId={work.id}
          workTitle={work.display_title}
          onSaved={() => {
            setCategoryPickerOpen(false);
            void load();
          }}
          onClose={() => setCategoryPickerOpen(false)}
        />
      )}

      {/* 个人清单勾选弹窗 */}
      {listPickerTarget && (
        <PersonalListPickerModal
          target={listPickerTarget}
          onSaved={() => {
            setListPickerTarget(null);
            void load();
          }}
          onClose={() => setListPickerTarget(null)}
        />
      )}

      {/* 移动篇目弹窗 */}
      {movingChapter && (
        <div
          onClick={() => setMovingChapter(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-on-surface">
              移动篇目至其他作品
            </h3>
            <p className="truncate text-xs text-on-surface-variant">
              篇目：{movingChapter.display_title}
            </p>
            <select
              value={targetWorkId}
              onChange={(e) => setTargetWorkId(Number(e.target.value))}
              className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface focus:outline-none"
            >
              {targetWorks.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.display_title} ({w.chapter_count}篇)
                </option>
              ))}
            </select>
            <div className="mt-1 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMovingChapter(null)}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant"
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
