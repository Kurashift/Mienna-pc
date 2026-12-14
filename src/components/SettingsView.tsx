import { useState } from "react";
import { Eye, EyeOff, FolderPlus, RefreshCw, Trash2 } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import {
  createRoot,
  deleteRoot,
  pickFolderDialog,
  triggerScan,
  updateRoot,
  type LibraryRootItem,
} from "../api/client";
import {
  BackendStatusPanel,
  type HealthState,
} from "./BackendStatusPanel";
import { LanSyncPanel } from "./LanSyncPanel";

interface SettingsViewProps {
  roots: LibraryRootItem[];
  health: HealthState;
  onRefreshHealth: () => void;
  onRootsChanged: () => void;
}

export function SettingsView({
  roots,
  health,
  onRefreshHealth,
  onRootsChanged,
}: SettingsViewProps) {
  const [manualPath, setManualPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanningId, setScanningId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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

  const handleDeleteRoot = async (rootId: number) => {
    setErrorMsg(null);
    try {
      await deleteRoot(rootId);
      onRootsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-outline-variant/60 bg-surface-container-lowest/70 px-6">
        <h1 className="text-base font-semibold text-on-surface">设置与书库根目录</h1>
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

            {/* 路径输入栏（浏览器模式必填，桌面端也支持快速粘贴路径） */}
            <form onSubmit={(e) => void handleAddManual(e)} className="mb-4 flex gap-2">
              <input
                type="text"
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                placeholder="输入或粘贴本地漫画目录绝对路径，例如 E:\Doujin"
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
                {roots.map((root) => (
                  <div
                    key={root.id}
                    className="flex items-center justify-between gap-4 py-3 first:pt-1 last:pb-1"
                  >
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
                        title={root.watch_enabled ? "已开启自动监听" : "已关闭自动监听"}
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
                        onClick={() => void handleDeleteRoot(root.id)}
                        title="从书库移除（不删除磁盘文件）"
                        className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-surface-container-high text-on-surface-variant hover:bg-error-container hover:text-on-error-container"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <LanSyncPanel />

          <BackendStatusPanel health={health} onRefresh={onRefreshHealth} />
        </div>
      </div>
    </div>
  );
}
