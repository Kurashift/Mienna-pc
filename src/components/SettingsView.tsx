import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FolderPlus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wrench,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import {
  createRoot,
  deleteRoot,
  fetchHiddenWorks,
  pickFolderDialog,
  setWorkHidden,
  triggerScan,
  updateRoot,
  type HiddenWorkItem,
  type LibraryRootItem,
} from "../api/client";
import {
  BackendStatusPanel,
  type HealthState,
} from "./BackendStatusPanel";
import { LanSyncPanel } from "./LanSyncPanel";
import { LibraryToolsView } from "./LibraryToolsView";

interface SettingsViewProps {
  roots: LibraryRootItem[];
  health: HealthState;
  onRefreshHealth: () => void;
  onRootsChanged: () => void;
  onOpenImport: () => void;
  onNotify: (msg: string) => void;
  refreshSignal: number;
}

export function SettingsView({
  roots,
  health,
  onRefreshHealth,
  onRootsChanged,
  onOpenImport,
  onNotify,
  refreshSignal,
}: SettingsViewProps) {
  const [manualPath, setManualPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanningId, setScanningId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [hiddenWorks, setHiddenWorks] = useState<HiddenWorkItem[]>([]);
  const [toolsExpanded, setToolsExpanded] = useState(false);

  const loadHidden = useCallback(async () => {
    try {
      const list = await fetchHiddenWorks();
      setHiddenWorks(list);
    } catch {
      // 忽略
    }
  }, []);

  useEffect(() => {
    void loadHidden();
  }, [loadHidden, refreshSignal]);

  const handleAddByDialog = async () => {
    setErrorMsg(null);
    const chosen = await pickFolderDialog();
    if (!chosen) return;
    setBusy(true);
    try {
      await createRoot({
        path: chosen,
        watch_enabled: true,
        scan_immediately: true,
      });
      onRootsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddManual = async (e: React.FormEvent) => {
    e.preventDefault();
    const p = manualPath.trim();
    if (!p) return;
    setErrorMsg(null);
    setBusy(true);
    try {
      await createRoot({
        path: p,
        watch_enabled: true,
        scan_immediately: true,
      });
      setManualPath("");
      onRootsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleScanRoot = async (rootId: number) => {
    setScanningId(rootId);
    setErrorMsg(null);
    try {
      await triggerScan(rootId);
      onRootsChanged();
      onNotify("目录扫描完成");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setScanningId(null);
    }
  };

  const handleToggleWatch = async (root: LibraryRootItem) => {
    setErrorMsg(null);
    try {
      await updateRoot(root.id, { watch_enabled: !root.watch_enabled });
      onRootsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteRoot = async (root: LibraryRootItem) => {
    setErrorMsg(null);
    try {
      await deleteRoot(root.id);
      onRootsChanged();
      onNotify(`已关闭目录索引「${root.name}」（未改动本地文件）`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRestoreHidden = async (item: HiddenWorkItem) => {
    try {
      await setWorkHidden(item.id, false);
      onRootsChanged();
      void loadHidden();
      onNotify(`已恢复显示「${item.display_title}」`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "恢复失败");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-outline-variant/60 bg-surface-container-lowest/70 px-6">
        <h1 className="text-base font-semibold text-on-surface">设置</h1>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto p-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-6">
          {/* 本地书库根目录 */}
          <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2 className="text-sm font-medium text-on-surface">
                本地书库根目录（{roots.length}）
              </h2>

              {isTauri() && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleAddByDialog()}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  选择目录
                </button>
              )}
            </div>

            <form
              onSubmit={(e) => void handleAddManual(e)}
              className="mb-4 flex gap-2"
            >
              <input
                type="text"
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                placeholder="输入或粘贴本地漫画目录绝对路径，例如 D:\Mihon\local"
                className="h-9 flex-1 rounded-full bg-surface-container-high px-4 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/70 focus:bg-surface-container-highest focus:outline-none"
              />
              <button
                type="submit"
                disabled={busy || !manualPath.trim()}
                className="cursor-pointer rounded-full bg-surface-container-high px-4 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest disabled:opacity-50"
              >
                {busy ? "扫描中…" : "添加"}
              </button>
            </form>

            {errorMsg && (
              <div className="mb-3 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
                {errorMsg}
              </div>
            )}

            {roots.length === 0 ? (
              <div className="py-6 text-center text-xs text-on-surface-variant">
                尚未配置根目录
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-outline-variant/40">
                {roots.map((root) => {
                  const parentRoot =
                    root.nested_under_root_id !== null
                      ? roots.find((r) => r.id === root.nested_under_root_id)
                      : undefined;
                  return (
                    <div
                      key={root.id}
                      className="flex flex-col gap-2 py-3 first:pt-1 last:pb-1"
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-on-surface">
                              {root.name}
                            </span>
                            <span className="text-[11px] text-on-surface-variant">
                              {root.work_count} 作品 · {root.chapter_count} 篇
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-on-surface-variant/80 select-text">
                            {root.path}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleToggleWatch(root)}
                            title={
                              root.watch_enabled
                                ? "已开启自动监听"
                                : "已关闭自动监听"
                            }
                            className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
                              root.watch_enabled
                                ? "bg-secondary-container text-on-secondary-container"
                                : "bg-surface-container-high text-on-surface-variant"
                            }`}
                          >
                            {root.watch_enabled ? (
                              <Eye className="h-3.5 w-3.5" />
                            ) : (
                              <EyeOff className="h-3.5 w-3.5" />
                            )}
                          </button>

                          <button
                            type="button"
                            disabled={scanningId === root.id}
                            onClick={() => void handleScanRoot(root.id)}
                            title="立即扫描该目录"
                            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 ${
                                scanningId === root.id ? "animate-spin" : ""
                              }`}
                            />
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDeleteRoot(root)}
                            title="关闭此目录索引（不删除磁盘文件）"
                            className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-error-container hover:text-on-error-container"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* 检测到嵌套子根目录时给出明确提示和一键关闭 */}
                      {parentRoot && (
                        <div className="flex items-center justify-between gap-3 rounded-xl bg-error-container/40 px-3 py-2 text-xs text-on-error-container">
                          <span className="flex items-center gap-1.5">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                            该目录已是主库「{parentRoot.name}」的子目录，会造成重复显示
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleDeleteRoot(root)}
                            className="shrink-0 cursor-pointer rounded-full bg-error-container px-3 py-1 text-[11px] font-medium text-on-error-container hover:opacity-90"
                          >
                            关闭重复索引（不动文件）
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* 已隐藏作品管理（前端/索引隐藏，绝不动磁盘） */}
          {hiddenWorks.length > 0 && (
            <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
              <h2 className="mb-3 text-sm font-medium text-on-surface">
                已隐藏作品（{hiddenWorks.length}）
              </h2>
              <div className="flex flex-col divide-y divide-outline-variant/40">
                {hiddenWorks.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-on-surface">
                        {item.display_title}
                      </div>
                      <div className="truncate font-mono text-[11px] text-on-surface-variant/75">
                        {item.root_name} / {item.rel_path} · {item.chapter_count}{" "}
                        篇
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRestoreHidden(item)}
                      className="flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1 text-xs text-on-surface hover:bg-surface-container-highest"
                    >
                      <RotateCcw className="h-3 w-3" />
                      恢复显示
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* 局域网访问与手机 Mihon 同步 */}
          <LanSyncPanel />

          {/* 收纳的书库维护工具（导入、译名互通、去重合并、操作日志） */}
          <section className="overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-low">
            <button
              type="button"
              onClick={() => setToolsExpanded((v) => !v)}
              className="flex w-full cursor-pointer items-center justify-between px-5 py-4 text-left hover:bg-surface-container-high/50"
            >
              <span className="flex items-center gap-2 text-sm font-medium text-on-surface">
                <Wrench className="h-4 w-4 text-primary" />
                书库维护工具（导入 · 译名互通 · 去重 · 操作日志）
              </span>
              {toolsExpanded ? (
                <ChevronDown className="h-4 w-4 text-on-surface-variant" />
              ) : (
                <ChevronRight className="h-4 w-4 text-on-surface-variant" />
              )}
            </button>
            {toolsExpanded && (
              <div className="border-t border-outline-variant/50">
                <LibraryToolsView
                  onOpenImport={onOpenImport}
                  onDataChanged={onRootsChanged}
                  onNotify={onNotify}
                />
              </div>
            )}
          </section>

          <BackendStatusPanel health={health} onRefresh={onRefreshHealth} />
        </div>
      </div>
    </div>
  );
}
