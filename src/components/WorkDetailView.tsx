import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
} from "react";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  CheckCheck,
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
  Image as ImageIcon,
  LayoutGrid,
  List,
  ListChecks,
  ListPlus,
  MoreVertical,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
  Tag,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  addWorkTag,
  batchChapters,
  chapterCoverUrl,
  fetchCollections,
  fetchPersonalLists,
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
  reorderWorkChapters,
  reparseWorkMetadata,
  resetChapterCover,
  resetWorkChapterOrder,
  resetWorkCover,
  revealInExplorer,
  setChapterGoodDoujin,
  setWorkCoverFromChapter,
  setWorkReadState,
  trashChapter,
  trashWork,
  updateChapterProgress,
  uploadChapterCover,
  uploadChapterCoverFromPath,
  uploadWorkCover,
  uploadWorkCoverFromPath,
  workCoverUrl,
  type ChapterDisplayMode,
  type ChapterItem,
  type ChapterSortMode,
  type CollectionItem,
  type MarkFilterMode,
  type PersonalListSummary,
  type RandomPickRequest,
  type SortDirection,
  type TagItem,
  type TagNamespace,
  type WorkDetailResponse,
  type WorkSummary,
} from "../api/client";
import { useChapterGestures } from "../hooks/useChapterGestures";
import { useGridDensity } from "../hooks/useGridDensity";
import { computeChapterProgressUi } from "../reader/readingSession";
import { CategoryPickerModal } from "./CategoryPickerModal";
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import { MarqueeOverlay, useMarqueeSelection } from "./MarqueeSelection";
import { DiceIcon } from "./MihonIcons";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import { getPersonalListColor, getPersonalListIcon } from "./personalListTheme";

type ChapterViewMode = "grid" | "list";
type ChapterReadFilter = "all" | "unread" | "read";
type ChapterScopeFilter =
  | { kind: "all" }
  | { kind: "good_doujin" }
  | { kind: "flagged" }
  | { kind: "personal_list"; listId: number };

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

const DISPLAY_MODE_OPTIONS: Array<{ id: ChapterDisplayMode; label: string }> = [
  { id: "translated_only", label: "仅译名" },
  { id: "original_only", label: "仅原名" },
  { id: "translated_and_original", label: "译名 + 原名" },
  { id: "chapter_number", label: "篇目序号" },
];

const SORT_MODE_OPTIONS: Array<{ id: ChapterSortMode; label: string }> = [
  { id: "alphabet", label: "按名称" },
  { id: "import_date", label: "导入日期" },
  { id: "custom", label: "手动排序" },
];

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

function initialScopeFromMark(mark: MarkFilterMode): ChapterScopeFilter {
  if (mark === "good_doujin") return { kind: "good_doujin" };
  if (mark === "flagged") return { kind: "flagged" };
  return { kind: "all" };
}

function sortBadgeLabel(mode: ChapterSortMode, dir: SortDirection): string {
  if (mode === "custom") return "手动排序";
  const name = mode === "import_date" ? "导入日期" : "按名称";
  return `${name} ${dir === "desc" ? "↓" : "↑"}`;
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
  const [allPersonalLists, setAllPersonalLists] = useState<
    PersonalListSummary[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [chapterView, setChapterView] =
    useState<ChapterViewMode>(loadChapterView);
  const [scopeFilter, setScopeFilter] = useState<ChapterScopeFilter>(() =>
    initialScopeFromMark(initialMarkFilter),
  );
  const [readFilter, setReadFilter] = useState<ChapterReadFilter>("all");
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [metaExpanded, setMetaExpanded] = useState(false);

  // 译名编辑
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");

  // 标签添加与自动补全
  const [tagNs, setTagNs] = useState<TagNamespace>("custom");
  const [tagNsOpen, setTagNsOpen] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const [tagSuggestions, setTagSuggestions] = useState<TagItem[]>([]);
  const tagNsMenuRef = useRef<HTMLDivElement>(null);

  // 各种弹窗与右键菜单
  const [moreMenuPos, setMoreMenuPos] = useState<{
    x: number;
    y: number;
  } | null>(null);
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
    | { kind: "batch_chapters"; chapterIds: number[] }
    | null
  >(null);

  // 移动篇目弹窗（支持单篇与批量）、分类设置弹窗与清单弹窗
  const [movingChapterIds, setMovingChapterIds] = useState<number[] | null>(
    null,
  );
  const [movingTitle, setMovingTitle] = useState("");
  const [targetWorks, setTargetWorks] = useState<WorkSummary[]>([]);
  const [targetWorkId, setTargetWorkId] = useState<number>(0);
  const [moveSearch, setMoveSearch] = useState("");
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false);
  const [listPickerTarget, setListPickerTarget] = useState<
    | { kind: "work"; workId: number; title: string }
    | { kind: "chapter"; chapterId: number; title: string }
    | { kind: "batch_chapters"; chapterIds: number[]; title: string }
    | null
  >(null);

  // 封面直接上传与拖放高亮状态
  const [coverHoverTarget, setCoverHoverTarget] = useState<
    { kind: "work"; id: number } | { kind: "chapter"; id: number } | null
  >(null);
  const workCoverInputRef = useRef<HTMLInputElement>(null);
  const chapterCoverInputRef = useRef<HTMLInputElement>(null);
  const pendingUploadChapterIdRef = useRef<number | null>(null);

  const chapterScrollRef = useRef<HTMLDivElement>(null);
  const prefsPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setScopeFilter(initialScopeFromMark(initialMarkFilter));
    setReadFilter("all");
  }, [initialMarkFilter, workId]);

  useEffect(() => {
    if (!prefsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (prefsPopoverRef.current?.contains(e.target as Node)) return;
      setPrefsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPrefsOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [prefsOpen]);

  useEffect(() => {
    if (!tagNsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (tagNsMenuRef.current?.contains(e.target as Node)) return;
      setTagNsOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTagNsOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [tagNsOpen]);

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
      const [data, cols, pls] = await Promise.all([
        fetchWorkDetail(workId),
        fetchCollections(),
        fetchPersonalLists().catch(() => [] as PersonalListSummary[]),
      ]);
      setDetail(data);
      setCollections(cols);
      setAllPersonalLists(pls);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  // 监听来自 App.tsx 的 Tauri 原生文件拖放换封面事件
  useEffect(() => {
    const onHover = (ev: Event) => {
      const target = (
        ev as CustomEvent<{ kind: "work" | "chapter"; id: number } | null>
      ).detail;
      setCoverHoverTarget(target);
    };
    const onDropFile = (ev: Event) => {
      const info = (
        ev as CustomEvent<{
          kind: "work" | "chapter";
          id: number;
          filePath: string;
        }>
      ).detail;
      if (!info?.filePath) return;
      if (info.kind === "work" && info.id === workId) {
        void uploadWorkCoverFromPath(workId, info.filePath)
          .then(() => {
            onNotify("已更新作品主封面");
            void load();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "更换封面失败"),
          );
      } else if (info.kind === "chapter") {
        void uploadChapterCoverFromPath(info.id, info.filePath)
          .then(() => {
            onNotify("已更新篇目封面");
            void load();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "更换封面失败"),
          );
      }
    };
    window.addEventListener("mienna:cover-drag-hover", onHover);
    window.addEventListener("mienna:cover-drop-file", onDropFile);
    return () => {
      window.removeEventListener("mienna:cover-drag-hover", onHover);
      window.removeEventListener("mienna:cover-drop-file", onDropFile);
    };
  }, [workId, load, onNotify]);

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
    return detail.chapters.filter((c) => {
      if (scopeFilter.kind === "good_doujin" && !c.is_good_doujin) return false;
      if (scopeFilter.kind === "flagged" && !c.is_flagged) return false;
      if (
        scopeFilter.kind === "personal_list" &&
        !c.personal_lists.some((pl) => pl.id === scopeFilter.listId)
      ) {
        return false;
      }
      if (readFilter === "unread" && c.is_read) return false;
      if (readFilter === "read" && !c.is_read) return false;
      return true;
    });
  }, [detail, scopeFilter, readFilter]);

  const displayedChapterIds = useMemo(
    () => displayedChapters.map((c) => c.id),
    [displayedChapters],
  );

  const chapterMap = useMemo(() => {
    const map = new Map<number, ChapterItem>();
    for (const c of displayedChapters) map.set(c.id, c);
    return map;
  }, [displayedChapters]);

  const parseNumericId = useCallback((raw: string) => {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }, []);

  // 共享能力：Ctrl+滚轮网格密度缩放
  const { gridStyle, densityToast } = useGridDensity({
    scope: "work-detail",
    containerRef: chapterScrollRef,
    defaultWidth: 160,
    disabled: chapterView !== "grid",
  });

  // 共享能力：Windows 桌面式空白区框选多选
  const marquee = useMarqueeSelection<number>({
    containerRef: chapterScrollRef,
    orderedIds: displayedChapterIds,
    parseId: parseNumericId,
  });

  // 左右滑快捷操作回调（含乐观更新）
  const handleSwipeToggleRead = useCallback(
    (cid: number) => {
      const ch = chapterMap.get(cid);
      if (!ch) return;
      const nextRead = !ch.is_read;
      const targetPage = nextRead ? Math.max(0, ch.page_count - 1) : 0;
      void updateChapterProgress(cid, targetPage, { isRead: nextRead })
        .then(() => {
          onNotify(nextRead ? "已标为已读" : "已标为未读");
          void load();
        })
        .catch(() => {});
    },
    [chapterMap, load, onNotify],
  );

  const handleSwipeToggleGoodDoujin = useCallback(
    (cid: number) => {
      const ch = chapterMap.get(cid);
      if (!ch) return;
      const next = !ch.is_good_doujin;
      void setChapterGoodDoujin(cid, next)
        .then(() => {
          onNotify(next ? "已加入好本子" : "已移出好本子");
          void load();
        })
        .catch(() => {});
    },
    [chapterMap, load, onNotify],
  );

  const handleCommitChapterOrder = useCallback(
    (newOrderedIds: number[]) => {
      void reorderWorkChapters(workId, newOrderedIds)
        .then((updated) => {
          setDetail(updated);
          onNotify("已保存手动排序");
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "保存排序失败"),
        );
    },
    [workId, onNotify],
  );

  const handleSetWorkCoverFromChapter = useCallback(
    (chapterId: number) => {
      void setWorkCoverFromChapter(workId, chapterId)
        .then(() => {
          onNotify("已将此篇封面设为作品主封面");
          void load();
        })
        .catch((err) =>
          onNotify(err instanceof Error ? err.message : "设置主封面失败"),
        );
    },
    [workId, load, onNotify],
  );

  // 共享能力：篇目卡片三态零冲突指针状态机（短按阅读 / 左右横滑快捷标记 / 拖拽换位或拖至主封面替换）
  const gestures = useChapterGestures({
    containerRef: chapterScrollRef,
    orderedIds: displayedChapterIds,
    disabled: marquee.selectionMode,
    reorderEnabled: displayedChapters.length > 1,
    coverDropEnabled: true,
    onSwipeRight: handleSwipeToggleRead,
    onSwipeLeft: handleSwipeToggleGoodDoujin,
    onCommitOrder: handleCommitChapterOrder,
    onDropOnWorkCover: handleSetWorkCoverFromChapter,
  });

  // 拖拽重排时的实时预览列表
  const renderedChapters = useMemo(() => {
    if (!gestures.reorderState) return displayedChapters;
    const out: ChapterItem[] = [];
    for (const id of gestures.reorderState.previewIds) {
      const ch = chapterMap.get(id);
      if (ch) out.push(ch);
    }
    return out.length === displayedChapters.length ? out : displayedChapters;
  }, [gestures.reorderState, displayedChapters, chapterMap]);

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

  const handlePatchChapterPrefs = async (patch: {
    chapter_sort_mode?: ChapterSortMode;
    chapter_sort_dir?: SortDirection;
    chapter_display_mode?: ChapterDisplayMode;
    apply_chapter_prefs_to_all?: boolean;
  }) => {
    if (!detail) return;
    try {
      const updated = await patchWork(detail.work.id, patch);
      setDetail(updated);
      if (patch.apply_chapter_prefs_to_all) {
        onNotify("已将当前篇目排序与显示设为全部作品默认");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更新设置失败");
    }
  };

  const handleSelectSortOption = (mode: ChapterSortMode) => {
    if (!detail) return;
    const curMode = detail.work.chapter_sort_mode;
    const curDir = detail.work.chapter_sort_dir;
    if (mode === "custom") {
      void handlePatchChapterPrefs({
        chapter_sort_mode: "custom",
        chapter_sort_dir: "asc",
      });
      return;
    }
    if (curMode === mode) {
      void handlePatchChapterPrefs({
        chapter_sort_mode: mode,
        chapter_sort_dir: curDir === "asc" ? "desc" : "asc",
      });
    } else {
      void handlePatchChapterPrefs({
        chapter_sort_mode: mode,
        chapter_sort_dir: mode === "import_date" ? "desc" : "asc",
      });
    }
  };

  const handleResetAllPrefs = async () => {
    if (!detail) return;
    setScopeFilter({ kind: "all" });
    setReadFilter("all");
    try {
      const updated = await patchWork(detail.work.id, {
        chapter_sort_mode: "alphabet",
        chapter_sort_dir: "asc",
        chapter_display_mode: "translated_only",
      });
      setDetail(updated);
      onNotify("已恢复默认篇目设置");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "恢复默认失败");
    }
  };

  const handleResetCustomOrder = async () => {
    if (!detail) return;
    try {
      const updated = await resetWorkChapterOrder(detail.work.id);
      setDetail(updated);
      onNotify("已重置手动排序");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "重置排序失败");
    }
  };

  const handleUploadWorkCoverFile = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      onNotify("请选择图片文件作为封面");
      return;
    }
    try {
      await uploadWorkCover(workId, file);
      onNotify("已更新作品主封面");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更换封面失败");
    }
  };

  const handleUploadChapterCoverFile = async (
    chapterId: number,
    file: File,
  ) => {
    if (!file.type.startsWith("image/")) {
      onNotify("请选择图片文件作为封面");
      return;
    }
    try {
      await uploadChapterCover(chapterId, file);
      onNotify("已更新篇目封面");
      void load();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更换封面失败");
    }
  };

  const handleHtmlCoverDrop = (
    e: ReactDragEvent,
    target: { kind: "work"; id: number } | { kind: "chapter"; id: number },
  ) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file || !file.type.startsWith("image/")) return;
    e.preventDefault();
    e.stopPropagation();
    setCoverHoverTarget(null);
    if (target.kind === "work") {
      void handleUploadWorkCoverFile(file);
    } else {
      void handleUploadChapterCoverFile(target.id, file);
    }
  };

  const openMoveDialog = async (chapterIds: number[], title: string) => {
    setMovingChapterIds(chapterIds);
    setMovingTitle(title);
    setMoveSearch("");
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
    if (!movingChapterIds || movingChapterIds.length === 0 || !targetWorkId) {
      return;
    }
    try {
      await moveChaptersToWork(movingChapterIds, targetWorkId);
      setMovingChapterIds(null);
      marquee.clearSelection();
      onNotify(`已移动 ${movingChapterIds.length} 篇至目标作品`);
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
  const hasCustomOrder =
    work.chapter_sort_mode === "custom" ||
    chapters.some((c) => c.custom_order > 0);
  const hasActiveFilter = scopeFilter.kind !== "all" || readFilter !== "all";
  const hasCustomPrefs =
    work.chapter_sort_mode !== "alphabet" ||
    work.chapter_sort_dir !== "asc" ||
    work.chapter_display_mode !== "translated_only" ||
    hasActiveFilter;

  const selectedChapterList = displayedChapters.filter((c) =>
    marquee.selectedIds.has(c.id),
  );
  const allSelectedGoodDoujin =
    selectedChapterList.length > 0 &&
    selectedChapterList.every((c) => c.is_good_doujin);

  const renderChapterTitle = (
    ch: ChapterItem,
    index: number,
    layout: "grid" | "list",
  ) => {
    const mode = work.chapter_display_mode;
    const isRead = ch.is_read;
    const primaryClass = isRead ? "text-on-surface-variant" : "text-on-surface";

    if (mode === "chapter_number") {
      return (
        <div
          title={ch.display_title}
          className={
            layout === "grid"
              ? `mt-1.5 min-h-[42px] px-0.5 text-[11px] leading-[14px] ${primaryClass}`
              : `truncate text-sm font-medium ${primaryClass}`
          }
        >
          <span className="font-mono font-semibold">第 {index + 1} 篇</span>
          {layout === "grid" && (
            <span className="mt-0.5 block line-clamp-2 text-[10px] font-normal text-on-surface-variant/75">
              {ch.display_title}
            </span>
          )}
        </div>
      );
    }

    if (mode === "original_only") {
      return layout === "grid" ? (
        <h3
          title={ch.original_title}
          className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${primaryClass}`}
        >
          {ch.original_title}
        </h3>
      ) : (
        <span className={`truncate text-sm font-medium ${primaryClass}`}>
          {ch.original_title}
        </span>
      );
    }

    if (mode === "translated_and_original") {
      const hasDistinctOrig =
        Boolean(ch.translated_title) && ch.display_title !== ch.original_title;
      return layout === "grid" ? (
        <div className="mt-1.5 min-h-[42px] px-0.5" title={ch.display_title}>
          <h3
            className={`${hasDistinctOrig ? "line-clamp-2" : "line-clamp-3"} text-[11px] leading-[14px] font-medium ${primaryClass}`}
          >
            {ch.display_title}
          </h3>
          {hasDistinctOrig && (
            <div
              title={ch.original_title}
              className="mt-0.5 truncate text-[10px] leading-[13px] text-on-surface-variant/75"
            >
              {ch.original_title}
            </div>
          )}
        </div>
      ) : (
        <div className="min-w-0">
          <div className={`truncate text-sm font-medium ${primaryClass}`}>
            {ch.display_title}
          </div>
          {hasDistinctOrig && (
            <div className="truncate text-[11px] text-on-surface-variant/75">
              {ch.original_title}
            </div>
          )}
        </div>
      );
    }

    // 默认 translated_only
    return layout === "grid" ? (
      <h3
        title={ch.display_title}
        className={`mt-1.5 min-h-[42px] line-clamp-3 px-0.5 text-[11px] leading-[14px] font-medium ${primaryClass}`}
      >
        {ch.display_title}
      </h3>
    ) : (
      <span className={`truncate text-sm font-medium ${primaryClass}`}>
        {ch.display_title}
      </span>
    );
  };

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
      id: "upload_cover",
      label: "更换作品封面…",
      icon: ImageIcon,
      onSelect: () => workCoverInputRef.current?.click(),
    },
    {
      type: "item",
      id: "reset_cover",
      label: "还原默认封面",
      icon: RotateCcw,
      onSelect: () => {
        void resetWorkCover(work.id)
          .then(() => {
            onNotify("已还原默认封面");
            void load();
          })
          .catch((err) =>
            onNotify(err instanceof Error ? err.message : "还原失败"),
          );
      },
    },
    { type: "divider", id: "d0" },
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
      onSelect: () =>
        void revealInExplorer(fullWorkPath).catch((err) =>
          onNotify(err instanceof Error ? err.message : "无法打开文件夹"),
        ),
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
        id: "personal_list",
        label: "加入清单…",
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
        id: "set_work_cover",
        label: "设为作品主封面",
        icon: Star,
        onSelect: () => handleSetWorkCoverFromChapter(ch.id),
      },
      {
        type: "item",
        id: "upload_ch_cover",
        label: "更换篇目封面…",
        icon: ImageIcon,
        onSelect: () => {
          pendingUploadChapterIdRef.current = ch.id;
          chapterCoverInputRef.current?.click();
        },
      },
      {
        type: "item",
        id: "reset_ch_cover",
        label: "还原默认封面",
        icon: RotateCcw,
        onSelect: () => {
          void resetChapterCover(ch.id)
            .then(() => {
              onNotify("已还原篇目默认封面");
              void load();
            })
            .catch((err) =>
              onNotify(err instanceof Error ? err.message : "还原失败"),
            );
        },
      },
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
        onSelect: () => void openMoveDialog([ch.id], ch.display_title),
      },
      {
        type: "item",
        id: "reveal",
        label: "在资源管理器中显示",
        icon: FolderOpen,
        onSelect: () =>
          void revealInExplorer(chFullPath).catch((err) =>
            onNotify(err instanceof Error ? err.message : "无法打开文件夹"),
          ),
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

  const draggedChapter = gestures.reorderState
    ? chapterMap.get(gestures.reorderState.draggedId) ?? null
    : null;

  const isChapterDragging = Boolean(gestures.reorderState);
  const isChapterHoveringWorkCover = Boolean(
    gestures.reorderState?.hoveringWorkCover,
  );
  const isWorkCoverHover =
    (coverHoverTarget?.kind === "work" && coverHoverTarget.id === work.id) ||
    isChapterHoveringWorkCover;
  const readProgressPercent =
    work.chapter_count > 0
      ? Math.round((work.read_chapter_count / work.chapter_count) * 100)
      : 0;
  const showRelPathSubtitle =
    work.rel_path &&
    work.rel_path !== work.display_title &&
    work.rel_path !== work.original_title;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 隐藏文件选择器：封面直接替换 */}
      <input
        ref={workCoverInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void handleUploadWorkCoverFile(f);
        }}
      />
      <input
        ref={chapterCoverInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          const cid = pendingUploadChapterIdRef.current;
          e.target.value = "";
          if (f && cid !== null) void handleUploadChapterCoverFile(cid, f);
        }}
      />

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
          {/* 篇目排序 / 显示 / 筛选面板（对齐 Mihon ChapterSettingsDialog） */}
          <div ref={prefsPopoverRef} className="relative">
            <button
              type="button"
              onClick={() => setPrefsOpen((v) => !v)}
              title="篇目显示、排序与筛选"
              className={`relative flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors ${
                prefsOpen || hasCustomPrefs
                  ? "bg-secondary-container text-on-secondary-container"
                  : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>{sortBadgeLabel(work.chapter_sort_mode, work.chapter_sort_dir)}</span>
              {hasActiveFilter && (
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </button>

            {prefsOpen && (
              <div className="absolute top-10 right-0 z-40 flex w-[288px] flex-col divide-y divide-outline-variant/30 rounded-2xl border border-outline-variant/50 bg-surface-container-high/98 text-xs shadow-2xl ring-1 ring-outline-variant/20 backdrop-blur-md">
                {/* 排序方式 */}
                <div className="flex flex-col gap-1.5 p-3">
                  <div className="flex items-center justify-between px-1 text-[11px] font-medium text-on-surface-variant">
                    <span>排序方式</span>
                    {hasCustomOrder && (
                      <button
                        type="button"
                        onClick={() => void handleResetCustomOrder()}
                        className="cursor-pointer text-[11px] text-primary hover:underline"
                      >
                        重置手动顺序
                      </button>
                    )}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {SORT_MODE_OPTIONS.map((opt) => {
                      const active = work.chapter_sort_mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => handleSelectSortOption(opt.id)}
                          className={`flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 font-medium transition-colors ${
                            active
                              ? "bg-secondary-container text-on-secondary-container"
                              : "text-on-surface hover:bg-surface-container-highest/80"
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active && (
                            <span className="flex items-center gap-1 text-[11px] opacity-90">
                              {opt.id === "custom" ? (
                                <Check className="h-3.5 w-3.5" />
                              ) : work.chapter_sort_dir === "desc" ? (
                                <>
                                  降序
                                  <ArrowDown className="h-3.5 w-3.5" />
                                </>
                              ) : (
                                <>
                                  升序
                                  <ArrowUp className="h-3.5 w-3.5" />
                                </>
                              )}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 标题显示 */}
                <div className="flex flex-col gap-2 p-3">
                  <span className="px-1 text-[11px] font-medium text-on-surface-variant">
                    标题显示
                  </span>
                  <div className="grid grid-cols-2 gap-1 rounded-xl bg-surface-container/75 p-1">
                    {DISPLAY_MODE_OPTIONS.map((opt) => {
                      const active = work.chapter_display_mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() =>
                            void handlePatchChapterPrefs({
                              chapter_display_mode: opt.id,
                            })
                          }
                          className={`flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                            active
                              ? "bg-secondary-container text-on-secondary-container"
                              : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                          }`}
                        >
                          <span>{opt.label}</span>
                          {active && <Check className="h-3 w-3 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* 筛选：状态 + 清单 */}
                <div className="flex flex-col gap-2.5 p-3">
                  <div className="flex flex-col gap-1.5">
                    <span className="px-1 text-[11px] font-medium text-on-surface-variant">
                      阅读状态
                    </span>
                    <div className="grid grid-cols-3 gap-0.5 rounded-full bg-surface-container/75 p-0.5">
                      {(
                        [
                          { id: "all", label: "全部" },
                          { id: "unread", label: "未读" },
                          { id: "read", label: "已读" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setReadFilter(opt.id)}
                          className={`cursor-pointer rounded-full py-1 text-[11px] font-medium transition-colors ${
                            readFilter === opt.id
                              ? "bg-secondary-container text-on-secondary-container"
                              : "text-on-surface-variant hover:text-on-surface"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="px-1 text-[11px] font-medium text-on-surface-variant">
                      清单范围
                    </span>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        onClick={() => setScopeFilter({ kind: "all" })}
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          scopeFilter.kind === "all"
                            ? "bg-secondary-container text-on-secondary-container"
                            : "bg-surface-container/80 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                        }`}
                      >
                        全部
                      </button>
                      <button
                        type="button"
                        onClick={() => setScopeFilter({ kind: "good_doujin" })}
                        className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          scopeFilter.kind === "good_doujin"
                            ? "bg-secondary-container text-on-secondary-container"
                            : "bg-surface-container/80 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                        }`}
                      >
                        <Heart
                          className="h-3 w-3 text-good-doujin"
                          fill="currentColor"
                        />
                        好本子
                      </button>
                      {allPersonalLists.map((pl) => {
                        const active =
                          scopeFilter.kind === "personal_list" &&
                          scopeFilter.listId === pl.id;
                        const color = getPersonalListColor(pl.color_key);
                        const Icon = getPersonalListIcon(pl.icon_key);
                        return (
                          <button
                            key={pl.id}
                            type="button"
                            onClick={() =>
                              setScopeFilter(
                                active
                                  ? { kind: "all" }
                                  : { kind: "personal_list", listId: pl.id },
                              )
                            }
                            className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                              active
                                ? "bg-secondary-container text-on-secondary-container"
                                : "bg-surface-container/80 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                            }`}
                          >
                            <Icon className={`h-3 w-3 ${color.textClass}`} />
                            <span>{pl.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* 底部操作 */}
                <div className="flex items-center justify-between px-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => void handleResetAllPrefs()}
                    className="cursor-pointer rounded-full px-2.5 py-1 text-[11px] text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                  >
                    恢复默认
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handlePatchChapterPrefs({
                        apply_chapter_prefs_to_all: true,
                      })
                    }
                    className="cursor-pointer rounded-full bg-surface-container px-3 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-surface-container-highest"
                  >
                    设为全局默认
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 快捷网格 / 列表切换 */}
          <div className="flex items-center rounded-full bg-surface-container p-0.5">
            <button
              type="button"
              onClick={() => updateChapterView("grid")}
              title="封面网格"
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
              title="列表视图"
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
              setMoreMenuPos({ x: rect.right - 196, y: rect.bottom + 6 });
            }}
            title="更多作品操作"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            <MoreVertical className="h-4 w-4" />
          </button>
        </div>
      </header>

      {/* 主体区：宽屏 ≥1024px 左信息栏 + 右独立滚动篇目画廊；窄屏自然纵向堆叠 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        {/* 左侧信息栏 */}
        <aside className="relative shrink-0 lg:w-[272px] lg:overflow-y-auto lg:border-r lg:border-outline-variant/40 xl:w-[288px]">
          {/* 模糊封面氛围底图 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-56 overflow-hidden"
          >
            <img
              src={workCoverUrl(work.id, work.cover_version)}
              alt=""
              draggable={false}
              className="h-full w-full scale-110 object-cover opacity-20 blur-2xl"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-background/45 via-background/82 to-background" />
          </div>

          <div className="relative z-10 flex flex-col gap-4 p-5">
            <div className="flex flex-col gap-4 sm:max-lg:flex-row lg:flex-col">
              {/* 主封面（支持悬停更换/还原 + 拖入本地图片或直接拖拽右侧篇目卡片到此平替主封面） */}
              <div
                data-cover-drop-work={work.id}
                onDragOver={(e) => {
                  e.preventDefault();
                  setCoverHoverTarget({ kind: "work", id: work.id });
                }}
                onDragLeave={() => setCoverHoverTarget(null)}
                onDrop={(e) =>
                  handleHtmlCoverDrop(e, { kind: "work", id: work.id })
                }
                className={`group relative aspect-[2/3] w-36 shrink-0 overflow-hidden rounded-xl shadow-lg ring-1 ring-outline-variant/30 transition-all lg:mx-auto lg:w-full lg:max-w-[204px] ${
                  isWorkCoverHover
                    ? "scale-[1.02] ring-2 ring-primary ring-offset-2 ring-offset-background"
                    : isChapterDragging
                      ? "ring-2 ring-primary/55 ring-offset-2 ring-offset-background"
                      : ""
                }`}
              >
                <CoverImage
                  src={workCoverUrl(work.id, work.cover_version)}
                  alt={work.display_title}
                  eager
                  className="h-full w-full"
                />

                {isWorkCoverHover ? (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-surface-container-lowest/82 px-3 text-center text-xs font-semibold text-primary backdrop-blur-xs">
                    <ImageIcon className="h-5 w-5" />
                    <span>
                      {isChapterHoveringWorkCover
                        ? "松手设为作品主封面"
                        : "松手替换主封面"}
                    </span>
                  </div>
                ) : isChapterDragging ? (
                  <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-center justify-center gap-1 rounded-lg bg-cover-badge-bg/92 px-2 py-1.5 text-[11px] font-medium text-primary backdrop-blur-xs">
                    <ImageIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>拖到此处设为主封面</span>
                  </div>
                ) : (
                  <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-cover-badge-bg/90 px-1.5 py-1.5 opacity-0 backdrop-blur-xs transition-opacity group-hover:opacity-100">
                    <button
                      type="button"
                      onClick={() => workCoverInputRef.current?.click()}
                      className="flex cursor-pointer items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-cover-badge-fg hover:bg-surface-container-high/40"
                    >
                      <ImageIcon className="h-3 w-3" />
                      换封面
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void resetWorkCover(work.id)
                          .then(() => {
                            onNotify("已还原默认封面");
                            void load();
                          })
                          .catch(() => {});
                      }}
                      title="还原默认封面"
                      className="flex cursor-pointer items-center justify-center rounded p-1 text-cover-badge-fg/80 hover:bg-surface-container-high/40 hover:text-cover-badge-fg"
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex min-w-0 flex-1 flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  {editingTitle ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter")
                            void handleSaveTranslatedTitle();
                          if (e.key === "Escape") setEditingTitle(false);
                        }}
                        placeholder="输入中文译名（留空则回退原名）"
                        autoFocus
                        className="h-8 min-w-0 flex-1 rounded-xl bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveTranslatedTitle()}
                        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-on-primary"
                      >
                        <Check className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingTitle(false)}
                        className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-start justify-between gap-1.5">
                      <h1 className="min-w-0 break-words text-base leading-snug font-semibold text-on-surface select-text">
                        {work.display_title}
                      </h1>
                      <button
                        type="button"
                        onClick={() => {
                          setTitleDraft(work.translated_title ?? "");
                          setEditingTitle(true);
                        }}
                        title="编辑中文译名"
                        className="mt-0.5 shrink-0 cursor-pointer rounded-full p-1 text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}

                  {work.translated_title &&
                    work.translated_title !== work.original_title && (
                      <p className="break-words text-xs text-on-surface-variant select-text">
                        {work.original_title}
                      </p>
                    )}

                  <div className="flex items-center justify-between gap-2 text-xs text-on-surface-variant">
                    <span className="font-mono whitespace-nowrap">
                      {work.read_chapter_count} / {work.chapter_count} 篇已读
                    </span>
                    <div className="flex items-center gap-2">
                      {work.good_doujin_count > 0 && (
                        <span className="flex items-center gap-0.5 font-mono text-good-doujin">
                          <Heart className="h-3 w-3" fill="currentColor" />
                          {work.good_doujin_count}
                        </span>
                      )}
                      {work.flagged_count > 0 && (
                        <span className="flex items-center gap-0.5 font-mono text-flag">
                          <Flag className="h-3 w-3" fill="currentColor" />
                          {work.flagged_count}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 极简作品阅读进度条 */}
                  <div className="h-1 w-full overflow-hidden rounded-full bg-surface-container-highest">
                    <div
                      className={`h-full rounded-full transition-all ${
                        isFinished ? "bg-tertiary" : "bg-primary"
                      }`}
                      style={{ width: `${readProgressPercent}%` }}
                    />
                  </div>

                  {showRelPathSubtitle && (
                    <div
                      title={work.rel_path}
                      className="truncate font-mono text-[11px] text-on-surface-variant/65 select-text"
                    >
                      {work.rel_path}
                    </div>
                  )}
                </div>

                {/* 主按钮与次操作组（严格防换行挤压） */}
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onOpenReader(work.resume_chapter_id, undefined, {
                        anchor_work_id: work.id,
                      })
                    }
                    className="flex h-9.5 w-full cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-4 text-xs font-semibold text-on-primary transition-opacity hover:opacity-90"
                  >
                    <Play className="h-3.5 w-3.5 shrink-0" fill="currentColor" />
                    <span>{work.last_opened_at ? "继续阅读" : "开始阅读"}</span>
                  </button>

                  <div
                    className={`grid gap-1.5 ${
                      chapters.length > 1 ? "grid-cols-3" : "grid-cols-2"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setCategoryPickerOpen(true)}
                      title="设置书架分类"
                      className={`flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2 text-xs font-medium transition-colors ${
                        collection_ids.length > 0
                          ? "bg-secondary-container text-on-secondary-container"
                          : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <Tag className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">
                        {collection_ids.length > 0
                          ? `分类 ${collection_ids.length}`
                          : "分类"}
                      </span>
                    </button>

                    {(() => {
                      const plCount = work_personal_lists.length;
                      const firstPl =
                        plCount === 1 ? work_personal_lists[0] : null;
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
                          title={
                            firstPl
                              ? `已加入「${firstPl.name}」`
                              : "加入或管理清单"
                          }
                          className={`flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl px-2 text-xs font-medium transition-colors ${
                            plCount > 0
                              ? "bg-secondary-container text-on-secondary-container"
                              : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                          }`}
                        >
                          <FirstIcon
                            className={`h-3.5 w-3.5 shrink-0 ${firstColor ? firstColor.textClass : ""}`}
                          />
                          <span className="truncate">
                            {plCount > 0 ? `清单 ${plCount}` : "清单"}
                          </span>
                        </button>
                      );
                    })()}

                    {chapters.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          onRandomPick({ pool: "in_work", work_id: work.id })
                        }
                        title="在本合集内随机抽取一篇开看"
                        className="flex h-8 min-w-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-xl bg-surface-container-high px-2 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
                      >
                        <DiceIcon className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">随机</span>
                      </button>
                    )}
                  </div>

                  {work_personal_lists.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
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

            {/* 折叠标签与分类区块 */}
            <div className="border-t border-outline-variant/35 pt-3">
              <button
                type="button"
                onClick={() => setMetaExpanded((v) => !v)}
                className="flex w-full cursor-pointer items-center justify-between rounded-xl px-2 py-1.5 text-xs text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
              >
                <span className="flex items-center gap-1.5 font-medium">
                  <Tag className="h-3.5 w-3.5" />
                  标签与分类{tags.length > 0 ? ` (${tags.length})` : ""}
                </span>
                {metaExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
              </button>

              {metaExpanded && (
                <div className="mt-2 flex flex-col gap-2.5 rounded-xl border border-outline-variant/40 bg-surface-container-low p-3">
                  {tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {tags.map((tag) => (
                        <span
                          key={tag.id}
                          className="inline-flex items-center gap-1 rounded-full bg-surface-container-high px-2.5 py-0.5 text-[11px]"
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
                  )}

                  <div className="relative flex items-center gap-1.5">
                    {/* 自定义 M3 命名空间下拉（替代原生 Windows <select>） */}
                    <div ref={tagNsMenuRef} className="relative shrink-0">
                      <button
                        type="button"
                        onClick={() => setTagNsOpen((v) => !v)}
                        className="flex h-7 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full bg-surface-container-high px-2.5 text-[11px] font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
                      >
                        <span>{NAMESPACE_LABELS[tagNs]}</span>
                        <ChevronDown className="h-3 w-3 opacity-70" />
                      </button>

                      {tagNsOpen && (
                        <div className="absolute top-8 left-0 z-30 min-w-24 overflow-hidden rounded-xl border border-outline-variant/50 bg-surface-container-high p-1 shadow-xl">
                          {(Object.keys(NAMESPACE_LABELS) as TagNamespace[]).map(
                            (ns) => {
                              const active = tagNs === ns;
                              return (
                                <button
                                  key={ns}
                                  type="button"
                                  onClick={() => {
                                    setTagNs(ns);
                                    setTagNsOpen(false);
                                  }}
                                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11px] transition-colors ${
                                    active
                                      ? "bg-secondary-container font-medium text-on-secondary-container"
                                      : "text-on-surface hover:bg-surface-container-highest"
                                  }`}
                                >
                                  <span>{NAMESPACE_LABELS[ns]}</span>
                                  {active && <Check className="h-3 w-3" />}
                                </button>
                              );
                            },
                          )}
                        </div>
                      )}
                    </div>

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
                      placeholder="添加标签"
                      className="h-7 min-w-0 flex-1 rounded-full bg-surface-container-high px-2.5 text-[11px] text-on-surface placeholder:text-on-surface-variant/60 focus:bg-surface-container-highest focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleAddTag()}
                      title="添加标签"
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface transition-colors hover:bg-surface-container-highest"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>

                    {tagSuggestions.length > 0 && (
                      <div className="absolute top-9 left-0 z-20 flex max-h-36 w-full flex-col overflow-y-auto rounded-xl border border-outline-variant/60 bg-surface-container-high p-1 shadow-xl">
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

                  {collections.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 border-t border-outline-variant/35 pt-2">
                      {collections
                        .filter((col) => collection_ids.includes(col.id))
                        .map((col) => (
                          <span
                            key={col.id}
                            className="rounded-full bg-secondary-container px-2.5 py-0.5 text-[11px] font-medium text-on-secondary-container"
                          >
                            {col.name}
                          </span>
                        ))}
                      <button
                        type="button"
                        onClick={() => setCategoryPickerOpen(true)}
                        className="cursor-pointer rounded-full bg-surface-container-high px-2.5 py-0.5 text-[11px] text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                      >
                        编辑分类
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </aside>

        {/* 右侧篇目主画廊区（宽屏独立滚动 + 空白区框选 + Ctrl+滚轮密度 + 零冲突滑动/拖拽） */}
        <section
          ref={chapterScrollRef}
          onPointerDown={marquee.onContainerPointerDown}
          className="relative flex min-h-0 flex-1 flex-col gap-3.5 p-5 lg:overflow-y-auto"
        >
          {/* 筛选激活提示条 */}
          {hasActiveFilter && (
            <div
              data-no-marquee="true"
              className="flex shrink-0 items-center justify-between rounded-xl bg-surface-container px-4 py-2 text-xs"
            >
              <span className="text-on-surface-variant">
                当前筛选显示 {displayedChapters.length} / {chapters.length} 篇
              </span>
              <button
                type="button"
                onClick={() => {
                  setScopeFilter({ kind: "all" });
                  setReadFilter("all");
                }}
                className="cursor-pointer rounded-full bg-surface-container-high px-3 py-1 font-medium text-primary hover:bg-surface-container-highest"
              >
                查看全部 {chapters.length} 篇
              </button>
            </div>
          )}

          {renderedChapters.length === 0 ? (
            <div className="flex h-56 shrink-0 items-center justify-center text-xs text-on-surface-variant">
              当前筛选下暂无篇目
            </div>
          ) : chapterView === "grid" ? (
            <div className="grid shrink-0 gap-3" style={gridStyle}>
              {renderedChapters.map((ch, idx) => {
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
                  !marquee.selectionMode &&
                  (ch.is_read ||
                    ch.is_good_doujin ||
                    visibleListBadges.length > 0 ||
                    showFallbackFlag);

                const isSelected = marquee.selectedIds.has(ch.id);
                const swipe =
                  gestures.swipeState?.id === ch.id
                    ? gestures.swipeState
                    : null;
                const isDragged = gestures.reorderState?.draggedId === ch.id;
                const isChCoverHover =
                  coverHoverTarget?.kind === "chapter" &&
                  coverHoverTarget.id === ch.id;

                return (
                  <article
                    key={ch.id}
                    draggable={false}
                    data-selectable-card="true"
                    data-selectable-id={ch.id}
                    data-chapter-card-id={ch.id}
                    data-cover-drop-chapter={ch.id}
                    onPointerDown={gestures.createCardPointerDown(ch.id)}
                    onDragStart={(e) => e.preventDefault()}
                    onDragOver={(e) => {
                      if (e.dataTransfer?.types?.includes("Files")) {
                        e.preventDefault();
                        setCoverHoverTarget({ kind: "chapter", id: ch.id });
                      }
                    }}
                    onDragLeave={() => setCoverHoverTarget(null)}
                    onDrop={(e) =>
                      handleHtmlCoverDrop(e, { kind: "chapter", id: ch.id })
                    }
                    onClick={(e) => {
                      if (gestures.shouldSuppressClick()) return;
                      if (marquee.handleItemClick(e, ch.id)) return;
                      onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page, {
                        anchor_work_id: work.id,
                      });
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setChapterMenu({
                        x: e.clientX,
                        y: e.clientY,
                        chapter: ch,
                      });
                    }}
                    className={`group relative flex cursor-pointer flex-col rounded transition-shadow select-none ${
                      isDragged
                        ? "scale-[0.97] opacity-35 ring-2 ring-primary/60"
                        : isSelected
                          ? "ring-2 ring-primary ring-offset-2 ring-offset-background"
                          : isChCoverHover
                            ? "ring-2 ring-primary"
                            : ""
                    }`}
                  >
                    <div className="relative aspect-[2/3] w-full overflow-hidden rounded bg-surface-container">
                      {/* 左右滑底层语义反馈轨 */}
                      {swipe && swipe.dx !== 0 && (
                        <div
                          className={`absolute inset-0 flex items-center px-3 text-xs font-medium ${
                            swipe.dx > 0
                              ? swipe.armed === "read"
                                ? "justify-start bg-tertiary text-on-tertiary"
                                : "justify-start bg-tertiary/20 text-tertiary"
                              : swipe.armed === "good_doujin"
                                ? "justify-end bg-good-doujin text-on-primary"
                                : "justify-end bg-good-doujin/20 text-good-doujin"
                          }`}
                        >
                          {swipe.dx > 0 ? (
                            <span className="flex flex-col items-center gap-1">
                              {ch.is_read ? (
                                <Circle className="h-5 w-5" />
                              ) : (
                                <CheckCircle2 className="h-5 w-5" />
                              )}
                              <span className="text-[10px]">
                                {ch.is_read ? "标未读" : "标已读"}
                              </span>
                            </span>
                          ) : (
                            <span className="flex flex-col items-center gap-1">
                              <Heart
                                className="h-5 w-5"
                                fill={ch.is_good_doujin ? "none" : "currentColor"}
                              />
                              <span className="text-[10px]">
                                {ch.is_good_doujin ? "移出" : "好本子"}
                              </span>
                            </span>
                          )}
                        </div>
                      )}

                      <div
                        className="relative h-full w-full"
                        style={
                          swipe
                            ? {
                                transform: `translateX(${swipe.dx}px)`,
                              }
                            : {
                                transition: "transform 160ms ease-out",
                              }
                        }
                      >
                        <CoverImage
                          src={chapterCoverUrl(ch.id, ch.cover_version)}
                          alt={ch.display_title}
                          eager={idx < 30}
                          className={`h-full w-full transition-transform duration-300 group-hover:scale-[1.03] ${
                            ch.is_read ? "opacity-55" : ""
                          }`}
                        />

                        {isChCoverHover && (
                          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-surface-container-lowest/80 text-[11px] font-medium text-primary backdrop-blur-xs">
                            <ImageIcon className="h-4 w-4" />
                            <span>替换封面</span>
                          </div>
                        )}

                        {/* 多选勾选角标 */}
                        {marquee.selectionMode && (
                          <div
                            className={`absolute top-1.5 left-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition-colors ${
                              isSelected
                                ? "border-primary bg-primary text-on-primary"
                                : "border-cover-badge-fg/70 bg-cover-badge-bg/80"
                            }`}
                          >
                            {isSelected && (
                              <Check className="h-3 w-3" strokeWidth={3} />
                            )}
                          </div>
                        )}

                        {/* 左上角合体状态徽标 */}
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
                                <span
                                  key={pl.id}
                                  title={pl.name}
                                  className="flex"
                                >
                                  <Icon
                                    className={`h-3 w-3 ${color.textClass}`}
                                  />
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
                    </div>

                    {renderChapterTitle(ch, idx, "grid")}
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="flex shrink-0 flex-col divide-y divide-outline-variant/35 overflow-hidden rounded-xl border border-outline-variant/45 bg-surface-container-low">
              {renderedChapters.map((ch, idx) => {
                const prog = computeChapterProgressUi(
                  ch.read_page,
                  ch.page_count,
                  ch.is_read,
                  Boolean(ch.last_read_at),
                );
                const isSelected = marquee.selectedIds.has(ch.id);
                const swipe =
                  gestures.swipeState?.id === ch.id
                    ? gestures.swipeState
                    : null;
                const isDragged = gestures.reorderState?.draggedId === ch.id;

                return (
                  <div
                    key={ch.id}
                    draggable={false}
                    data-selectable-card="true"
                    data-selectable-id={ch.id}
                    data-chapter-card-id={ch.id}
                    data-cover-drop-chapter={ch.id}
                    onPointerDown={gestures.createCardPointerDown(ch.id)}
                    onDragStart={(e) => e.preventDefault()}
                    onDragOver={(e) => {
                      if (e.dataTransfer?.types?.includes("Files")) {
                        e.preventDefault();
                        setCoverHoverTarget({ kind: "chapter", id: ch.id });
                      }
                    }}
                    onDragLeave={() => setCoverHoverTarget(null)}
                    onDrop={(e) =>
                      handleHtmlCoverDrop(e, { kind: "chapter", id: ch.id })
                    }
                    onClick={(e) => {
                      if (gestures.shouldSuppressClick()) return;
                      if (marquee.handleItemClick(e, ch.id)) return;
                      onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page, {
                        anchor_work_id: work.id,
                      });
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setChapterMenu({
                        x: e.clientX,
                        y: e.clientY,
                        chapter: ch,
                      });
                    }}
                    className={`relative shrink-0 overflow-hidden select-none ${
                      isDragged ? "opacity-40" : ""
                    }`}
                  >
                    {swipe && swipe.dx !== 0 && (
                      <div
                        className={`absolute inset-0 flex items-center px-5 text-xs font-medium ${
                          swipe.dx > 0
                            ? swipe.armed === "read"
                              ? "justify-start bg-tertiary text-on-tertiary"
                              : "justify-start bg-tertiary/20 text-tertiary"
                            : swipe.armed === "good_doujin"
                              ? "justify-end bg-good-doujin text-on-primary"
                              : "justify-end bg-good-doujin/20 text-good-doujin"
                        }`}
                      >
                        {swipe.dx > 0 ? (
                          <span className="flex items-center gap-1.5">
                            {ch.is_read ? (
                              <Circle className="h-4 w-4" />
                            ) : (
                              <CheckCircle2 className="h-4 w-4" />
                            )}
                            {ch.is_read ? "标为未读" : "标为已读"}
                          </span>
                        ) : (
                          <span className="flex items-center gap-1.5">
                            <Heart
                              className="h-4 w-4"
                              fill={ch.is_good_doujin ? "none" : "currentColor"}
                            />
                            {ch.is_good_doujin ? "移出好本子" : "加入好本子"}
                          </span>
                        )}
                      </div>
                    )}

                    <div
                      style={
                        swipe
                          ? { transform: `translateX(${swipe.dx}px)` }
                          : { transition: "transform 160ms ease-out" }
                      }
                      className={`group flex cursor-pointer items-center gap-3.5 px-4 py-2.5 transition-colors ${
                        isSelected
                          ? "bg-secondary-container/65"
                          : "bg-surface-container-low hover:bg-surface-container-high"
                      }`}
                    >
                      {marquee.selectionMode && (
                        <span
                          className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                            isSelected
                              ? "border-primary bg-primary text-on-primary"
                              : "border-outline-variant"
                          }`}
                        >
                          {isSelected && (
                            <Check className="h-2.5 w-2.5" strokeWidth={3} />
                          )}
                        </span>
                      )}

                      <CoverImage
                        src={chapterCoverUrl(ch.id, ch.cover_version)}
                        alt={ch.display_title}
                        eager={idx < 24}
                        className={`h-14 w-10 shrink-0 rounded ${
                          ch.is_read ? "opacity-55" : ""
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <div className="min-w-0 flex-1">
                            {renderChapterTitle(ch, idx, "list")}
                          </div>
                          {ch.is_good_doujin && (
                            <Heart
                              className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                              fill="currentColor"
                            />
                          )}
                          {ch.personal_lists.slice(0, 2).map((pl) => {
                            const Icon = getPersonalListIcon(pl.icon_key);
                            const color = getPersonalListColor(pl.color_key);
                            return (
                              <span key={pl.id} title={pl.name}>
                                <Icon className={`h-3.5 w-3.5 ${color.textClass}`} />
                              </span>
                            );
                          })}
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
                            void setChapterGoodDoujin(
                              ch.id,
                              !ch.is_good_doujin,
                            )
                              .then(() => void load())
                              .catch(() => {});
                          }}
                          title={
                            ch.is_good_doujin ? "移出好本子" : "标为好本子"
                          }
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
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* 框选矩形遮罩 */}
      <MarqueeOverlay rect={marquee.marqueeRect} />

      {/* 拖拽浮起预览卡 */}
      {gestures.reorderState && draggedChapter && (
        <div
          aria-hidden="true"
          className={`pointer-events-none fixed z-50 w-32 overflow-hidden rounded-xl bg-surface-container-high p-1.5 shadow-2xl ring-2 transition-transform ${
            gestures.reorderState.hoveringWorkCover
              ? "scale-105 ring-primary"
              : "scale-100 ring-primary/80"
          }`}
          style={{
            left: `${gestures.reorderState.pointerX - 64}px`,
            top: `${gestures.reorderState.pointerY - 88}px`,
          }}
        >
          <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg">
            <CoverImage
              src={chapterCoverUrl(
                draggedChapter.id,
                draggedChapter.cover_version,
              )}
              alt={draggedChapter.display_title}
              eager
              className="h-full w-full"
            />
            {gestures.reorderState.hoveringWorkCover && (
              <div className="absolute inset-x-0 bottom-0 bg-primary px-1.5 py-1 text-center text-[10px] font-semibold text-on-primary">
                设为主封面
              </div>
            )}
          </div>
          <div className="mt-1 truncate px-0.5 text-[10px] font-medium text-on-surface">
            {draggedChapter.display_title}
          </div>
        </div>
      )}

      {/* Ctrl+滚轮 密度缩放轻提示 */}
      {densityToast && (
        <div className="pointer-events-none fixed right-6 bottom-6 z-50 rounded-full bg-surface-container-highest/95 px-3.5 py-1.5 font-mono text-xs text-on-surface shadow-lg">
          {densityToast}
        </div>
      )}

      {/* 多选底部悬浮批量操作条 */}
      {marquee.selectionMode && (
        <div
          data-no-marquee="true"
          className="fixed bottom-5 left-1/2 z-40 flex max-w-[94vw] -translate-x-1/2 flex-wrap items-center gap-1.5 rounded-full border border-outline-variant/60 bg-surface-container-high/96 px-3 py-2 text-xs shadow-2xl backdrop-blur-md"
        >
          <span className="px-2 font-mono font-semibold text-primary">
            已选 {marquee.selectedCount} 篇
          </span>
          <button
            type="button"
            onClick={marquee.selectAll}
            className="cursor-pointer rounded-full px-2.5 py-1 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            全选
          </button>
          <button
            type="button"
            onClick={marquee.invertSelection}
            className="cursor-pointer rounded-full px-2.5 py-1 text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            反选
          </button>

          <div className="mx-0.5 h-4 w-px bg-outline-variant/50" />

          <button
            type="button"
            onClick={() => {
              const ids = Array.from(marquee.selectedIds);
              void batchChapters({
                chapter_ids: ids,
                action: "set_good_doujin",
                active: !allSelectedGoodDoujin,
              })
                .then(() => {
                  onNotify(
                    allSelectedGoodDoujin
                      ? `已将 ${ids.length} 篇移出好本子`
                      : `已将 ${ids.length} 篇加入好本子`,
                  );
                  marquee.clearSelection();
                  void load();
                })
                .catch(() => {});
            }}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-good-doujin hover:bg-surface-container-highest"
          >
            <Heart
              className="h-3.5 w-3.5"
              fill={allSelectedGoodDoujin ? "none" : "currentColor"}
            />
            {allSelectedGoodDoujin ? "移出好本子" : "好本子"}
          </button>

          <button
            type="button"
            onClick={() =>
              setListPickerTarget({
                kind: "batch_chapters",
                chapterIds: Array.from(marquee.selectedIds),
                title: `已选 ${marquee.selectedCount} 篇`,
              })
            }
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-on-surface hover:bg-surface-container-highest"
          >
            <ListPlus className="h-3.5 w-3.5" />
            加入清单
          </button>

          <button
            type="button"
            onClick={() => {
              const ids = Array.from(marquee.selectedIds);
              void batchChapters({
                chapter_ids: ids,
                action: "set_read_state",
                is_read: true,
              })
                .then(() => {
                  onNotify(`已将 ${ids.length} 篇标为已读`);
                  marquee.clearSelection();
                  void load();
                })
                .catch(() => {});
            }}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-on-surface hover:bg-surface-container-highest"
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />
            已读
          </button>

          <button
            type="button"
            onClick={() => {
              const ids = Array.from(marquee.selectedIds);
              void batchChapters({
                chapter_ids: ids,
                action: "set_read_state",
                is_read: false,
              })
                .then(() => {
                  onNotify(`已将 ${ids.length} 篇标为未读`);
                  marquee.clearSelection();
                  void load();
                })
                .catch(() => {});
            }}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-on-surface hover:bg-surface-container-highest"
          >
            <Circle className="h-3.5 w-3.5" />
            未读
          </button>

          <button
            type="button"
            title="将所选位置之前的全部篇目标为已读"
            onClick={() => {
              let maxIdx = -1;
              displayedChapters.forEach((c, i) => {
                if (marquee.selectedIds.has(c.id)) maxIdx = i;
              });
              if (maxIdx <= 0) {
                onNotify("前面没有其他篇目");
                return;
              }
              const prevIds = displayedChapters
                .slice(0, maxIdx)
                .map((c) => c.id);
              void batchChapters({
                chapter_ids: prevIds,
                action: "set_read_state",
                is_read: true,
              })
                .then(() => {
                  onNotify(`已将此前 ${prevIds.length} 篇标为已读`);
                  marquee.clearSelection();
                  void load();
                })
                .catch(() => {});
            }}
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-on-surface hover:bg-surface-container-highest"
          >
            <CheckCheck className="h-3.5 w-3.5" />
            此前已读
          </button>

          <button
            type="button"
            onClick={() =>
              void openMoveDialog(
                Array.from(marquee.selectedIds),
                `已选 ${marquee.selectedCount} 篇`,
              )
            }
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-on-surface hover:bg-surface-container-highest"
          >
            <FolderInput className="h-3.5 w-3.5" />
            移动
          </button>

          <button
            type="button"
            onClick={() =>
              setConfirmTrash({
                kind: "batch_chapters",
                chapterIds: Array.from(marquee.selectedIds),
              })
            }
            className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container px-3 py-1 font-medium text-error hover:bg-error-container hover:text-on-error-container"
          >
            <Trash2 className="h-3.5 w-3.5" />
            回收站
          </button>

          <button
            type="button"
            onClick={marquee.clearSelection}
            title="退出多选 (Esc)"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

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
              : confirmTrash.kind === "batch_chapters"
                ? `确认将已选 ${confirmTrash.chapterIds.length} 篇移入回收站？`
                : "确认将此篇目移入回收站？"
          }
          description="本地磁盘对应文件/目录将移入 Windows 系统回收站（可从回收站恢复），并从书库索引移除。"
          detail={
            confirmTrash.kind === "batch_chapters"
              ? `共 ${confirmTrash.chapterIds.length} 个篇目文件`
              : confirmTrash.path
          }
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
            } else if (target.kind === "batch_chapters") {
              void batchChapters({
                chapter_ids: target.chapterIds,
                action: "trash",
              })
                .then((res) => {
                  marquee.clearSelection();
                  onNotify(`已将 ${res.affected} 篇移入系统回收站`);
                  if (res.affected >= chapters.length) {
                    onBack();
                  } else {
                    void load();
                  }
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

      {/* 清单勾选弹窗（单作品 / 单篇 / 批量篇目） */}
      {listPickerTarget && (
        <PersonalListPickerModal
          target={listPickerTarget}
          onSaved={() => {
            const wasBatch = listPickerTarget.kind === "batch_chapters";
            setListPickerTarget(null);
            if (wasBatch) marquee.clearSelection();
            void load();
          }}
          onClose={() => setListPickerTarget(null)}
        />
      )}

      {/* 移动篇目弹窗（自定义 M3 可搜索列表，替代原生 <select>） */}
      {movingChapterIds && movingChapterIds.length > 0 && (
        <div
          onClick={() => setMovingChapterIds(null)}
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
              目标对象：{movingTitle}
            </p>
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" />
              <input
                type="text"
                value={moveSearch}
                onChange={(e) => setMoveSearch(e.target.value)}
                placeholder="搜索目标作品名…"
                className="h-8.5 w-full rounded-full bg-surface-container pr-3 pl-8 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:bg-surface-container-highest focus:outline-none"
              />
            </div>
            <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto rounded-xl border border-outline-variant/40 bg-surface-container p-1">
              {targetWorks
                .filter((w) => {
                  const q = moveSearch.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    w.display_title.toLowerCase().includes(q) ||
                    w.original_title.toLowerCase().includes(q)
                  );
                })
                .map((w) => {
                  const selected = targetWorkId === w.id;
                  return (
                    <button
                      key={w.id}
                      type="button"
                      onClick={() => setTargetWorkId(w.id)}
                      className={`flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                        selected
                          ? "bg-secondary-container font-medium text-on-secondary-container"
                          : "text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      <span className="truncate">{w.display_title}</span>
                      <span className="shrink-0 font-mono text-[11px] opacity-75">
                        {w.chapter_count} 篇
                      </span>
                    </button>
                  );
                })}
            </div>
            <div className="mt-1 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMovingChapterIds(null)}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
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
