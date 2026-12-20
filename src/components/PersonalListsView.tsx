import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Edit3,
  FolderInput,
  Heart,
  ListPlus,
  Play,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  chapterCoverUrl,
  createPersonalList,
  deletePersonalList,
  deletePersonalListItem,
  fetchGoodDoujins,
  fetchPersonalListItems,
  fetchPersonalLists,
  fetchReadReview,
  movePersonalListItems,
  setChapterGoodDoujin,
  updatePersonalList,
  updatePersonalListItemNote,
  workCoverUrl,
  type ChapterItem,
  type PersonalListColorKey,
  type PersonalListEntry,
  type PersonalListIconKey,
  type PersonalListSummary,
  type RandomPickRequest,
} from "../api/client";
import { computeChapterProgressUi } from "../reader/readingSession";
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  type ContextMenuEntry,
} from "./ContextMenu";
import { CoverImage } from "./CoverImage";
import { DiceHeartIcon } from "./MihonIcons";
import { PersonalListPickerModal } from "./PersonalListPickerModal";
import {
  PERSONAL_LIST_COLORS,
  PERSONAL_LIST_ICONS,
  getPersonalListColor,
  getPersonalListIcon,
} from "./personalListTheme";

type ActiveTabMode =
  | { kind: "list"; listId: number }
  | { kind: "good_doujin" }
  | { kind: "read_review" };

interface PersonalListsViewProps {
  onOpenReader: (chapterId: number, initialPage?: number) => void;
  onOpenWork: (workId: number) => void;
  onRandomPick?: (scope: RandomPickRequest) => void;
  onNotify: (msg: string) => void;
  refreshSignal: number;
}

interface ListEditorState {
  mode: "create" | "edit";
  listId?: number;
  name: string;
  colorKey: PersonalListColorKey;
  iconKey: PersonalListIconKey;
}

function formatDateShort(ms: number | null): string {
  if (!ms || ms <= 0) return "";
  return new Date(ms).toLocaleDateString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
  });
}

export function PersonalListsView({
  onOpenReader,
  onOpenWork,
  onRandomPick,
  onNotify,
  refreshSignal,
}: PersonalListsViewProps) {
  const [lists, setLists] = useState<PersonalListSummary[]>([]);
  const [activeTab, setActiveTab] = useState<ActiveTabMode>({
    kind: "good_doujin",
  });
  const [tabInitialized, setTabInitialized] = useState(false);

  const [queryText, setQueryText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [granularity, setGranularity] = useState<"all" | "work" | "chapter">(
    "all",
  );

  const [listItems, setListItems] = useState<PersonalListEntry[]>([]);
  const [chapterItems, setChapterItems] = useState<ChapterItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [editor, setEditor] = useState<ListEditorState | null>(null);
  const [deletingList, setDeletingList] = useState<PersonalListSummary | null>(
    null,
  );
  const [editingNoteItem, setEditingNoteItem] =
    useState<PersonalListEntry | null>(null);
  const [movingItem, setMovingItem] = useState<PersonalListEntry | null>(null);
  const [pickerTarget, setPickerTarget] = useState<
    | { kind: "work"; workId: number; title: string }
    | { kind: "chapter"; chapterId: number; title: string }
    | null
  >(null);
  const [entryMenu, setEntryMenu] = useState<{
    x: number;
    y: number;
    entry: PersonalListEntry;
  } | null>(null);
  const [chapterMenu, setChapterMenu] = useState<{
    x: number;
    y: number;
    chapter: ChapterItem;
  } | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(
      () => setDebouncedQuery(queryText.trim()),
      160,
    );
    return () => window.clearTimeout(timer);
  }, [queryText]);

  const loadLists = useCallback(async () => {
    try {
      const data = await fetchPersonalLists();
      setLists(data);
      if (!tabInitialized && data.length > 0) {
        setActiveTab({ kind: "list", listId: data[0].id });
        setTabInitialized(true);
      } else if (
        activeTab.kind === "list" &&
        !data.some((l) => l.id === activeTab.listId)
      ) {
        setActiveTab(
          data.length > 0
            ? { kind: "list", listId: data[0].id }
            : { kind: "good_doujin" },
        );
      }
    } catch {
      // ignore
    }
  }, [tabInitialized, activeTab]);

  useEffect(() => {
    void loadLists();
  }, [loadLists, refreshSignal]);

  const loadContent = useCallback(async () => {
    setLoading(true);
    try {
      const q = debouncedQuery || undefined;
      if (activeTab.kind === "list") {
        // 拉取该清单在当前搜索下的全粒度条目，在前端实时计算「全部/作品/篇目」计数并切换
        const items = await fetchPersonalListItems({
          list_id: activeTab.listId,
          q,
          granularity: "all",
        });
        setListItems(items);
        setChapterItems([]);
      } else if (activeTab.kind === "good_doujin") {
        const items = await fetchGoodDoujins(q);
        setChapterItems(items);
        setListItems([]);
      } else {
        const items = await fetchReadReview(q, 250);
        setChapterItems(items);
        setListItems([]);
      }
    } finally {
      setLoading(false);
    }
  }, [activeTab, debouncedQuery]);

  const granularityCounts = useMemo(() => {
    let work = 0;
    let chapter = 0;
    for (const item of listItems) {
      if (item.chapter_id === null) work += 1;
      else chapter += 1;
    }
    return { all: listItems.length, work, chapter };
  }, [listItems]);

  const visibleListItems = useMemo(() => {
    if (granularity === "work") {
      return listItems.filter((item) => item.chapter_id === null);
    }
    if (granularity === "chapter") {
      return listItems.filter((item) => item.chapter_id !== null);
    }
    return listItems;
  }, [listItems, granularity]);

  useEffect(() => {
    void loadContent();
  }, [loadContent, refreshSignal]);

  const currentList =
    activeTab.kind === "list"
      ? lists.find((l) => l.id === activeTab.listId) ?? null
      : null;

  const handleSaveEditor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editor || !editor.name.trim()) return;
    try {
      if (editor.mode === "create") {
        const created = await createPersonalList({
          name: editor.name.trim(),
          color_key: editor.colorKey,
          icon_key: editor.iconKey,
        });
        setEditor(null);
        await loadLists();
        setActiveTab({ kind: "list", listId: created.id });
      } else if (editor.listId !== undefined) {
        await updatePersonalList(editor.listId, {
          name: editor.name.trim(),
          color_key: editor.colorKey,
          icon_key: editor.iconKey,
        });
        setEditor(null);
        await loadLists();
        await loadContent();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "保存清单失败");
    }
  };

  const buildEntryMenu = (entry: PersonalListEntry): ContextMenuEntry[] => {
    const isChapter = entry.chapter_id !== null;
    return [
      {
        type: "item",
        id: "open",
        label: isChapter ? "打开阅读" : "打开作品详情",
        icon: isChapter ? Play : BookOpen,
        onSelect: () => {
          if (entry.chapter_id !== null) {
            onOpenReader(
              entry.chapter_id,
              entry.chapter_is_read ? 0 : (entry.chapter_read_page ?? 0),
            );
          } else {
            onOpenWork(entry.work_id);
          }
        },
      },
      ...(isChapter
        ? [
            {
              type: "item" as const,
              id: "work",
              label: "打开所属作品",
              icon: BookOpen,
              onSelect: () => onOpenWork(entry.work_id),
            },
          ]
        : []),
      { type: "divider", id: "d1" },
      {
        type: "item",
        id: "note",
        label: entry.note ? "编辑备注" : "添加备注",
        icon: Edit3,
        onSelect: () => setEditingNoteItem(entry),
      },
      {
        type: "item",
        id: "move",
        label: "移至其他清单…",
        icon: FolderInput,
        disabled: lists.length <= 1,
        onSelect: () => setMovingItem(entry),
      },
      {
        type: "item",
        id: "remove",
        label: "从当前清单移出",
        icon: Trash2,
        danger: true,
        onSelect: () => {
          void deletePersonalListItem(entry.id)
            .then(() => {
              void loadLists();
              void loadContent();
            })
            .catch(() => {});
        },
      },
    ];
  };

  const buildChapterMenu = (ch: ChapterItem): ContextMenuEntry[] => [
    {
      type: "item",
      id: "read",
      label: "打开阅读",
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
      id: "lists",
      label: "加入个人清单…",
      icon: ListPlus,
      onSelect: () =>
        setPickerTarget({
          kind: "chapter",
          chapterId: ch.id,
          title: ch.display_title,
        }),
    },
    {
      type: "item",
      id: "good_doujin",
      label: ch.is_good_doujin ? "移出好本子" : "标为好本子",
      icon: Heart,
      iconClassName: ch.is_good_doujin ? "text-good-doujin" : undefined,
      onSelect: () => {
        void setChapterGoodDoujin(ch.id, !ch.is_good_doujin)
          .then(() => void loadContent())
          .catch(() => {});
      },
    },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col border-b border-outline-variant/50 bg-surface-container-lowest/80">
        {/* 第一行：清单胶囊条 + 新建 */}
        <div className="flex items-center gap-1.5 overflow-x-auto px-5 py-3">
          {lists.map((pl) => {
            const active =
              activeTab.kind === "list" && activeTab.listId === pl.id;
            const color = getPersonalListColor(pl.color_key);
            const Icon = getPersonalListIcon(pl.icon_key);
            return (
              <button
                key={pl.id}
                type="button"
                onClick={() => setActiveTab({ kind: "list", listId: pl.id })}
                className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-secondary-container text-on-secondary-container"
                    : "bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                }`}
              >
                <Icon className={`h-3.5 w-3.5 ${color.textClass}`} />
                <span>{pl.name}</span>
                <span className="font-mono text-[11px] opacity-70">
                  {pl.item_count}
                </span>
              </button>
            );
          })}

          <div className="mx-1 h-4 w-px shrink-0 bg-outline-variant/50" />

          <button
            type="button"
            onClick={() => setActiveTab({ kind: "good_doujin" })}
            className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
              activeTab.kind === "good_doujin"
                ? "bg-secondary-container text-on-secondary-container"
                : "bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <Heart
              className="h-3.5 w-3.5 text-good-doujin"
              fill="currentColor"
            />
            <span>好本子</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab({ kind: "read_review" })}
            className={`flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition-colors ${
              activeTab.kind === "read_review"
                ? "bg-secondary-container text-on-secondary-container"
                : "bg-surface-container text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-tertiary" />
            <span>已读完</span>
          </button>

          <button
            type="button"
            onClick={() =>
              setEditor({
                mode: "create",
                name: "",
                colorKey: "amber",
                iconKey: "flag",
              })
            }
            title="新建个人清单"
            className="ml-1 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-surface-container text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
          >
            <Plus className="h-4 w-4" />
          </button>
        </div>

        {/* 第二行：搜索 + 粒度筛选 + 清单管理操作 */}
        <div className="flex flex-wrap items-center justify-between gap-2 bg-surface-container-low/70 px-5 py-2">
          <div className="flex items-center gap-2">
            <div className="relative w-64 max-w-full">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-on-surface-variant" />
              <input
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                placeholder="筛选名称或备注"
                className="h-8 w-full rounded-full bg-surface-container-high pr-7 pl-8 text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:outline-none"
              />
              {queryText && (
                <button
                  type="button"
                  onClick={() => setQueryText("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-on-surface-variant hover:text-on-surface"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>

            {activeTab.kind === "list" && (
              <div className="flex items-center gap-0.5 rounded-full bg-surface-container p-0.5">
                {(
                  [
                    { id: "all", label: "全部", count: granularityCounts.all },
                    { id: "work", label: "作品", count: granularityCounts.work },
                    {
                      id: "chapter",
                      label: "篇目",
                      count: granularityCounts.chapter,
                    },
                  ] as const
                ).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setGranularity(g.id)}
                    className={`flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      granularity === g.id
                        ? "bg-secondary-container text-on-secondary-container"
                        : "text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    <span>{g.label}</span>
                    <span className="font-mono text-[11px] opacity-75">
                      {g.count}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {activeTab.kind === "good_doujin" && onRandomPick && (
            <button
              type="button"
              onClick={() => onRandomPick({ pool: "good_doujin" })}
              title="从好本子随机池开看"
              className="flex h-7 cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 text-xs font-medium text-good-doujin transition-colors hover:bg-surface-container-highest"
            >
              <DiceHeartIcon className="h-4 w-4" />
              <span>随机好本子</span>
            </button>
          )}

          {currentList && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  setEditor({
                    mode: "edit",
                    listId: currentList.id,
                    name: currentList.name,
                    colorKey: currentList.color_key,
                    iconKey: currentList.icon_key,
                  })
                }
                title="编辑当前清单"
                className="flex h-7 cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                <Edit3 className="h-3 w-3" />
                编辑
              </button>
              {currentList.slug !== "default_marks" && (
                <button
                  type="button"
                  onClick={() => setDeletingList(currentList)}
                  title="删除清单"
                  className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-error-container hover:text-on-error-container"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        {loading ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            加载中…
          </div>
        ) : activeTab.kind === "list" ? (
          visibleListItems.length === 0 ? (
            <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
              当前清单暂无条目
            </div>
          ) : (
            <div className="mx-auto flex max-w-4xl flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low">
              {visibleListItems.map((entry) => {
                const isChapter = entry.chapter_id !== null;
                const coverSrc = isChapter
                  ? chapterCoverUrl(
                      entry.chapter_id!,
                      entry.chapter_updated_at ?? undefined,
                    )
                  : workCoverUrl(entry.work_id, entry.work_cover_version);
                const title = isChapter
                  ? (entry.chapter_title ?? entry.work_title)
                  : entry.work_title;
                return (
                  <div
                    key={entry.id}
                    onClick={() => {
                      if (entry.chapter_id !== null) {
                        onOpenReader(
                          entry.chapter_id,
                          entry.chapter_is_read
                            ? 0
                            : (entry.chapter_read_page ?? 0),
                        );
                      } else {
                        onOpenWork(entry.work_id);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setEntryMenu({ x: e.clientX, y: e.clientY, entry });
                    }}
                    className="group flex cursor-pointer items-center gap-4 px-4 py-3 transition-colors hover:bg-surface-container-high"
                  >
                    <CoverImage
                      src={coverSrc}
                      alt={title}
                      className="h-16 w-11 shrink-0 rounded-md"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-on-surface">
                          {title}
                        </span>
                        <span className="shrink-0 rounded bg-surface-container-highest px-1.5 py-0.5 text-[10px] text-on-surface-variant">
                          {isChapter ? "篇目" : "作品"}
                        </span>
                      </div>
                      {isChapter && entry.work_title !== title && (
                        <div className="mt-0.5 truncate text-xs text-on-surface-variant">
                          {entry.work_title}
                        </div>
                      )}
                      {entry.note && (
                        <div className="mt-1 truncate text-xs text-primary/90">
                          {entry.note}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
                      {formatDateShort(entry.added_at)}
                    </span>
                  </div>
                );
              })}
            </div>
          )
        ) : chapterItems.length === 0 ? (
          <div className="flex h-64 items-center justify-center text-xs text-on-surface-variant">
            {activeTab.kind === "good_doujin" ? "还没有好本子" : "暂无已读完记录"}
          </div>
        ) : (
          <div className="mx-auto flex max-w-4xl flex-col divide-y divide-outline-variant/40 overflow-hidden rounded-2xl border border-outline-variant/50 bg-surface-container-low">
            {chapterItems.map((ch) => {
              const prog = computeChapterProgressUi(
                ch.read_page,
                ch.page_count,
                ch.is_read,
                Boolean(ch.last_read_at),
              );
              const ts =
                activeTab.kind === "good_doujin"
                  ? ch.good_doujin_at
                  : (ch.marked_read_at ?? ch.last_read_at);
              return (
                <div
                  key={ch.id}
                  onClick={() =>
                    onOpenReader(ch.id, ch.is_read ? 0 : ch.read_page)
                  }
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setChapterMenu({ x: e.clientX, y: e.clientY, chapter: ch });
                  }}
                  className="flex cursor-pointer items-center gap-4 px-4 py-3 transition-colors hover:bg-surface-container-high"
                >
                  <CoverImage
                    src={chapterCoverUrl(ch.id, ch.cover_version)}
                    alt={ch.display_title}
                    className="h-16 w-11 shrink-0 rounded-md"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-on-surface">
                        {ch.display_title}
                      </span>
                      {ch.is_good_doujin && (
                        <Heart
                          className="h-3.5 w-3.5 shrink-0 text-good-doujin"
                          fill="currentColor"
                        />
                      )}
                      {ch.is_read && (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-tertiary" />
                      )}
                    </div>
                    {ch.work_title !== ch.display_title && (
                      <div className="mt-0.5 truncate text-xs text-on-surface-variant">
                        {ch.work_title}
                      </div>
                    )}
                    {prog && (
                      <div className="mt-1 font-mono text-[11px] text-on-surface-variant">
                        {prog.readPages} / {prog.totalPages} 页
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] text-on-surface-variant">
                    {formatDateShort(ts)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 新建/编辑清单弹窗 */}
      {editor && (
        <div
          onClick={() => setEditor(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <form
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => void handleSaveEditor(e)}
            className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-on-surface">
                {editor.mode === "create" ? "新建个人清单" : "编辑清单"}
              </h3>
              <button
                type="button"
                onClick={() => setEditor(null)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <input
              type="text"
              autoFocus
              value={editor.name}
              onChange={(e) => setEditor({ ...editor, name: e.target.value })}
              placeholder="清单名称"
              className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
            />

            <div className="flex flex-col gap-2">
              <span className="text-[11px] text-on-surface-variant">配色</span>
              <div className="flex flex-wrap gap-2">
                {PERSONAL_LIST_COLORS.map((c) => {
                  const selected = editor.colorKey === c.key;
                  return (
                    <button
                      key={c.key}
                      type="button"
                      title={c.label}
                      onClick={() =>
                        setEditor({ ...editor, colorKey: c.key })
                      }
                      className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-transform ${
                        selected
                          ? `ring-2 ring-offset-2 ring-offset-surface-container-high ${c.ringClass} scale-105`
                          : "opacity-80 hover:opacity-100"
                      }`}
                    >
                      <span className={`h-5 w-5 rounded-full ${c.dotClass}`} />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-[11px] text-on-surface-variant">图标</span>
              <div className="grid grid-cols-8 gap-1.5">
                {PERSONAL_LIST_ICONS.map(({ key, label, Icon }) => {
                  const selected = editor.iconKey === key;
                  const activeColor = getPersonalListColor(editor.colorKey);
                  return (
                    <button
                      key={key}
                      type="button"
                      title={label}
                      onClick={() => setEditor({ ...editor, iconKey: key })}
                      className={`flex h-8 cursor-pointer items-center justify-center rounded-lg transition-colors ${
                        selected
                          ? `${activeColor.softBgClass} ${activeColor.textClass}`
                          : "bg-surface-container text-on-surface-variant hover:text-on-surface"
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEditor(null)}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={!editor.name.trim()}
                className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
              >
                保存
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 移动条目至其他清单 */}
      {movingItem && (
        <div
          onClick={() => setMovingItem(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-xs flex-col gap-2 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-on-surface">
              移至其他清单
            </h3>
            <div className="mt-1 flex flex-col gap-1.5">
              {lists
                .filter((l) => l.id !== movingItem.list_id)
                .map((l) => {
                  const color = getPersonalListColor(l.color_key);
                  const Icon = getPersonalListIcon(l.icon_key);
                  return (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() => {
                        const target = movingItem;
                        setMovingItem(null);
                        void movePersonalListItems([target.id], l.id)
                          .then(() => {
                            void loadLists();
                            void loadContent();
                          })
                          .catch(() => {});
                      }}
                      className="flex cursor-pointer items-center gap-2.5 rounded-xl bg-surface-container px-3 py-2 text-left text-xs text-on-surface hover:bg-surface-container-highest"
                    >
                      <Icon className={`h-3.5 w-3.5 ${color.textClass}`} />
                      <span className="truncate">{l.name}</span>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      {editingNoteItem && (
        <PromptDialog
          title="编辑条目备注"
          initialValue={editingNoteItem.note}
          placeholder="留空则清除备注"
          onSubmit={(val) => {
            const target = editingNoteItem;
            setEditingNoteItem(null);
            void updatePersonalListItemNote(target.id, val)
              .then(() => void loadContent())
              .catch(() => {});
          }}
          onCancel={() => setEditingNoteItem(null)}
        />
      )}

      {deletingList && (
        <ConfirmDialog
          title={`删除清单「${deletingList.name}」？`}
          description="仅删除清单归属关系，不会影响本地作品和磁盘文件。"
          confirmLabel="删除"
          danger
          onConfirm={() => {
            const target = deletingList;
            setDeletingList(null);
            void deletePersonalList(target.id)
              .then(() => {
                void loadLists();
              })
              .catch((err) =>
                onNotify(err instanceof Error ? err.message : "删除失败"),
              );
          }}
          onCancel={() => setDeletingList(null)}
        />
      )}

      {pickerTarget && (
        <PersonalListPickerModal
          target={pickerTarget}
          onSaved={() => {
            setPickerTarget(null);
            void loadLists();
            void loadContent();
          }}
          onClose={() => setPickerTarget(null)}
        />
      )}

      {entryMenu && (
        <ContextMenu
          x={entryMenu.x}
          y={entryMenu.y}
          header={entryMenu.entry.chapter_title ?? entryMenu.entry.work_title}
          entries={buildEntryMenu(entryMenu.entry)}
          onClose={() => setEntryMenu(null)}
        />
      )}

      {chapterMenu && (
        <ContextMenu
          x={chapterMenu.x}
          y={chapterMenu.y}
          header={chapterMenu.chapter.display_title}
          entries={buildChapterMenu(chapterMenu.chapter)}
          onClose={() => setChapterMenu(null)}
        />
      )}
    </div>
  );
}
