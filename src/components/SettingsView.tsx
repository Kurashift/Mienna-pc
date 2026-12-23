import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import {
  AlertTriangle,
  ArchiveRestore,
  ArrowLeft,
  ChevronRight,
  Cloud,
  Code2,
  Download,
  Eye,
  EyeOff,
  FolderPlus,
  HardDrive,
  Info,
  Keyboard,
  Languages,
  Mouse,
  Palette,
  Plus,
  RefreshCw,
  Repeat,
  RotateCcw,
  Sliders,
  Trash2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import {
  createRoot,
  deleteRoot,
  exportTachibkDownload,
  fetchSafetySnapshots,
  importTachibkFile,
  importTachibkFromPath,
  pickFolderDialog,
  restoreSafetySnapshot,
  triggerScan,
  updateRoot,
  type LibraryRootItem,
  type SafetySnapshotItem,
  type TachibkImportReport,
} from "../api/client";
import {
  MAX_SHORTCUT_SLOTS,
  SHORTCUT_DEFS,
  SHORTCUT_GROUPS,
  formatShortcutLabel,
  keyboardEventToBinding,
  useCloseBehavior,
  useMouseGesturePrefs,
  useShortcuts,
  type CloseBehavior,
  type MouseGesturePrefs,
  type ShortcutAction,
} from "../shortcuts";
import { AboutPanel } from "./AboutPanel";
import { AppearancePanel } from "./AppearancePanel";
import type { AppThemeId, AppearanceSettings, ThemeMode } from "../theme";
import {
  BackendStatusPanel,
  type HealthState,
} from "./BackendStatusPanel";
import type { AppUpdaterController } from "../hooks/useAppUpdater";
import { LanSyncPanel } from "./LanSyncPanel";
import { LibraryToolsView } from "./LibraryToolsView";
import { LocalFolderIcon } from "./MihonIcons";

const LOOP_LOCAL_CHAPTERS_KEY = "mienna.reader.loopLocalChapters";

function loadLoopLocalChapters(): boolean {
  try {
    return localStorage.getItem(LOOP_LOCAL_CHAPTERS_KEY) !== "0";
  } catch {
    return true;
  }
}

export type SettingsCategory =
  | "library"
  | "appearance"
  | "general"
  | "data"
  | "advanced"
  | "about";
export type DataSubPage =
  | "index"
  | "sync"
  | "translations"
  | "backup"
  | "maintenance";

export interface SettingsNavigationTarget {
  category: SettingsCategory;
  dataSubPage?: DataSubPage;
  token: number;
}

interface SettingsViewProps {
  roots: LibraryRootItem[];
  health: HealthState;
  updater: AppUpdaterController;
  appearance: {
    settings: AppearanceSettings;
    isDark: boolean;
    setMode: (mode: ThemeMode) => void;
    setAppTheme: (theme: AppThemeId) => void;
    setAmoled: (amoled: boolean) => void;
  };
  onRefreshHealth: () => void;
  onRootsChanged: () => void;
  onOpenImport: () => void;
  onNotify: (msg: string) => void;
  refreshSignal: number;
  initialNavigation?: SettingsNavigationTarget | null;
}

const SETTINGS_CATEGORIES: Array<{
  id: SettingsCategory;
  label: string;
  icon: ComponentType<{ className?: string }>;
}> = [
  { id: "library", label: "藏库", icon: LocalFolderIcon },
  { id: "appearance", label: "外观", icon: Palette },
  { id: "general", label: "常规", icon: Sliders },
  { id: "data", label: "数据与存储", icon: HardDrive },
  { id: "advanced", label: "高级", icon: Code2 },
  { id: "about", label: "关于", icon: Info },
];

export function SettingsView({
  roots,
  health,
  updater,
  appearance,
  onRefreshHealth,
  onRootsChanged,
  onOpenImport,
  onNotify,
  initialNavigation,
}: SettingsViewProps) {
  const [category, setCategory] = useState<SettingsCategory>(
    initialNavigation?.category ?? "library",
  );
  const [dataSubPage, setDataSubPage] = useState<DataSubPage>(
    initialNavigation?.dataSubPage ?? "index",
  );

  useEffect(() => {
    if (!initialNavigation) return;
    setCategory(initialNavigation.category);
    if (initialNavigation.category === "data") {
      setDataSubPage(initialNavigation.dataSubPage ?? "index");
    }
  }, [initialNavigation]);

  // 书库目录状态
  const [manualPath, setManualPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanningId, setScanningId] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 常规：快捷键（左手 / 右手 / 小键盘三槽绑定）、鼠标手势与关闭行为
  const { shortcuts, updateShortcut, removeShortcutSlot, resetShortcuts } =
    useShortcuts();
  const [mousePrefs, updateMousePrefs] = useMouseGesturePrefs();
  const [recordingSlot, setRecordingSlot] = useState<{
    action: ShortcutAction;
    slotIndex: number;
  } | null>(null);
  const [closeBehavior, setCloseBehavior] = useCloseBehavior();
  const [loopLocalChapters, setLoopLocalChapters] = useState<boolean>(
    loadLoopLocalChapters,
  );
  const toggleLoopLocalChapters = () => {
    setLoopLocalChapters((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LOOP_LOCAL_CHAPTERS_KEY, next ? "1" : "0");
      } catch {
        // 忽略
      }
      window.dispatchEvent(new Event("mienna:reader-prefs-changed"));
      return next;
    });
  };

  // 数据与存储：.tachibk 备份与恢复 + 同步前自动安全快照
  const tachibkInputRef = useRef<HTMLInputElement | null>(null);
  const [tachibkDragActive, setTachibkDragActive] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupReport, setBackupReport] = useState<TachibkImportReport | null>(
    null,
  );
  const [safetySnapshots, setSafetySnapshots] = useState<SafetySnapshotItem[]>(
    [],
  );
  const [restoringSnapshot, setRestoringSnapshot] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (category === "data" && dataSubPage === "backup") {
      void fetchSafetySnapshots()
        .then((items) => setSafetySnapshots(items))
        .catch(() => {});
    }
  }, [category, dataSubPage]);

  const handleRestoreSafetySnapshot = async (filename: string) => {
    setRestoringSnapshot(filename);
    setBackupError(null);
    setBackupReport(null);
    try {
      const report = await restoreSafetySnapshot(filename);
      setBackupReport(report);
      onRootsChanged();
      onNotify("已从同步前自动快照还原");
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringSnapshot(null);
    }
  };

  // 快捷键录制模式：捕获阶段拦截
  useEffect(() => {
    if (!recordingSlot) return;
    const onCaptureKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        setRecordingSlot(null);
        return;
      }
      const binding = keyboardEventToBinding(e);
      if (!binding) return;
      updateShortcut(recordingSlot.action, binding, recordingSlot.slotIndex);
      setRecordingSlot(null);
      onNotify(`已更新为 ${formatShortcutLabel(binding)}`);
    };
    window.addEventListener("keydown", onCaptureKey, true);
    return () => window.removeEventListener("keydown", onCaptureKey, true);
  }, [recordingSlot, updateShortcut, onNotify]);

  const handleSelectCategory = (next: SettingsCategory) => {
    setCategory(next);
    if (next === "data") {
      setDataSubPage("index");
    }
  };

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
      onNotify("扫描完成");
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
      onNotify(`已移除目录索引「${root.name}」`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleImportTachibk = async (file: File) => {
    setBackupBusy(true);
    setBackupError(null);
    setBackupReport(null);
    try {
      const rep = await importTachibkFile(file);
      setBackupReport(rep);
      onRootsChanged();
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportTachibkPath = useCallback(
    async (filePath: string) => {
      setBackupBusy(true);
      setBackupError(null);
      setBackupReport(null);
      try {
        const rep = await importTachibkFromPath(filePath);
        setBackupReport(rep);
        onRootsChanged();
        onNotify(`已还原备份：匹配作品 ${rep.matched_works}/${rep.local_works_in_backup}`);
      } catch (err) {
        setBackupError(err instanceof Error ? err.message : String(err));
      } finally {
        setBackupBusy(false);
      }
    },
    [onRootsChanged, onNotify],
  );

  // 监听来自 App.tsx 的 Tauri 原生 .tachibk 备份拖放还原事件
  useEffect(() => {
    if (category !== "data" || dataSubPage !== "backup") return;
    const onHover = (ev: Event) => {
      setTachibkDragActive(Boolean((ev as CustomEvent<boolean>).detail));
    };
    const onDrop = (ev: Event) => {
      const filePath = (ev as CustomEvent<string>).detail;
      setTachibkDragActive(false);
      if (typeof filePath === "string" && filePath.trim()) {
        void handleImportTachibkPath(filePath);
      }
    };
    window.addEventListener("mienna:tachibk-drag-hover", onHover);
    window.addEventListener("mienna:tachibk-drop-file", onDrop);
    return () => {
      window.removeEventListener("mienna:tachibk-drag-hover", onHover);
      window.removeEventListener("mienna:tachibk-drop-file", onDrop);
      setTachibkDragActive(false);
    };
  }, [category, dataSubPage, handleImportTachibkPath]);

  const handleExportTachibk = async () => {
    setBackupBusy(true);
    setBackupError(null);
    try {
      await exportTachibkDownload();
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* 左侧 Mihon 同款分类目录 */}
      <aside className="flex w-56 shrink-0 flex-col border-r border-outline-variant/50 bg-surface-container-lowest/60 px-3 py-5">
        <h1 className="mb-4 px-3 text-base font-semibold text-on-surface">
          设置
        </h1>
        <nav className="flex flex-col gap-1" aria-label="设置分类">
          {SETTINGS_CATEGORIES.map(({ id, label, icon: Icon }) => {
            const active = category === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => handleSelectCategory(id)}
                className={`flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition-colors ${
                  active
                    ? "bg-secondary-container font-medium text-on-secondary-container"
                    : "text-on-surface-variant hover:bg-surface-container-high/70 hover:text-on-surface"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="flex-1">{label}</span>
                {id === "about" && updater.hasUnignoredUpdate && (
                  <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                )}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* 右侧专注内容区 */}
      <main className="min-h-0 flex-1 overflow-y-auto px-8 py-6">
        <div className="mx-auto w-full max-w-2xl">
          {/* 1. 藏库 */}
          {category === "library" && (
            <div className="flex flex-col gap-5">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-base font-semibold text-on-surface">
                  藏库
                </h2>
                {isTauri() && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleAddByDialog()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90 disabled:opacity-60"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    添加目录
                  </button>
                )}
              </div>

              <section className="rounded-2xl bg-surface-container-low p-5">
                <form
                  onSubmit={(e) => void handleAddManual(e)}
                  className="mb-4 flex gap-2"
                >
                  <input
                    type="text"
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                    placeholder="本地目录绝对路径，例如 D:\Mihon\local"
                    className="h-9 flex-1 rounded-xl bg-surface-container-high px-3.5 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busy || !manualPath.trim()}
                    className="cursor-pointer rounded-xl bg-surface-container-high px-4 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                  >
                    {busy ? "扫描中…" : "添加"}
                  </button>
                </form>

                {errorMsg && (
                  <div className="mb-3 rounded-xl bg-error-container/60 px-3.5 py-2 text-xs text-on-error-container">
                    {errorMsg}
                  </div>
                )}

                {roots.length === 0 ? (
                  <div className="py-8 text-center text-xs text-on-surface-variant">
                    尚未添加藏库目录
                  </div>
                ) : (
                  <div className="flex flex-col divide-y divide-outline-variant/40">
                    {roots.map((root) => {
                      const parentRoot =
                        root.nested_under_root_id !== null
                          ? roots.find(
                              (r) => r.id === root.nested_under_root_id,
                            )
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
                                  {root.work_count} 作者 · {root.chapter_count}{" "}
                                  篇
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
                                    ? "自动监听已开启"
                                    : "自动监听已关闭"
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
                                title="立即扫描"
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
                                title="移除索引（不删本地文件）"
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
                                已包含在「{parentRoot.name}」内
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleDeleteRoot(root)}
                                className="shrink-0 cursor-pointer rounded-full bg-error-container px-3 py-1 text-[11px] font-medium text-on-error-container hover:opacity-90"
                              >
                                移除重复索引
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* 2. 外观（复刻 Mihon 主题模式、应用主题预览与纯黑深色模式） */}
          {category === "appearance" && (
            <AppearancePanel
              settings={appearance.settings}
              isDark={appearance.isDark}
              onChangeMode={appearance.setMode}
              onChangeAppTheme={appearance.setAppTheme}
              onChangeAmoled={appearance.setAmoled}
            />
          )}

          {/* 3. 常规（关闭行为与快捷键） */}
          {category === "general" && (
            <div className="flex flex-col gap-5">
              <h2 className="text-base font-semibold text-on-surface">常规</h2>

              <section className="rounded-2xl bg-surface-container-low p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-sm font-medium text-on-surface">
                    关闭窗口
                  </span>
                  <div className="flex items-center rounded-full bg-surface-container-high p-0.5">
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
              </section>

              <section className="rounded-2xl bg-surface-container-low p-5">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <Repeat className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-on-surface">
                        本地合集内循环
                      </div>
                      <div className="mt-0.5 text-xs text-on-surface-variant">
                        读完本地多篇合集的最后一篇后，切下一篇自动回到首篇
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={loopLocalChapters}
                    onClick={toggleLoopLocalChapters}
                    className={`relative h-6 w-10.5 shrink-0 cursor-pointer rounded-full transition-colors ${
                      loopLocalChapters
                        ? "bg-primary"
                        : "bg-surface-container-highest"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full transition-transform ${
                        loopLocalChapters
                          ? "translate-x-4.5 bg-on-primary"
                          : "translate-x-0 bg-on-surface-variant"
                      }`}
                    />
                  </button>
                </div>
              </section>

              <section className="rounded-2xl bg-surface-container-low p-5">
                <div className="mb-3.5 flex items-center gap-2">
                  <Mouse className="h-4 w-4 text-primary" />
                  <span className="text-sm font-medium text-on-surface">
                    鼠标手势
                  </span>
                </div>
                <div className="divide-y divide-outline-variant/25">
                  {(
                    [
                      {
                        key: "rightWheelRandom",
                        title: "双向随机",
                        gesture: "右键 + 滚轮上/下",
                        desc: "上滚普通随机，下滚珍藏随机",
                      },
                      {
                        key: "sideButtonsNav",
                        title: "侧键导航",
                        gesture: "后退 / 前进侧键",
                        desc: "阅读器切上下集，详情页返回",
                      },
                      {
                        key: "middleClickEpisodes",
                        title: "中键选集",
                        gesture: "滚轮按下",
                        desc: "阅读器开关选集抽屉",
                      },
                    ] as Array<{
                      key: keyof MouseGesturePrefs;
                      title: string;
                      gesture: string;
                      desc: string;
                    }>
                  ).map((item) => {
                    const enabled = mousePrefs[item.key];
                    return (
                      <div
                        key={item.key}
                        className="flex items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-medium text-on-surface">
                              {item.title}
                            </span>
                            <span className="rounded-md bg-surface-container-high px-2 py-0.5 font-mono text-[11px] text-on-surface-variant">
                              {item.gesture}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-on-surface-variant/80">
                            {item.desc}
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          onClick={() =>
                            updateMousePrefs({ [item.key]: !enabled })
                          }
                          className={`relative h-6 w-10.5 shrink-0 cursor-pointer rounded-full transition-colors ${
                            enabled
                              ? "bg-primary"
                              : "bg-surface-container-highest"
                          }`}
                        >
                          <span
                            className={`absolute top-0.5 left-0.5 h-5 w-5 rounded-full transition-transform ${
                              enabled
                                ? "translate-x-4.5 bg-on-primary"
                                : "translate-x-0 bg-on-surface-variant"
                            }`}
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="rounded-2xl bg-surface-container-low p-5">
                <div className="mb-4 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Keyboard className="h-4 w-4 text-primary" />
                    <span className="text-sm font-medium text-on-surface">
                      快捷键
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setRecordingSlot(null);
                      resetShortcuts();
                      onNotify("已恢复默认快捷键");
                    }}
                    className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3 py-1 text-xs text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
                  >
                    <RotateCcw className="h-3 w-3" />
                    恢复默认
                  </button>
                </div>

                {/* 固定方向与修饰层速查（三栏等宽对齐） */}
                <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="flex items-center justify-between rounded-xl bg-surface-container px-3 py-2 text-[11px]">
                    <span className="text-on-surface-variant">翻页与导航</span>
                    <span className="font-mono text-on-surface">WASD / 方向 / Num</span>
                  </div>
                  <div className="flex items-center justify-between rounded-xl bg-surface-container px-3 py-2 text-[11px]">
                    <span className="text-on-surface-variant">加速快翻</span>
                    <span className="font-mono text-on-surface">Shift + 方向</span>
                  </div>
                  <div className="flex items-center justify-between rounded-xl bg-surface-container px-3 py-2 text-[11px]">
                    <span className="text-on-surface-variant">画面缩放</span>
                    <span className="font-mono text-on-surface">Ctrl + 滚轮</span>
                  </div>
                </div>

                {/* 齐整三列槽位表头 */}
                <div className="grid grid-cols-[minmax(0,1fr)_88px_88px_88px] items-center gap-2 border-b border-outline-variant/40 pb-2 text-[11px] font-medium text-on-surface-variant">
                  <span>操作</span>
                  <span className="text-center">左手</span>
                  <span className="text-center">右手</span>
                  <span className="text-center">小键盘 / 备用</span>
                </div>

                <div className="flex flex-col">
                  {SHORTCUT_GROUPS.map((group, groupIdx) => {
                    const groupDefs = SHORTCUT_DEFS.filter(
                      (d) => d.group === group.id,
                    );
                    return (
                      <div key={group.id} className={groupIdx > 0 ? "mt-4" : "mt-2"}>
                        <div className="mb-1 text-[11px] font-medium tracking-wide text-on-surface-variant/75">
                          {group.label}
                        </div>
                        <div className="divide-y divide-outline-variant/20">
                          {groupDefs.map((def) => {
                            const bindings = shortcuts[def.action] ?? [];
                            return (
                              <div
                                key={def.action}
                                title={def.hint}
                                className="grid grid-cols-[minmax(0,1fr)_88px_88px_88px] items-center gap-2 py-1.5"
                              >
                                <span className="truncate text-xs text-on-surface">
                                  {def.label}
                                </span>
                                {Array.from(
                                  { length: MAX_SHORTCUT_SLOTS },
                                  (_, slotIdx) => {
                                    const val = bindings[slotIdx] ?? "";
                                    const isRec =
                                      recordingSlot?.action === def.action &&
                                      recordingSlot.slotIndex === slotIdx;
                                    const canRemove =
                                      Boolean(val) &&
                                      !isRec &&
                                      bindings.length > 1;
                                    return (
                                      <div
                                        key={slotIdx}
                                        className="group/slot relative flex justify-center"
                                      >
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setRecordingSlot(
                                              isRec
                                                ? null
                                                : {
                                                    action: def.action,
                                                    slotIndex: slotIdx,
                                                  },
                                            )
                                          }
                                          className={`flex h-7 w-full cursor-pointer items-center justify-center rounded-lg px-2 font-mono text-[11px] font-medium transition-colors ${
                                            isRec
                                              ? "bg-primary text-on-primary"
                                              : val
                                                ? "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                                                : "border border-dashed border-outline-variant/35 bg-transparent text-on-surface-variant/40 hover:border-outline-variant/75 hover:bg-surface-container-high/50 hover:text-on-surface-variant"
                                          }`}
                                        >
                                          {isRec ? (
                                            "按键…"
                                          ) : val ? (
                                            <span className="truncate">
                                              {formatShortcutLabel(val)}
                                            </span>
                                          ) : (
                                            <Plus className="h-3 w-3 opacity-0 transition-opacity group-hover/slot:opacity-100" />
                                          )}
                                        </button>
                                        {canRemove && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              removeShortcutSlot(
                                                def.action,
                                                slotIdx,
                                              );
                                            }}
                                            title="清除此键位"
                                            className="absolute -top-1.5 -right-1.5 flex h-4 w-4 cursor-pointer items-center justify-center rounded-full bg-surface-container-highest text-on-surface-variant opacity-0 shadow-xs transition-opacity group-hover/slot:opacity-100 hover:bg-error hover:text-on-error"
                                          >
                                            <X className="h-2.5 w-2.5" />
                                          </button>
                                        )}
                                      </div>
                                    );
                                  },
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
          )}

          {/* 3. 数据与存储（与手机端 Mihon 完全镜像） */}
          {category === "data" && dataSubPage === "index" && (
            <div className="flex flex-col gap-5">
              <h2 className="text-base font-semibold text-on-surface">
                数据与存储
              </h2>

              <section className="overflow-hidden rounded-2xl bg-surface-container-low divide-y divide-outline-variant/40">
                {(
                  [
                    {
                      label: "多端同步",
                      icon: Cloud,
                      onClick: () => setDataSubPage("sync"),
                    },
                    {
                      label: "备份与还原",
                      icon: ArchiveRestore,
                      onClick: () => setDataSubPage("backup"),
                    },
                    {
                      label: "查重与维护",
                      icon: Wrench,
                      onClick: () => setDataSubPage("maintenance"),
                    },
                  ] as const
                ).map(({ label, icon: Icon, onClick }) => (
                  <button
                    key={label}
                    type="button"
                    onClick={onClick}
                    className="flex w-full cursor-pointer items-center justify-between px-5 py-4 text-left transition-colors hover:bg-surface-container-high/60"
                  >
                    <span className="flex items-center gap-3.5 text-sm text-on-surface">
                      <Icon className="h-4 w-4 text-on-surface-variant" />
                      {label}
                    </span>
                    <ChevronRight className="h-4 w-4 text-on-surface-variant" />
                  </button>
                ))}
              </section>

              <div className="flex flex-col gap-2">
                <div className="px-1 text-xs font-medium text-primary">
                  导入与导出
                </div>
                <section className="overflow-hidden rounded-2xl bg-surface-container-low divide-y divide-outline-variant/40">
                  {(
                    [
                      {
                        label: "导入本地作品",
                        icon: Upload,
                        onClick: onOpenImport,
                      },
                      {
                        label: "导入导出译名",
                        icon: Languages,
                        onClick: () => setDataSubPage("translations"),
                      },
                    ] as const
                  ).map(({ label, icon: Icon, onClick }) => (
                    <button
                      key={label}
                      type="button"
                      onClick={onClick}
                      className="flex w-full cursor-pointer items-center justify-between px-5 py-4 text-left transition-colors hover:bg-surface-container-high/60"
                    >
                      <span className="flex items-center gap-3.5 text-sm text-on-surface">
                        <Icon className="h-4 w-4 text-on-surface-variant" />
                        {label}
                      </span>
                      <ChevronRight className="h-4 w-4 text-on-surface-variant" />
                    </button>
                  ))}
                </section>
              </div>
            </div>
          )}

          {category === "data" && dataSubPage === "sync" && (
            <LanSyncPanel
              onBack={() => setDataSubPage("index")}
              onSynced={onRootsChanged}
            />
          )}

          {category === "data" && dataSubPage === "translations" && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDataSubPage("index")}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <h2 className="text-base font-semibold text-on-surface">
                  导入导出译名
                </h2>
              </div>
              <LibraryToolsView
                onOpenImport={onOpenImport}
                onDataChanged={onRootsChanged}
                onNotify={onNotify}
                initialTab="translations"
                allowedTabs={["translations"]}
                embedded
              />
            </div>
          )}

          {category === "data" && dataSubPage === "backup" && (
            <div className="flex flex-col gap-5">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDataSubPage("index")}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <h2 className="text-base font-semibold text-on-surface">
                  备份与还原
                </h2>
              </div>

              <section
                data-tachibk-drop-zone="true"
                onDragOver={(e) => {
                  if (e.dataTransfer?.types?.includes("Files")) {
                    e.preventDefault();
                    setTachibkDragActive(true);
                  }
                }}
                onDragLeave={() => setTachibkDragActive(false)}
                onDrop={(e) => {
                  const f = e.dataTransfer?.files?.[0];
                  if (!f || !/\.(tachibk|gz)$/i.test(f.name)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setTachibkDragActive(false);
                  void handleImportTachibk(f);
                }}
                className={`flex flex-col gap-4 rounded-2xl border p-5 transition-colors ${
                  tachibkDragActive
                    ? "border-dashed border-primary bg-primary/8 ring-2 ring-primary/30"
                    : "border-transparent bg-surface-container-low"
                }`}
              >
                <input
                  ref={tachibkInputRef}
                  type="file"
                  accept=".tachibk,.proto.gz,.gz"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleImportTachibk(f);
                    e.target.value = "";
                  }}
                />
                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    disabled={backupBusy}
                    onClick={() => void handleExportTachibk()}
                    className="flex cursor-pointer items-center gap-2 rounded-full bg-primary px-5 py-2 text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    创建备份（.tachibk）
                  </button>
                  <button
                    type="button"
                    disabled={backupBusy}
                    onClick={() => tachibkInputRef.current?.click()}
                    className="flex cursor-pointer items-center gap-2 rounded-full bg-surface-container-high px-5 py-2 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    还原备份（.tachibk）
                  </button>
                </div>

                <div
                  className={`rounded-xl border border-dashed px-4 py-3 text-center text-xs transition-colors ${
                    tachibkDragActive
                      ? "border-primary bg-primary/10 font-medium text-primary"
                      : "border-outline-variant/45 bg-surface-container/60 text-on-surface-variant"
                  }`}
                >
                  {tachibkDragActive
                    ? "松开即可还原 .tachibk 备份"
                    : "也可以直接将 .tachibk / .proto.gz 备份文件拖到这里还原"}
                </div>

                {backupError && (
                  <div className="rounded-xl bg-error-container/60 px-3.5 py-2 text-xs text-on-error-container">
                    {backupError}
                  </div>
                )}

                {backupReport && (
                  <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-xl bg-surface-container p-3.5 text-xs text-on-surface">
                    <span>
                      作品 {backupReport.matched_works}/
                      {backupReport.local_works_in_backup}
                    </span>
                    <span>进度 {backupReport.updated_chapters}</span>
                    <span>译名 {backupReport.updated_translations}</span>
                    <span>标记 {backupReport.imported_marks}</span>
                    <span>分类 {backupReport.imported_categories}</span>
                    {backupReport.unmatched.length > 0 && (
                      <span className="text-error">
                        未匹配 {backupReport.unmatched.length}
                      </span>
                    )}
                  </div>
                )}
              </section>

              {safetySnapshots.length > 0 && (
                <section className="flex flex-col gap-3 rounded-2xl bg-surface-container-low p-5">
                  <div className="text-xs font-medium text-primary">
                    自动安全快照
                  </div>
                  <div className="flex flex-col divide-y divide-outline-variant/40 rounded-xl bg-surface-container px-3.5">
                    {safetySnapshots.map((snap) => {
                      const snapKind = snap.filename.startsWith(
                        "pre-clear-history-",
                      )
                        ? "清空历史前"
                        : snap.filename.startsWith("pre-clear-")
                          ? "清空进度前"
                          : "同步前";
                      return (
                      <div
                        key={snap.filename}
                        className="flex items-center justify-between gap-3 py-2.5 text-xs"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 truncate font-mono text-on-surface">
                            <span>
                              {new Date(snap.created_at).toLocaleString("zh-CN", {
                                month: "2-digit",
                                day: "2-digit",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                            <span className="rounded bg-surface-container-highest px-1.5 py-0.5 font-sans text-[10px] text-on-surface-variant">
                              {snapKind}
                            </span>
                          </div>
                          <div className="text-[11px] text-on-surface-variant">
                            {(snap.size_bytes / 1024).toFixed(0)} KB
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={
                            backupBusy || restoringSnapshot === snap.filename
                          }
                          onClick={() =>
                            void handleRestoreSafetySnapshot(snap.filename)
                          }
                          className="flex cursor-pointer items-center gap-1 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                        >
                          <RotateCcw className="h-3 w-3" />
                          {restoringSnapshot === snap.filename
                            ? "还原中…"
                            : "还原"}
                        </button>
                      </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}

          {category === "data" && dataSubPage === "maintenance" && (
            <div className="flex flex-col gap-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDataSubPage("index")}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface"
                >
                  <ArrowLeft className="h-4 w-4" />
                </button>
                <h2 className="text-base font-semibold text-on-surface">
                  查重与维护
                </h2>
              </div>
              <LibraryToolsView
                onOpenImport={onOpenImport}
                onDataChanged={onRootsChanged}
                onNotify={onNotify}
                initialTab="duplicates"
                allowedTabs={["duplicates", "collections", "journal"]}
                embedded
              />
            </div>
          )}

          {/* 4. 高级 */}
          {category === "advanced" && (
            <div className="flex flex-col gap-5">
              <h2 className="text-base font-semibold text-on-surface">高级</h2>
              <BackendStatusPanel health={health} onRefresh={onRefreshHealth} />
            </div>
          )}

          {/* 5. 关于 */}
          {category === "about" && (
            <AboutPanel updater={updater} onNotify={onNotify} />
          )}
        </div>
      </main>
    </div>
  );
}
