import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FolderPlus,
  Keyboard,
  Power,
  RefreshCw,
  RotateCcw,
  Trash2,
  Wrench,
} from "lucide-react";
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
  SHORTCUT_DEFS,
  formatShortcutLabel,
  keyboardEventToBinding,
  useCloseBehavior,
  useShortcuts,
  type CloseBehavior,
  type ShortcutAction,
} from "../shortcuts";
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
}: SettingsViewProps) {
  const [manualPath, setManualPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanningId, setScanningId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toolsExpanded, setToolsExpanded] = useState(false);

  const { shortcuts, updateShortcut, resetShortcuts } = useShortcuts();
  const [recordingAction, setRecordingAction] = useState<ShortcutAction | null>(
    null,
  );
  const [closeBehavior, setCloseBehavior] = useCloseBehavior();

  // 快捷键录制模式：捕获阶段拦截，避免触发全局全屏/随机等热键
  useEffect(() => {
    if (!recordingAction) return;
    const onCaptureKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        setRecordingAction(null);
        return;
      }
      const binding = keyboardEventToBinding(e);
      if (!binding) return;
      updateShortcut(recordingAction, binding);
      setRecordingAction(null);
      onNotify(`已更新快捷键为 ${formatShortcutLabel(binding)}`);
    };
    window.addEventListener("keydown", onCaptureKey, true);
    return () => window.removeEventListener("keydown", onCaptureKey, true);
  }, [recordingAction, updateShortcut, onNotify]);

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
                              {root.work_count} 作者 · {root.chapter_count} 篇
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

          {/* 关闭窗口行为（最小化到系统托盘 / 直接退出 / 每次询问） */}
          <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Power className="h-4 w-4 text-primary" />
                <h2 className="text-sm font-medium text-on-surface">
                  关闭窗口行为
                </h2>
              </div>
              <div className="flex items-center rounded-full bg-surface-container p-0.5">
                {(
                  [
                    { id: "ask", label: "每次询问" },
                    { id: "tray", label: "最小化到托盘" },
                    { id: "exit", label: "直接退出" },
                  ] as Array<{ id: CloseBehavior; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setCloseBehavior(opt.id)}
                    className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      closeBehavior === opt.id
                        ? "bg-secondary-container text-on-secondary-container"
                        : "text-on-surface-variant hover:text-on-surface"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-xs text-on-surface-variant">
              最小化到托盘后，点击任务栏右下角 Mienna 图标可秒速恢复窗口，右键托盘图标可彻底退出。
            </p>
          </section>

          {/* 快捷键速查与自定义 */}
          <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Keyboard className="h-4 w-4 text-primary" />
                <h2 className="text-sm font-medium text-on-surface">
                  快捷键（点击按键可修改）
                </h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  setRecordingAction(null);
                  resetShortcuts();
                  onNotify("已恢复默认快捷键");
                }}
                className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                <RotateCcw className="h-3 w-3" />
                恢复默认
              </button>
            </div>

            <div className="grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2">
              {SHORTCUT_DEFS.map((def) => {
                const isRecording = recordingAction === def.action;
                const current = shortcuts[def.action];
                return (
                  <div
                    key={def.action}
                    className="flex items-center justify-between gap-2 border-b border-outline-variant/30 py-2"
                  >
                    <span className="text-xs text-on-surface">{def.label}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setRecordingAction(isRecording ? null : def.action)
                      }
                      className={`min-w-16 cursor-pointer rounded-lg px-2.5 py-1 text-center font-mono text-[11px] font-medium transition-colors ${
                        isRecording
                          ? "bg-primary text-on-primary"
                          : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                      }`}
                    >
                      {isRecording ? "请按键…" : formatShortcutLabel(current)}
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="mt-3 rounded-xl bg-surface-container px-3.5 py-2.5 text-[11px] leading-relaxed text-on-surface-variant">
              基础操作：方向键 / A / D / 空格 / 滚轮翻页 · Ctrl+滚轮 或 +/-
              缩放 · 0 还原缩放 · 双击画面全屏 · Esc 返回
            </div>
          </section>

          <LanSyncPanel />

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
