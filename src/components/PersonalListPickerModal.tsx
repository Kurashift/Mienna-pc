import { useEffect, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import { Check, Plus, X } from "lucide-react";
import {
  batchChapters,
  batchWorks,
  createPersonalList,
  fetchChapterPersonalLists,
  fetchPersonalLists,
  fetchWorkPersonalLists,
  setChapterPersonalLists,
  setWorkPersonalLists,
  type PersonalListSummary,
} from "../api/client";
import {
  getPersonalListColor,
  getPersonalListIcon,
} from "./personalListTheme";
import {
  PersonalListEditorModal,
  type PersonalListEditorDraft,
} from "./PersonalListEditorModal";
import { isEditableElement, matchesShortcut, useShortcuts } from "../shortcuts";

interface PersonalListPickerModalProps {
  target:
    | { kind: "work"; workId: number; title: string }
    | { kind: "chapter"; chapterId: number; title: string }
    | { kind: "batch_works"; workIds: number[]; title: string }
    | { kind: "batch_chapters"; chapterIds: number[]; title: string };
  onSaved: () => void;
  onClose: () => void;
}

export function PersonalListPickerModal({
  target,
  onSaved,
  onClose,
}: PersonalListPickerModalProps) {
  const { shortcuts } = useShortcuts();
  const [lists, setLists] = useState<PersonalListSummary[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [note, setNote] = useState("");
  const [initialNote, setInitialNote] = useState("");
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const isBatch =
    target.kind === "batch_works" || target.kind === "batch_chapters";

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const loadCurrent =
      target.kind === "work"
        ? fetchWorkPersonalLists(target.workId)
        : target.kind === "chapter"
          ? fetchChapterPersonalLists(target.chapterId)
          : Promise.resolve({ list_ids: [] as number[], note: "" });

    void Promise.all([fetchPersonalLists(), loadCurrent])
      .then(([allLists, current]) => {
        if (cancelled) return;
        setLists(allLists);
        setSelectedIds(new Set(current.list_ids));
        setNote(current.note ?? "");
        setInitialNote(current.note ?? "");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target]);

  useEffect(() => {
    if (createModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (!isEditableElement(e.target) && matchesShortcut(e, shortcuts.goBack)) {
        e.preventDefault();
        onClose();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !saving && !loading) {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createModalOpen, onClose, shortcuts.goBack, saving, loading, selectedIds, note]);

  const toggleId = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCreateList = async (draft: PersonalListEditorDraft) => {
    try {
      const created = await createPersonalList({
        name: draft.name,
        color_key: draft.colorKey,
        icon_key: draft.iconKey,
      });
      setLists((prev) => [...prev, created]);
      setSelectedIds((prev) => new Set(prev).add(created.id));
      setCreateModalOpen(false);
    } catch {
      // ignore
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const ids = Array.from(selectedIds);
      const noteArg = note.trim() !== initialNote.trim() ? note.trim() : undefined;
      if (target.kind === "work") {
        await setWorkPersonalLists(target.workId, ids, noteArg);
      } else if (target.kind === "chapter") {
        await setChapterPersonalLists(target.chapterId, ids, noteArg);
      } else if (target.kind === "batch_works") {
        if (ids.length > 0) {
          await batchWorks({
            work_ids: target.workIds,
            action: "add_to_personal_lists",
            list_ids: ids,
          });
        }
      } else {
        if (ids.length > 0) {
          await batchChapters({
            chapter_ids: target.chapterIds,
            action: "add_to_personal_lists",
            list_ids: ids,
          });
        }
      }
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      {...backdropCloseProps(onClose)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-on-surface">
              加入清单
            </h3>
            <p className="mt-0.5 truncate text-xs text-on-surface-variant">
              {target.title}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto pr-0.5">
          {loading ? (
            <div className="py-8 text-center text-xs text-on-surface-variant">
              加载中…
            </div>
          ) : (
            lists.map((pl) => {
              const checked = selectedIds.has(pl.id);
              const color = getPersonalListColor(pl.color_key);
              const Icon = getPersonalListIcon(pl.icon_key);
              return (
                <button
                  key={pl.id}
                  type="button"
                  onClick={() => toggleId(pl.id)}
                  className={`flex cursor-pointer items-center justify-between gap-2.5 rounded-xl px-3 py-2.5 text-left text-xs transition-colors ${
                    checked
                      ? "bg-secondary-container/80 text-on-secondary-container"
                      : "bg-surface-container text-on-surface hover:bg-surface-container-highest"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${color.softBgClass} ${color.textClass}`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </span>
                    <span className="truncate font-medium">{pl.name}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-[11px] opacity-70">
                      {pl.item_count}
                    </span>
                    <span
                      className={`flex h-4 w-4 items-center justify-center rounded border ${
                        checked
                          ? "border-primary bg-primary text-on-primary"
                          : "border-outline-variant"
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" strokeWidth={3} />}
                    </span>
                  </span>
                </button>
              );
            })
          )}
        </div>

        {!isBatch && (
          <input
            type="text"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="可选备注…"
            className="h-9 w-full rounded-xl bg-surface-container px-3 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
          />
        )}

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => setCreateModalOpen(true)}
            className="flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary/10"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建清单</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void handleSave()}
              className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-50"
            >
              保存
            </button>
          </div>
        </div>
      </div>

      {createModalOpen && (
        <PersonalListEditorModal
          mode="create"
          onSubmit={handleCreateList}
          onClose={() => setCreateModalOpen(false)}
        />
      )}
    </div>
  );
}
