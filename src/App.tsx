import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Upload } from "lucide-react";
import {
  createRoot,
  fetchHealth,
  fetchRoots,
  pickFolderDialog,
  pickRandomChapter,
  triggerScan,
  type LibraryRootItem,
  type MarkFilterMode,
  type RandomPickRequest,
  type RandomPoolKind,
  type TagItem,
} from "./api/client";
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
    void checkHealth(controller.signal).then(() => loadRoots());
    return () => controller.abort();
  }, [checkHealth, loadRoots]);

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

      {notice && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-surface-container-highest px-4 py-1.5 text-xs font-medium text-on-surface shadow-lg">
          {notice}
        </div>
      )}
    </div>
  );
}

export default App;
