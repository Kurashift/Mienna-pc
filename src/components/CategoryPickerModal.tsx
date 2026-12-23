import { useEffect, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import { Check, FolderPlus, Plus } from "lucide-react";
import {
  batchWorks,
  createCollection,
  fetchCollections,
  fetchWorkDetail,
  setWorkCollections,
  type CollectionItem,
} from "../api/client";

interface CategoryPickerModalProps {
  workId?: number;
  workIds?: number[];
  workTitle: string;
  onSaved: (selectedIds: number[]) => void;
  onClose: () => void;
}

export function CategoryPickerModal({
  workId,
  workIds,
  workTitle,
  onSaved,
  onClose,
}: CategoryPickerModalProps) {
  const isBatch = Array.isArray(workIds) && workIds.length > 0;
  const [categories, setCategories] = useState<CollectionItem[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadTask = isBatch
      ? fetchCollections().then((cols) => ({ cols, ids: [] as number[] }))
      : Promise.all([fetchCollections(), fetchWorkDetail(workId!)]).then(
          ([cols, detail]) => ({ cols, ids: detail.collection_ids }),
        );
    void loadTask
      .then(({ cols, ids }) => {
        if (cancelled) return;
        setCategories(cols);
        setSelected(new Set(ids));
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载分类失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workId, isBatch]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const toggleId = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleQuickCreate = async () => {
    const name = newName.trim();
    if (!name) return;
    setError(null);
    try {
      const created = await createCollection(name);
      setCategories((prev) => [...prev, created]);
      setSelected((prev) => new Set(prev).add(created.id));
      setNewName("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "新建分类失败");
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const ids = Array.from(selected);
      if (isBatch && workIds) {
        await batchWorks({
          work_ids: workIds,
          action: "add_to_collections",
          collection_ids: ids,
        });
        onSaved(ids);
      } else if (workId !== undefined) {
        const res = await setWorkCollections(workId, ids);
        onSaved(res.collection_ids);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存分类失败");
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
        className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-outline-variant/70 bg-surface-container-high p-5 shadow-2xl"
      >
        <div>
          <h3 className="text-sm font-semibold text-on-surface">设置分类</h3>
          <p className="mt-0.5 truncate text-xs text-on-surface-variant">
            {workTitle}
          </p>
        </div>

        {loading ? (
          <div className="py-6 text-center text-xs text-on-surface-variant">
            加载中…
          </div>
        ) : categories.length === 0 ? (
          <div className="flex flex-col items-center gap-1.5 py-5 text-center text-xs text-on-surface-variant">
            <FolderPlus className="h-6 w-6 opacity-50" />
            <span>还没有自定义分类，可在下方新建</span>
          </div>
        ) : (
          <div className="flex max-h-60 flex-col gap-1 overflow-y-auto pr-1">
            {categories.map((cat) => {
              const checked = selected.has(cat.id);
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => toggleId(cat.id)}
                  className={`flex cursor-pointer items-center justify-between rounded-xl px-3 py-2 text-left text-xs transition-colors ${
                    checked
                      ? "bg-secondary-container text-on-secondary-container"
                      : "bg-surface-container text-on-surface hover:bg-surface-container-highest"
                  }`}
                >
                  <span className="truncate font-medium">{cat.name}</span>
                  <span
                    className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      checked
                        ? "border-primary bg-primary text-on-primary"
                        : "border-outline-variant"
                    }`}
                  >
                    {checked && <Check className="h-3 w-3" strokeWidth={3} />}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* 就地新建分类 */}
        <div className="flex items-center gap-1.5 pt-1">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleQuickCreate();
              }
            }}
            placeholder="新建分类名…"
            className="h-8 flex-1 rounded-full bg-surface-container px-3 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
          />
          <button
            type="button"
            disabled={!newName.trim()}
            onClick={() => void handleQuickCreate()}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-surface-container text-on-surface hover:bg-surface-container-highest disabled:opacity-40"
            title="新建分类"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {error && <p className="text-[11px] text-error">{error}</p>}

        <div className="mt-1 flex justify-end gap-2">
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
            确定
          </button>
        </div>
      </div>
    </div>
  );
}
