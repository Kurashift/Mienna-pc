import { useCallback, useEffect, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import {
  createRoot,
  fetchHealth,
  fetchRoots,
  pickFolderDialog,
  pickRandomChapter,
  triggerScan,
  type LibraryRootItem,
  type RandomPickRequest,
} from "./api/client";
import type { HealthState } from "./components/BackendStatusPanel";
import { HistoryView } from "./components/HistoryView";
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

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("library");
  const [theme, setTheme] = useState<ThemeId>("mihon-dark");
  const [health, setHealth] = useState<HealthState>({ status: "loading" });
  const [roots, setRoots] = useState<LibraryRootItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [refreshSignal, setRefreshSignal] = useState(0);

  const [selectedWorkId, setSelectedWorkId] = useState<number | null>(null);
  const [readerSession, setReaderSession] = useState<ReaderSession | null>(null);
  const [randomStack, setRandomStack] = useState<RandomHistoryEntry[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const bumpRefresh = useCallback(() => {
    setRefreshSignal((n) => n + 1);
  }, []);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice((curr) => (curr === msg ? null : curr)), 2200);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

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
          showNotice("冷却池已自动释放重投");
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "没有可抽取的作品");
      }
    },
    [showNotice],
  );

  const handleRandomNextInReader = useCallback(
    async (
      currentWorkId: number,
      currentChapterId: number,
      currentPage: number,
    ) => {
      const scope = readerSession?.randomScope ?? {};
      try {
        const picked = await pickRandomChapter({
          ...scope,
          exclude_work_id: scope.work_id ? undefined : currentWorkId,
          exclude_chapter_id: currentChapterId,
        });
        setRandomStack((prev) => [
          ...prev,
          { chapterId: currentChapterId, pageIndex: currentPage },
        ]);
        setReaderSession({
          chapterId: picked.chapter_id,
          initialPage: picked.read_page,
          randomScope: scope,
        });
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
    setSelectedWorkId(null);
    setActiveTab(tab);
  };

  const handleToggleTheme = () => {
    setTheme((prev) => (prev === "mihon-dark" ? "mihon-light" : "mihon-dark"));
  };

  return (
    <div className="flex h-full w-full overflow-hidden bg-background text-on-surface">
      <NavigationRail
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        theme={theme}
        onToggleTheme={handleToggleTheme}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {selectedWorkId !== null ? (
          <WorkDetailView
            workId={selectedWorkId}
            onBack={() => {
              setSelectedWorkId(null);
              bumpRefresh();
            }}
            onOpenReader={handleOpenReader}
            onRandomPick={(scope) => void handleRandomPickFromShelf(scope)}
            refreshSignal={refreshSignal}
          />
        ) : activeTab === "library" || activeTab === "browse" ? (
          <LibraryView
            roots={roots}
            scanning={scanning}
            onScanAll={() => void handleScanAll()}
            onOpenAddRoot={() => void handleOpenAddRoot()}
            onOpenWork={(id) => setSelectedWorkId(id)}
            onOpenReader={handleOpenReader}
            onRandomPick={(scope) => void handleRandomPickFromShelf(scope)}
            initialViewMode={activeTab === "browse" ? "tree" : "works"}
            refreshSignal={refreshSignal}
          />
        ) : activeTab === "history" ? (
          <HistoryView
            onOpenReader={(chapterId, page) =>
              handleOpenReader(chapterId, page)
            }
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
          />
        )}
      </div>

      {readerSession && (
        <ReaderView
          chapterId={readerSession.chapterId}
          initialPage={readerSession.initialPage}
          canStepBackRandom={randomStack.length > 0}
          onClose={handleCloseReader}
          onRandomNext={(wid, cid, page) =>
            void handleRandomNextInReader(wid, cid, page)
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
