import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Minimize2, Power, Upload } from "lucide-react";
import {
  createRoot,
  exitApp,
  fetchHealth,
  fetchRoots,
  getLibrarySourceMode,
  hideAppToTray,
  isPhonePeerConfigured,
  loadPhonePeerConfig,
  pickFolderDialog,
  pickRandomChapter,
  setLibrarySourceMode,
  subscribeLibrarySource,
  toggleAppFullscreen,
  triggerScan,
  triggerSilentRelaySync,
  type LibraryRootItem,
  type LibrarySourceMode,
  type MarkFilterMode,
  type RandomPickRequest,
  type RandomPoolKind,
  type TagItem,
} from "./api/client";
import {
  loadCloseBehavior,
  matchesShortcut,
  saveCloseBehavior,
  useShortcuts,
} from "./shortcuts";
import type { HealthState } from "./components/BackendStatusPanel";
import { HistoryView } from "./components/HistoryView";
import { ImportModal } from "./components/ImportModal";
import { LibraryView } from "./components/LibraryView";
import {
  NavigationRail,
  type NavTab,
  type ThemeId,
} from "./components/NavigationRail";
import {
  ReaderView,
  type RandomHistoryEntry,
} from "./components/ReaderView";
import { SettingsView } from "./components/SettingsView";
import { WorkDetailView } from "./components/WorkDetailView";

interface ReaderSession {
  chapterId: number;
  initialPage?: number;
  randomScope: RandomPickRequest;
}

interface SelectedWorkState {
  workId: number;
  markFilter?: MarkFilterMode;
}

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("library");
  const [theme, setTheme] = useState<ThemeId>("mihon-dark");
  const [health, setHealth] = useState<HealthState>({ status: "loading" });
  const [roots, setRoots] = useState<LibraryRootItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [sourceMode, setSourceMode] = useState<LibrarySourceMode>(() =>
    getLibrarySourceMode(),
  );
  const [phoneConfigured, setPhoneConfigured] = useState(() =>
    isPhonePeerConfigured(),
  );
  const [phoneDeviceName, setPhoneDeviceName] = useState(
    () => loadPhonePeerConfig().deviceName,
  );

  const [selectedWork, setSelectedWork] = useState<SelectedWorkState | null>(
    null,
  );
  const [activeTagFilter, setActiveTagFilter] = useState<TagItem | null>(null);
  const [readerSession, setReaderSession] = useState<ReaderSession | null>(
    null,
  );
  const [randomStack, setRandomStack] = useState<RandomHistoryEntry[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  // 拖放导入与导入弹窗
  const [dragHovering, setDragHovering] = useState(false);
  const [importModalPaths, setImportModalPaths] = useState<string[] | null>(
    null,
  );

  // 退出选择弹窗（最小化到托盘 / 直接退出 + 不再提醒）
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [closeChoice, setCloseChoice] = useState<"tray" | "exit">("tray");
  const [rememberCloseChoice, setRememberCloseChoice] = useState(false);

  const { shortcuts } = useShortcuts();

  const bumpRefresh = useCallback(() => {
    setRefreshSignal((n) => n + 1);
  }, []);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(
      () => setNotice((curr) => (curr === msg ? null : curr)),
      2400,
    );
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    return subscribeLibrarySource(() => {
      const nextMode = getLibrarySourceMode();
      const cfg = loadPhonePeerConfig();
      setSourceMode(nextMode);
      setPhoneConfigured(Boolean(cfg.baseUrl && cfg.token));
      setPhoneDeviceName(cfg.deviceName);
      setSelectedWork(null);
      setReaderSession(null);
      setRefreshSignal((n) => n + 1);
    });
  }, []);

  // 全局全屏快捷键（默认 F11，支持在设置中自定义）
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      if (matchesShortcut(e, shortcuts.toggleFullscreen)) {
        e.preventDefault();
        void toggleAppFullscreen().catch(() => {});
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [shortcuts.toggleFullscreen]);

  // 监听主窗口关闭请求：按用户偏好直接执行或弹出业界通用退出选择弹窗
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    void listen("app-close-requested", () => {
      const behavior = loadCloseBehavior();
      if (behavior === "tray") {
        void hideAppToTray();
      } else if (behavior === "exit") {
        void exitApp();
      } else {
        setRememberCloseChoice(false);
        setCloseModalOpen(true);
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});

    return () => {
      unlisten?.();
    };
  }, []);

  const handleConfirmCloseAction = useCallback(() => {
    setCloseModalOpen(false);
    if (rememberCloseChoice) {
      saveCloseBehavior(closeChoice);
    }
    if (closeChoice === "tray") {
      void hideAppToTray();
    } else {
      void exitApp();
    }
  }, [closeChoice, rememberCloseChoice]);

  useEffect(() => {
    if (!closeModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCloseModalOpen(false);
      else if (e.key === "Enter") handleConfirmCloseAction();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeModalOpen, handleConfirmCloseAction]);

  // 全局屏蔽无意义的浏览器原生右键菜单（输入框与纯文本选中场景除外）
  useEffect(() => {
    const onGlobalContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable
      ) {
        return;
      }
      const selection = window.getSelection()?.toString().trim();
      if (selection && target.closest(".select-text")) {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onGlobalContextMenu);
    return () => window.removeEventListener("contextmenu", onGlobalContextMenu);
  }, []);

  const checkHealth = useCallback(async (signal?: AbortSignal) => {
    setHealth({ status: "loading" });
    try {
      const result = await fetchHealth(signal);
      if (!signal?.aborted) {
        setHealth({ status: "ok", result });
      }
    } catch (err) {
      if (signal?.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      setHealth({ status: "error", message });
    }
  }, []);

  const loadRoots = useCallback(async () => {
    try {
      const list = await fetchRoots();
      setRoots(list);
    } catch {
      // 后端尚未就绪时静默等待
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void checkHealth(controller.signal).then(() => {
      void loadRoots();
      // 启动后在后台静默同步一次（未配置或离线时自动跳过，不打扰阅读）
      void triggerSilentRelaySync(0).then((synced) => {
        if (synced) bumpRefresh();
      });
    });
    return () => controller.abort();
  }, [checkHealth, loadRoots, bumpRefresh]);

  // 监听 Tauri 原生窗口拖放事件，支持拖放压缩包/文件夹直接导入
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "over" || event.payload.type === "enter") {
          setDragHovering(true);
        } else if (event.payload.type === "leave") {
          setDragHovering(false);
        } else if (event.payload.type === "drop") {
          setDragHovering(false);
          if (event.payload.paths.length > 0) {
            setImportModalPaths(event.payload.paths);
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});

    return () => {
      unlisten?.();
    };
  }, []);

  const handleScanAll = useCallback(async () => {
    setScanning(true);
    try {
      await triggerScan();
      await loadRoots();
      bumpRefresh();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "扫描失败");
    } finally {
      setScanning(false);
    }
  }, [loadRoots, bumpRefresh, showNotice]);

  const handleOpenAddRoot = useCallback(async () => {
    if (isTauri()) {
      const chosen = await pickFolderDialog();
      if (!chosen) return;
      setScanning(true);
      try {
        await createRoot({
          path: chosen,
          watch_enabled: true,
          scan_immediately: true,
        });
        await loadRoots();
        bumpRefresh();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "添加目录失败");
      } finally {
        setScanning(false);
      }
    } else {
      setActiveTab("settings");
    }
  }, [loadRoots, bumpRefresh, showNotice]);

  const handleOpenImport = useCallback(() => {
    if (roots.length === 0) {
      showNotice("请先添加一个书库根目录");
      setActiveTab("settings");
      return;
    }
    setImportModalPaths([]);
  }, [roots.length, showNotice]);

  const handleOpenReader = useCallback(
    (
      chapterId: number,
      initialPage?: number,
      randomScope: RandomPickRequest = {},
    ) => {
      setRandomStack([]);
      setReaderSession({ chapterId, initialPage, randomScope });
    },
    [],
  );

  const handleSelectChapterInReader = useCallback(
    (chapterId: number, initialPage?: number) => {
      setReaderSession((prev) => ({
        chapterId,
        initialPage,
        randomScope: prev?.randomScope ?? {},
      }));
    },
    [],
  );

  const handleRandomPickFromShelf = useCallback(
    async (scope: RandomPickRequest) => {
      try {
        const picked = await pickRandomChapter(scope);
        setRandomStack([]);
        setReaderSession({
          chapterId: picked.chapter_id,
          initialPage: picked.read_page,
          randomScope: scope,
        });
        if (picked.cooldown_reset) {
          showNotice("本池冷却已自动重置");
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "没有可抽取的作品");
      }
    },
    [showNotice],
  );

  const handleRandomNextInReader = useCallback(
    async (
      pool: RandomPoolKind,
      currentWorkId: number,
      currentChapterId: number,
      currentPage: number,
    ) => {
      const baseScope = readerSession?.randomScope ?? {};
      const requestScope: RandomPickRequest =
        pool === "good_doujin"
          ? {
              pool: "good_doujin",
              root_id: baseScope.root_id,
              exclude_work_id: currentWorkId,
              exclude_chapter_id: currentChapterId,
            }
          : {
              ...baseScope,
              pool: baseScope.work_id ? "in_work" : "filtered",
              exclude_work_id: baseScope.work_id ? undefined : currentWorkId,
              exclude_chapter_id: currentChapterId,
            };

      try {
        const picked = await pickRandomChapter(requestScope);
        setRandomStack((prev) => [
          ...prev,
          { chapterId: currentChapterId, pageIndex: currentPage },
        ]);
        setReaderSession({
          chapterId: picked.chapter_id,
          initialPage: picked.read_page,
          randomScope:
            pool === "good_doujin"
              ? { pool: "good_doujin", root_id: baseScope.root_id }
              : baseScope,
        });
        if (picked.cooldown_reset) {
          showNotice(
            pool === "good_doujin"
              ? "好本子随机池已开启新一轮"
              : "本池冷却已自动重置",
          );
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "没有更多候选本子");
      }
    },
    [readerSession, showNotice],
  );

  const handleRandomBackInReader = useCallback(() => {
    setRandomStack((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setReaderSession((curr) => ({
        chapterId: last.chapterId,
        initialPage: last.pageIndex,
        randomScope: curr?.randomScope ?? {},
      }));
      return prev.slice(0, -1);
    });
  }, []);

  const handleCloseReader = useCallback(() => {
    setReaderSession(null);
    setRandomStack([]);
    bumpRefresh();
    // 退出阅读器后在后台静默推送最新阅读进度（仅在启用云同步/离线中转时生效）
    void triggerSilentRelaySync(3_000);
  }, [bumpRefresh]);

  const handleSelectTab = (tab: NavTab) => {
    setSelectedWork(null);
    setActiveTab(tab);
  };

  const handleToggleTheme = () => {
    setTheme((prev) => (prev === "mihon-dark" ? "mihon-light" : "mihon-dark"));
  };

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-background text-on-surface">
      <NavigationRail
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        sourceMode={sourceMode}
        phoneConfigured={phoneConfigured}
        phoneDeviceName={phoneDeviceName}
        onToggleSourceMode={() => {
          const next: LibrarySourceMode =
            sourceMode === "remote" ? "local" : "remote";
          setLibrarySourceMode(next);
          showNotice(
            next === "remote"
              ? `已切换至手机主库（${phoneDeviceName || "Mihon"}）`
              : "已切回电脑本机书库",
          );
        }}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {selectedWork !== null ? (
          <WorkDetailView
            workId={selectedWork.workId}
            initialMarkFilter={selectedWork.markFilter}
            onBack={() => {
              setSelectedWork(null);
              void loadRoots();
              bumpRefresh();
            }}
            onOpenReader={handleOpenReader}
            onRandomPick={(scope) => void handleRandomPickFromShelf(scope)}
            onFilterByTag={(tag) => {
              setActiveTagFilter(tag);
              setSelectedWork(null);
              setActiveTab("library");
            }}
            onNotify={showNotice}
            refreshSignal={refreshSignal}
          />
        ) : activeTab === "library" ? (
          <LibraryView
            roots={roots}
            scanning={scanning}
            onScanAll={() => void handleScanAll()}
            onOpenAddRoot={() => void handleOpenAddRoot()}
            onOpenWork={(workId, markFilter) =>
              setSelectedWork({ workId, markFilter })
            }
            onOpenReader={handleOpenReader}
            onRandomPick={(scope) => void handleRandomPickFromShelf(scope)}
            activeTagFilter={activeTagFilter}
            onClearTagFilter={() => setActiveTagFilter(null)}
            onNotify={showNotice}
            onLibraryChanged={() => {
              void loadRoots();
              bumpRefresh();
            }}
            refreshSignal={refreshSignal}
          />
        ) : activeTab === "history" ? (
          <HistoryView
            onOpenReader={(chapterId, page) =>
              handleOpenReader(chapterId, page)
            }
            onOpenWork={(workId) => setSelectedWork({ workId })}
            onNotify={showNotice}
            refreshSignal={refreshSignal}
          />
        ) : (
          <SettingsView
            roots={roots}
            health={health}
            onRefreshHealth={() => void checkHealth()}
            onRootsChanged={() => {
              void loadRoots();
              bumpRefresh();
            }}
            onOpenImport={handleOpenImport}
            onNotify={showNotice}
            refreshSignal={refreshSignal}
          />
        )}
      </div>

      {/* 原生文件拖放浮层 */}
      {dragHovering && (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/80 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-3 rounded-3xl border-2 border-dashed border-primary bg-surface-container-high px-10 py-8 text-primary">
            <Upload className="h-10 w-10" />
            <span className="text-sm font-medium text-on-surface">
              松开以导入到本地书库
            </span>
          </div>
        </div>
      )}

      {importModalPaths !== null && (
        <ImportModal
          roots={roots}
          initialPaths={importModalPaths}
          onClose={() => setImportModalPaths(null)}
          onImported={(msg) => {
            setImportModalPaths(null);
            void loadRoots();
            bumpRefresh();
            showNotice(msg);
          }}
        />
      )}

      {readerSession && (
        <ReaderView
          chapterId={readerSession.chapterId}
          initialPage={readerSession.initialPage}
          canStepBackRandom={randomStack.length > 0}
          onClose={handleCloseReader}
          onSelectChapter={handleSelectChapterInReader}
          onRandomNext={(pool, wid, cid, page) =>
            void handleRandomNextInReader(pool, wid, cid, page)
          }
          onRandomBack={handleRandomBackInReader}
          onCoverUpdated={bumpRefresh}
        />
      )}

      {/* 业界通用关闭选择弹窗（最小化到托盘 / 直接退出 + 不再提醒） */}
      {closeModalOpen && (
        <div
          onClick={() => setCloseModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-sm flex-col gap-4 rounded-2xl border border-outline-variant/70 bg-surface-container-high p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-on-surface">
              关闭 Mienna PC
            </h3>

            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setCloseChoice("tray")}
                className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                  closeChoice === "tray"
                    ? "border-primary bg-secondary-container/70 text-on-surface"
                    : "border-outline-variant/50 bg-surface-container text-on-surface-variant hover:bg-surface-container-highest"
                }`}
              >
                <Minimize2 className="h-4 w-4 shrink-0 text-primary" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-on-surface">
                    最小化到系统托盘
                  </div>
                  <div className="mt-0.5 text-[11px] text-on-surface-variant">
                    点击右下角托盘图标秒开，保持后台待命
                  </div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCloseChoice("exit")}
                className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                  closeChoice === "exit"
                    ? "border-primary bg-secondary-container/70 text-on-surface"
                    : "border-outline-variant/50 bg-surface-container text-on-surface-variant hover:bg-surface-container-highest"
                }`}
              >
                <Power className="h-4 w-4 shrink-0 text-error" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-on-surface">
                    直接退出程序
                  </div>
                  <div className="mt-0.5 text-[11px] text-on-surface-variant">
                    完全关闭窗口与本地服务进程
                  </div>
                </div>
              </button>
            </div>

            <label className="flex cursor-pointer items-center gap-2 text-xs text-on-surface-variant select-none">
              <input
                type="checkbox"
                checked={rememberCloseChoice}
                onChange={(e) => setRememberCloseChoice(e.target.checked)}
                className="h-3.5 w-3.5 accent-primary"
              />
              <span>记住我的选择，不再提醒（可在设置中修改）</span>
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setCloseModalOpen(false)}
                className="cursor-pointer rounded-full bg-surface-container px-4 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmCloseAction}
                className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary hover:opacity-90"
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}

      {notice && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-surface-container-highest px-4 py-1.5 text-xs font-medium text-on-surface shadow-lg">
          {notice}
        </div>
      )}
    </div>
  );
}

export default App;
