import { useState } from "react";
import { FileArchive, FolderPlus, Upload, X } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import {
  importLocalPaths,
  pickImportSourcesDialog,
  type FolderImportStrategy,
  type LibraryRootItem,
} from "../api/client";

interface ImportModalProps {
  roots: LibraryRootItem[];
  initialPaths: string[];
  onClose: () => void;
  onImported: (message: string) => void;
}

export function ImportModal({
  roots,
  initialPaths,
  onClose,
  onImported,
}: ImportModalProps) {
  const [paths, setPaths] = useState<string[]>(initialPaths);
  const [manualInput, setManualInput] = useState("");
  const [rootId, setRootId] = useState<number>(roots[0]?.id ?? 0);
  const [targetSubdir, setTargetSubdir] = useState("");
  const [strategy, setStrategy] = useState<FolderImportStrategy>("keep_dir");
  const [deleteSource, setDeleteSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const appendPaths = (incoming: string[]) => {
    setPaths((prev) => {
      const set = new Set(prev);
      for (const p of incoming) {
        const trimmed = p.trim();
        if (trimmed) set.add(trimmed);
      }
      return Array.from(set);
    });
  };

  const handlePick = async (directory: boolean) => {
    const selected = await pickImportSourcesDialog(directory);
    if (selected.length > 0) appendPaths(selected);
  };

  const handleAddManual = () => {
    const lines = manualInput
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      appendPaths(lines);
      setManualInput("");
    }
  };

  const handleSubmit = async () => {
    if (!rootId || paths.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const res = await importLocalPaths({
        root_id: rootId,
        source_paths: paths,
        target_subdir: targetSubdir.trim() || undefined,
        folder_strategy: strategy,
        delete_source: deleteSource,
      });
      const trashNote =
        res.trashed_sources > 0 ? `，源已移入回收站 ${res.trashed_sources} 项` : "";
      onImported(`已导入 ${res.imported_count} 项${trashNote}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex w-full max-w-xl flex-col gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Upload className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold text-on-surface">导入到本地书库</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 添加来源按钮 */}
        <div className="flex flex-wrap items-center gap-2">
          {isTauri() && (
            <>
              <button
                type="button"
                onClick={() => void handlePick(false)}
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
              >
                <FileArchive className="h-3.5 w-3.5 text-primary" />
                选择归档 / PDF / EPUB
              </button>
              <button
                type="button"
                onClick={() => void handlePick(true)}
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
              >
                <FolderPlus className="h-3.5 w-3.5 text-primary" />
                选择图片文件夹
              </button>
            </>
          )}
        </div>

        {/* 待导入列表 */}
        {paths.length > 0 ? (
          <div className="max-h-36 overflow-y-auto rounded-xl bg-surface-container p-2">
            {paths.map((p) => (
              <div
                key={p}
                className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs hover:bg-surface-container-high"
              >
                <span className="truncate font-mono text-on-surface" title={p}>
                  {p}
                </span>
                <button
                  type="button"
                  onClick={() => setPaths((prev) => prev.filter((item) => item !== p))}
                  className="shrink-0 cursor-pointer text-on-surface-variant hover:text-error"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex gap-2">
            <input
              type="text"
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddManual();
                }
              }}
              placeholder="拖放文件/文件夹到窗口，或粘贴绝对路径后回车"
              className="h-9 flex-1 rounded-full bg-surface-container px-3.5 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:outline-none"
            />
            <button
              type="button"
              onClick={handleAddManual}
              className="cursor-pointer rounded-full bg-surface-container px-3.5 text-xs text-on-surface hover:bg-surface-container-highest"
            >
              加入
            </button>
          </div>
        )}

        {/* 目标书库与策略 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-on-surface-variant">目标根目录</span>
            <select
              value={rootId}
              onChange={(e) => setRootId(Number(e.target.value))}
              className="h-9 rounded-xl bg-surface-container px-3 text-on-surface focus:outline-none"
            >
              {roots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="text-on-surface-variant">目标子目录（可选，如作者名）</span>
            <input
              type="text"
              value={targetSubdir}
              onChange={(e) => setTargetSubdir(e.target.value)}
              placeholder="留空则直接放入根目录"
              className="h-9 rounded-xl bg-surface-container px-3 text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-container p-3 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-on-surface-variant">图片文件夹策略</span>
            <button
              type="button"
              onClick={() => setStrategy("keep_dir")}
              className={`cursor-pointer rounded-full px-3 py-1 font-medium ${
                strategy === "keep_dir"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              保留文件夹
            </button>
            <button
              type="button"
              onClick={() => setStrategy("pack_cbz")}
              className={`cursor-pointer rounded-full px-3 py-1 font-medium ${
                strategy === "pack_cbz"
                  ? "bg-secondary-container text-on-secondary-container"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              无损打包 CBZ
            </button>
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 text-on-surface-variant">
            <input
              type="checkbox"
              checked={deleteSource}
              onChange={(e) => setDeleteSource(e.target.checked)}
              className="accent-primary"
            />
            <span>校验入库后将源移入回收站</span>
          </label>
        </div>

        {error && (
          <div className="rounded-xl bg-error-container/70 px-3.5 py-2 text-xs text-on-error-container">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-full bg-surface-container px-4 py-2 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
          >
            取消
          </button>
          <button
            type="button"
            disabled={busy || paths.length === 0 || !rootId}
            onClick={() => void handleSubmit()}
            className="cursor-pointer rounded-full bg-primary px-5 py-2 text-xs font-semibold text-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "导入并校验中…" : `开始导入（${paths.length}）`}
          </button>
        </div>
      </div>
    </div>
  );
}
