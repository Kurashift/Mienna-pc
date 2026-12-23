import { useCallback, useEffect, useRef, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import {
  Check,
  ChevronDown,
  FileArchive,
  FolderPlus,
  Upload,
  X,
} from "lucide-react";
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
  const [rootMenuOpen, setRootMenuOpen] = useState(false);
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const [targetSubdir, setTargetSubdir] = useState("");
  const [strategy, setStrategy] = useState<FolderImportStrategy>("keep_dir");
  const [deleteSource, setDeleteSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  useEffect(() => {
    if (!rootMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (rootMenuRef.current?.contains(e.target as Node)) return;
      setRootMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [rootMenuOpen]);

  const appendPaths = useCallback((incoming: string[]) => {
    setPaths((prev) => {
      const set = new Set(prev);
      for (const p of incoming) {
        const trimmed = p.trim();
        if (trimmed) set.add(trimmed);
      }
      return Array.from(set);
    });
  }, []);

  // 监听窗口级 Tauri 原生拖放追加事件：弹窗已打开时继续拖入文件/文件夹也会实时追加
  useEffect(() => {
    const onHover = (ev: Event) => {
      setDragActive(Boolean((ev as CustomEvent<boolean>).detail));
    };
    const onDropPaths = (ev: Event) => {
      const dropped = (ev as CustomEvent<string[]>).detail;
      if (Array.isArray(dropped) && dropped.length > 0) {
        appendPaths(dropped);
      }
      setDragActive(false);
    };
    window.addEventListener("mienna:import-drag-hover", onHover);
    window.addEventListener("mienna:import-drop-paths", onDropPaths);
    return () => {
      window.removeEventListener("mienna:import-drag-hover", onHover);
      window.removeEventListener("mienna:import-drop-paths", onDropPaths);
    };
  }, [appendPaths]);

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
      {...backdropCloseProps(onClose)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex w-full max-w-xl flex-col gap-4 rounded-2xl border bg-surface-container-high p-5 shadow-2xl transition-colors ${
          dragActive
            ? "border-primary ring-2 ring-primary/40"
            : "border-outline-variant/60"
        }`}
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

        {/* 弹窗内显式拖拽投放区 + 待导入列表 */}
        <div
          className={`flex flex-col gap-2 rounded-xl border border-dashed p-3 transition-colors ${
            dragActive
              ? "border-primary bg-primary/10"
              : "border-outline-variant/60 bg-surface-container/60"
          }`}
        >
          {paths.length > 0 ? (
            <div className="max-h-36 overflow-y-auto rounded-lg bg-surface-container p-1.5">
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
            <div className="flex flex-col items-center justify-center gap-1 py-4 text-center text-xs text-on-surface-variant">
              <Upload
                className={`h-5 w-5 transition-colors ${
                  dragActive ? "text-primary" : "text-on-surface-variant/75"
                }`}
              />
              <span className={dragActive ? "font-medium text-primary" : ""}>
                {dragActive
                  ? "松开即可加入待导入列表"
                  : "将文件夹、CBZ/ZIP/RAR/7Z/PDF/EPUB 拖到这里"}
              </span>
            </div>
          )}

          {paths.length > 0 && dragActive && (
            <div className="text-center text-[11px] font-medium text-primary">
              松开以继续追加到列表
            </div>
          )}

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
              placeholder="或粘贴本地绝对路径后回车"
              className="h-8 flex-1 rounded-full bg-surface-container px-3.5 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/65 focus:bg-surface-container-highest focus:outline-none"
            />
            <button
              type="button"
              onClick={handleAddManual}
              className="cursor-pointer rounded-full bg-surface-container px-3.5 text-xs text-on-surface hover:bg-surface-container-highest"
            >
              加入
            </button>
          </div>
        </div>

        {/* 目标书库与策略 */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1 text-xs">
            <span className="text-on-surface-variant">目标根目录</span>
            <div ref={rootMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setRootMenuOpen((v) => !v)}
                className="flex h-9 w-full cursor-pointer items-center justify-between gap-2 rounded-xl bg-surface-container px-3 text-left text-on-surface transition-colors hover:bg-surface-container-highest"
              >
                <span className="truncate">
                  {roots.find((r) => r.id === rootId)?.name ?? "选择根目录"}
                </span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-70" />
              </button>
              {rootMenuOpen && (
                <div className="absolute top-10 right-0 left-0 z-30 flex max-h-48 flex-col overflow-y-auto rounded-xl border border-outline-variant/50 bg-surface-container-high p-1 shadow-xl">
                  {roots.map((r) => {
                    const active = r.id === rootId;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => {
                          setRootId(r.id);
                          setRootMenuOpen(false);
                        }}
                        className={`flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                          active
                            ? "bg-secondary-container font-medium text-on-secondary-container"
                            : "text-on-surface hover:bg-surface-container-highest"
                        }`}
                      >
                        <span className="truncate">{r.name}</span>
                        {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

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
