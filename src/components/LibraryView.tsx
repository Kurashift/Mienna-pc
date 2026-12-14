import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  Folder,
  FolderPlus,
  Heart,
  LayoutGrid,
  Layers,
  Play,
  RefreshCw,
  Search,
  Shuffle,
  Users,
  FolderTree,
  X,
} from "lucide-react";
import {
  chapterCoverUrl,
  fetchAuthors,
  fetchChaptersFlat,
  fetchDirectoryTree,
  fetchWorks,
  patchWork,
  workCoverUrl,
  type AuthorGroupItem,
  type ChapterItem,
  type DirectoryTreeResponse,
  type FilterCounts,
  type LibraryRootItem,
  type RandomPickRequest,
  type ReadStatusFilter,
  type WorkSort,
  type WorkSummary,
} from "../api/client";
import { CoverImage } from "./CoverImage";

export type LibraryViewMode = "works" | "chapters" | "authors" | "tree";

interface LibraryViewProps {
  roots: LibraryRootItem[];
  scanning: boolean;
  onScanAll: () => void;
  onOpenAddRoot: () => void;
  onOpenWork: (workId: number) => void;
  onOpenReader: (
    chapterId: number,
    initialPage?: number,
    randomScope?: RandomPickRequest,
  ) => void;
  onRandomPick: (scope: RandomPickRequest) => void;
  initialViewMode?: LibraryViewMode;
  refreshSignal: number;
}

const EMPTY_COUNTS: FilterCounts = {
  all: 0,
  unread: 0,
  reading: 0,
  read: 0,
  favorite: 0,
};

const STATUS_TABS: Array<{ id: ReadStatusFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "unread", label: "未读" },
  { id: "reading", label: "在读" },
  { id: "read", label: "已读" },
];

const SORT_OPTIONS: Array<{ id: WorkSort; label: string }> = [
  { id: "updated_desc", label: "最近更新" },
  { id: "recent_read_desc", label: "最近阅读" },
  { id: "title_asc", label: "标题排序" },
  { id: "chapters_desc", label: "篇数优先" },
];

export function LibraryView({
  roots,
  scanning,
  onScanAll,
  onOpenAddRoot,
  onOpenWork,
  onOpenReader,
  onRandomPick,
  initialViewMode = "works",
  refreshSignal,
}: LibraryViewProps) {
  const [viewMode, setViewMode] = useState<LibraryViewMode>(initialViewMode);
  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<ReadStatusFilter>("all");
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [selectedRootId, setSelectedRootId] = useState<number | undefined>(
    undefined,
  );
  const [selectedArtist, setSelectedArtist] = useState<string | undefined>(
    undefined,
  );
  const [sort, setSort] = useState<WorkSort>("updated_desc");

  const [works, setWorks] = useState<WorkSummary[]>([]);
  const [chapters, setChapters] = useState<ChapterItem[]>([]);
  const [authors, setAuthors] = useState<AuthorGroupItem[]>([]);
  const [counts, setCounts] = useState<FilterCounts>(EMPTY_COUNTS);
  const [treeData, setTreeData] = useState<DirectoryTreeResponse | null>(null);
  const [treeRootId, setTreeRootId] = useState<number | null>(null);
  const [treePrefix, setTreePrefix] = useState("");
  const [loading, setLoading] = useState(false);

  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setViewMode(initialViewMode);
  }, [initialViewMode]);

  useEffect(() => {
    if (treeRootId === null && roots.length > 0) {
      setTreeRootId(roots[0].id);
    }
  }, [roots, treeRootId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryText.trim());
    }, 180);
    return () => window.clearTimeout(timer);
  }, [queryText]);

  // 快捷 `/` 聚焦搜索框
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const currentRandomScope = useCallback(
    (): RandomPickRequest => ({
      q: debouncedQuery || undefined,
      status: statusFilter,
      favorite_only: favoriteOnly,
      root_id: selectedRootId,
      artist: selectedArtist,
    }),
    [debouncedQuery, statusFilter, favoriteOnly, selectedRootId, selectedArtist],
  );

  const loadData = useCallback(async () => {
    if (roots.length === 0) {
      setWorks([]);
      setChapters([]);
      setAuthors([]);
      setTreeData(null);
      setCounts(EMPTY_COUNTS);
      return;
    }

    setLoading(true);
    try {
      if (viewMode === "works") {
        const res = await fetchWorks({
          q: debouncedQuery || undefined,
          status: statusFilter,
          favorite_only: favoriteOnly,
          root_id: selectedRootId,
          artist: selectedArtist,
          sort,
        });
        setWorks(res.items);
        setCounts(res.counts);
      } else if (viewMode === "chapters") {
        const res = await fetchChaptersFlat({
          q: debouncedQuery || undefined,
          status: statusFilter,
          favorite_only: favoriteOnly,
          root_id: selectedRootId,
          artist: selectedArtist,
          sort,
        });
        setChapters(res.items);
        setCounts(res.counts);
      } else if (viewMode === "authors") {
        const res = await fetchAuthors();
        setAuthors(res);
      } else if (viewMode === "tree") {
        const activeRoot = treeRootId ?? roots[0]?.id;
        if (activeRoot !== undefined) {
          const res = await fetchDirectoryTree(activeRoot, treePrefix);
          setTreeData(res);
        }
      }
    } finally {
      setLoading(false);
    }
  }, [
    roots,
    viewMode,
    debouncedQuery,
    statusFilter,
    favoriteOnly,
    selectedRootId,
    selectedArtist,
    sort,
    treeRootId,
    treePrefix,
  ]);

  useEffect(() => {
    void loadData();
  }, [loadData, refreshSignal]);

  const handleToggleFavorite = async (
    e: React.MouseEvent,
    work: WorkSummary,
  ) => {
    e.stopPropagation();
    const nextFav = !work.favorite;
    setWorks((prev) =>
      prev.map((w) => (w.id === work.id ? { ...w, favorite: nextFav } : w)),
    );
    try {
      await patchWork(work.id, { favorite: nextFav });
      void loadData();
    } catch {
      void loadData();
    }
  };

  const handleCardClick = (work: WorkSummary) => {
    if (work.is_single_chapter) {
      onOpenReader(work.resume_chapter_id, undefined, currentRandomScope());
    } else {
      onOpenWork(work.id);
    }
  };

  if (roots.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
        <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-surface-container-high text-primary">
          <FolderPlus className="h-8 w-8" strokeWidth={1.6} />
        </div>
        <div className="text-center">
          <p className="text-base font-medium text-on-surface">
            还没有本地书库目录
          </p>
          <p className="mt-1 text-xs text-on-surface-variant">
            选择一个存放漫画压缩包或图片文件夹的目录即可秒建索引
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenAddRoot}
          className="flex cursor-pointer items-center gap-2 rounded-full bg-primary px-5 py-2.5 text-sm font-medium text-on-primary transition-opacity hover:opacity-90"
        >
          <FolderPlus className="h-4 w-4" />
          添加书库目录
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 顶部工具栏 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-outline-variant/60 bg-surface-container-lowest/70 px-5 py-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          {/* 搜索框 */}
          <div className="relative w-64 max-w-full">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
            <input
              ref={searchInputRef}
              type="text"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
              placeholder="搜索标题、作者、路径 (/)"
              className="h-9 w-full rounded-full bg-surface-container-high pr-8 pl-9 text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:outline-none"
            />
            {queryText && (
              <button
                type="button"
                onClick={() => setQueryText("")}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* 同源状态筛选胶囊 */}
          {(viewMode === "works" || viewMode === "chapters") && (
            <div className="flex items-center gap-1 rounded-full bg-surface-container p-0.5">
              {STATUS_TABS.map((tab) => {
                const active = statusFilter === tab.id;
                const count = counts[tab.id];
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStatusFilter(tab.id)}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      active
                        ? "bg-secondary-container text-on-secondary-container"
                        : "text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span className="text-[11px] opacity-80">{count}</span>
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => setFavoriteOnly((v) => !v)}
                className={`flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  favoriteOnly
                    ? "bg-primary-container text-on-primary-container"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
                title="仅看收藏"
              >
                <Heart
                  className="h-3.5 w-3.5"
                  fill={favoriteOnly ? "currentColor" : "none"}
                />
                <span>{counts.favorite}</span>
              </button>
            </div>
          )}

          {/* 作者筛选标签 */}
          {selectedArtist && (
            <button
              type="button"
              onClick={() => setSelectedArtist(undefined)}
              className="flex cursor-pointer items-center gap-1 rounded-full bg-primary-container px-2.5 py-1 text-xs font-medium text-on-primary-container"
            >
              <span>作者：{selectedArtist}</span>
              <X className="h-3 w-3" />
            </button>
          )}

          {/* 根目录筛选 */}
          {roots.length > 1 && viewMode !== "tree" && (
            <select
              value={selectedRootId ?? ""}
              onChange={(e) =>
                setSelectedRootId(
                  e.target.value ? Number(e.target.value) : undefined,
                )
              }
              className="h-8 rounded-full bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
            >
              <option value="">全部根目录</option>
              {roots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* 右侧视图切换 + 排序 + 看缘分 + 刷新 */}
        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-full bg-surface-container p-0.5">
            {(
              [
                { id: "works", icon: LayoutGrid, title: "作品视图" },
                { id: "chapters", icon: Layers, title: "单篇平铺" },
                { id: "authors", icon: Users, title: "作者分组" },
                { id: "tree", icon: FolderTree, title: "目录树" },
              ] as const
            ).map(({ id, icon: Icon, title }) => (
              <button
                key={id}
                type="button"
                onClick={() => setViewMode(id)}
                title={title}
                className={`flex h-7 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
                  viewMode === id
                    ? "bg-secondary-container text-on-secondary-container"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            ))}
          </div>

          {(viewMode === "works" || viewMode === "chapters") && (
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as WorkSort)}
              className="h-8 rounded-full bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
            >
              {SORT_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => onRandomPick(currentRandomScope())}
            className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
            title="在当前可见池中随机抽一本"
          >
            <Shuffle className="h-3.5 w-3.5" />
            看缘分
          </button>

          <button
            type="button"
            onClick={onScanAll}
            disabled={scanning}
            title="重新扫描书库"
            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {/* 主画廊内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        {viewMode === "works" && (
          <>
            {works.length === 0 && !loading ? (
              <div className="flex h-64 items-center justify-center text-sm text-on-surface-variant">
                当前筛选下没有匹配作品
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-4">
                {works.map((work) => (
                  <article
                    key={work.id}
                    onClick={() => handleCardClick(work)}
                    className="group relative flex cursor-pointer flex-col overflow-hidden rounded-xl bg-surface-container-low transition-transform duration-150 hover:-translate-y-0.5 hover:bg-surface-container-high"
                  >
                    <div className="relative aspect-[2/3] w-full overflow-hidden">
                      <CoverImage
                        src={workCoverUrl(work.id, work.cover_version)}
                        alt={work.display_title}
                        className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
                      />

                      {/* 左上未读 / 状态角标（Mihon 样式） */}
                      <div className="absolute top-2 left-2 flex items-center gap-1">
                        {work.unread_count > 0 && (
                          <span className="rounded-md bg-secondary px-1.5 py-0.5 text-[11px] font-semibold text-on-secondary shadow-sm">
                            {work.unread_count}
                          </span>
                        )}
                        {work.read_status === "read" && (
                          <span className="rounded-md bg-tertiary px-1.5 py-0.5 text-[10px] font-semibold text-on-tertiary">
                            已读
                          </span>
                        )}
                        {!work.is_single_chapter && (
                          <span className="rounded-md bg-surface-container-lowest/85 px-1.5 py-0.5 text-[10px] font-medium text-on-surface">
                            {work.chapter_count}篇
                          </span>
                        )}
                      </div>

                      {/* 右上收藏快捷按钮 */}
                      <button
                        type="button"
                        onClick={(e) => void handleToggleFavorite(e, work)}
                        title={work.favorite ? "取消收藏" : "收藏"}
                        className={`absolute top-2 right-2 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full backdrop-blur-xs transition-opacity ${
                          work.favorite
                            ? "bg-primary-container/90 text-on-primary-container opacity-100"
                            : "bg-surface-container-lowest/75 text-on-surface opacity-0 group-hover:opacity-100"
                        }`}
                      >
                        <Heart
                          className="h-3.5 w-3.5"
                          fill={work.favorite ? "currentColor" : "none"}
                        />
                      </button>

                      {/* 悬停右下快捷一键续读 */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenReader(
                            work.resume_chapter_id,
                            undefined,
                            currentRandomScope(),
                          );
                        }}
                        title="继续阅读"
                        className="absolute right-2 bottom-2 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-primary text-on-primary opacity-0 shadow-md transition-opacity group-hover:opacity-100"
                      >
                        <Play className="h-3.5 w-3.5 translate-x-[1px]" fill="currentColor" />
                      </button>
                    </div>

                    <div className="flex flex-col gap-0.5 p-2.5">
                      <h3
                        className="line-clamp-2 text-xs leading-snug font-medium text-on-surface"
                        title={work.display_title}
                      >
                        {work.display_title}
                      </h3>
                      {work.artist && work.artist !== work.display_title && (
                        <span className="truncate text-[11px] text-on-surface-variant">
                          {work.artist}
                        </span>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </>
        )}

        {viewMode === "chapters" && (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-4">
            {chapters.map((ch) => (
              <article
                key={ch.id}
                onClick={() =>
                  onOpenReader(ch.id, ch.read_page, currentRandomScope())
                }
                className="group relative flex cursor-pointer flex-col overflow-hidden rounded-xl bg-surface-container-low transition-transform duration-150 hover:-translate-y-0.5 hover:bg-surface-container-high"
              >
                <div className="relative aspect-[2/3] w-full overflow-hidden">
                  <CoverImage
                    src={chapterCoverUrl(ch.id, ch.updated_at)}
                    alt={ch.display_title}
                    className="h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                  <div className="absolute top-2 left-2 flex items-center gap-1">
                    <span className="rounded-md bg-surface-container-lowest/85 px-1.5 py-0.5 text-[10px] font-medium uppercase text-on-surface">
                      {ch.source_type}
                    </span>
                    {ch.is_read && (
                      <span className="rounded-md bg-tertiary px-1.5 py-0.5 text-[10px] font-semibold text-on-tertiary">
                        已读
                      </span>
                    )}
                  </div>
                  {ch.page_count > 0 && (
                    <div className="absolute right-0 bottom-0 left-0 h-1 bg-surface-container-lowest/70">
                      <div
                        className="h-full bg-primary"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.round(
                              ((ch.is_read ? ch.page_count : ch.read_page) /
                                ch.page_count) *
                                100,
                            ),
                          )}%`,
                        }}
                      />
                    </div>
                  )}
                </div>
                <div className="flex flex-col gap-0.5 p-2.5">
                  <h3
                    className="line-clamp-2 text-xs leading-snug font-medium text-on-surface"
                    title={ch.display_title}
                  >
                    {ch.display_title}
                  </h3>
                  <span className="truncate text-[11px] text-on-surface-variant">
                    {ch.work_title}
                  </span>
                </div>
              </article>
            ))}
          </div>
        )}

        {viewMode === "authors" && (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-4">
            {authors.map((author) => (
              <button
                key={author.name}
                type="button"
                onClick={() => {
                  setSelectedArtist(author.name);
                  setViewMode("works");
                }}
                className="group flex cursor-pointer items-center gap-3.5 rounded-xl bg-surface-container-low p-3 text-left transition-colors hover:bg-surface-container-high"
              >
                <CoverImage
                  src={workCoverUrl(author.cover_work_id, author.cover_version)}
                  alt={author.name}
                  className="h-20 w-14 shrink-0 rounded-lg"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-on-surface">
                    {author.name}
                  </div>
                  <div className="mt-1 flex items-center gap-2 text-xs text-on-surface-variant">
                    <span>{author.work_count} 作品</span>
                    <span>·</span>
                    <span>{author.chapter_count} 篇</span>
                  </div>
                  {author.unread_count > 0 && (
                    <span className="mt-1.5 inline-block rounded-full bg-secondary-container px-2 py-0.5 text-[11px] font-medium text-on-secondary-container">
                      未读 {author.unread_count}
                    </span>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}

        {viewMode === "tree" && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              {roots.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => {
                    setTreeRootId(r.id);
                    setTreePrefix("");
                  }}
                  className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                    (treeRootId ?? roots[0]?.id) === r.id
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container-high text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  {r.name}
                </button>
              ))}
            </div>

            {treeData && (
              <>
                {/* 面包屑路径 */}
                <nav className="flex flex-wrap items-center gap-1 text-xs text-on-surface-variant">
                  <button
                    type="button"
                    onClick={() => setTreePrefix("")}
                    className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-surface-container-high hover:text-on-surface"
                  >
                    {treeData.root_name}
                  </button>
                  {treeData.prefix
                    .split("/")
                    .filter(Boolean)
                    .map((seg, idx, arr) => {
                      const target = arr.slice(0, idx + 1).join("/");
                      return (
                        <span key={target} className="flex items-center gap-1">
                          <ChevronRight className="h-3.5 w-3.5 opacity-60" />
                          <button
                            type="button"
                            onClick={() => setTreePrefix(target)}
                            className="cursor-pointer rounded px-1.5 py-0.5 hover:bg-surface-container-high hover:text-on-surface"
                          >
                            {seg}
                          </button>
                        </span>
                      );
                    })}
                </nav>

                {/* 子目录 */}
                {treeData.folders.length > 0 && (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
                    {treeData.folders.map((folder) => (
                      <button
                        key={folder.rel_path}
                        type="button"
                        onClick={() => setTreePrefix(folder.rel_path)}
                        className="flex cursor-pointer items-center gap-3 rounded-xl bg-surface-container-low p-3 text-left transition-colors hover:bg-surface-container-high"
                      >
                        {folder.cover_chapter_id ? (
                          <CoverImage
                            src={chapterCoverUrl(folder.cover_chapter_id)}
                            alt={folder.name}
                            className="h-14 w-10 shrink-0 rounded-md"
                          />
                        ) : (
                          <div className="flex h-14 w-10 shrink-0 items-center justify-center rounded-md bg-surface-container-highest text-primary">
                            <Folder className="h-5 w-5" />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-on-surface">
                            {folder.name}
                          </div>
                          <div className="mt-0.5 text-[11px] text-on-surface-variant">
                            {folder.chapter_count} 篇
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                )}

                {/* 当前层级篇目 */}
                {treeData.chapters.length > 0 && (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-4">
                    {treeData.chapters.map((ch) => (
                      <article
                        key={ch.id}
                        onClick={() => onOpenReader(ch.id, ch.read_page)}
                        className="group flex cursor-pointer flex-col overflow-hidden rounded-xl bg-surface-container-low transition-colors hover:bg-surface-container-high"
                      >
                        <CoverImage
                          src={chapterCoverUrl(ch.id, ch.updated_at)}
                          alt={ch.display_title}
                          className="aspect-[2/3] w-full"
                        />
                        <div className="p-2.5">
                          <div className="line-clamp-2 text-xs font-medium text-on-surface">
                            {ch.display_title}
                          </div>
                        </div>
                      </article>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
