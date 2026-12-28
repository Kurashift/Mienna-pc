import { useCallback, useEffect, useRef, useState } from "react";
import { backdropCloseProps } from "./utils/backdropClose";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Minimize2, Power, RefreshCw, Upload, X } from "lucide-react";
import {
  createRoot,
  exitApp,
  fetchHealth,
  fetchLanStatus,
  fetchRelayStatus,
  fetchRoots,
  fetchScanStatus,
  fetchUnifiedHistory,
  getLastKnownPhoneOnline,
  getLibrarySourceMode,
  hideAppToTray,
  isPhonePeerConfigured,
  isRelaySyncRunning,
  loadPhonePeerConfig,
  pickFolderDialog,
  pickRandomChapter,
  probePhonePeer,
  setLibrarySourceMode,
  subscribeLibrarySource,
  subscribePhoneReachability,
  subscribeRelaySyncState,
  toggleAppFullscreen,
  triggerSilentRelaySync,
  type DeleteChapterPagesResponse,
  type LibraryRootItem,
  type LibrarySourceMode,
  type MarkFilterMode,
  type RandomPickRequest,
  type RandomPoolKind,
  type TagItem,
} from "./api/client";
import {
  isEditableElement,
  loadCloseBehavior,
  matchesShortcut,
  saveCloseBehavior,
  useShortcuts,
} from "./shortcuts";
type HealthState =
  | { status: "loading" }
  | { status: "ok" }
  | { status: "error" };
import { HistoryView } from "./components/HistoryView";
import { ImportModal } from "./components/ImportModal";
import { primeLanSyncSnapshot } from "./components/LanSyncPanel";
import {
  LibraryView,
  type ShelfFilterState,
} from "./components/LibraryView";
import {
  NavigationRail,
  type NavTab,
  type SyncIndicatorState,
} from "./components/NavigationRail";
import { useAppearance } from "./theme";
import { PageDeletionUndoBar } from "./components/PageDeletionUndoBar";
import { PersonalListsView } from "./components/PersonalListsView";
import { UndoPillBar } from "./components/UndoPillBar";
import {
  ReaderView,
  type RandomHistoryEntry,
} from "./components/ReaderView";
import type { ChapterEntryDirection } from "./reader/readingSession";
import {
  SettingsView,
  type SettingsNavigationTarget,
} from "./components/SettingsView";
import { UpdateBanner } from "./components/UpdateBanner";
import { UpdateModal } from "./components/UpdateModal";
import {
  CoverMorphOverlay,
  coverMorphController,
  type CoverMorphBounds,
} from "./components/CoverMorphOverlay";
import {
  WorkDetailView,
  getCachedWorkDetail,
  prefetchWorkDetail,
} from "./components/WorkDetailView";
import { useAppUpdater } from "./hooks/useAppUpdater";
import { usePageDeletionQueue } from "./hooks/usePageDeletionQueue";
import {
  captureListCoverSnapshot,
  extractCoverSnapshot,
  prepareReturnAnchor,
  type ReturnAnchorSignal,
  type ReturnAnchorTab,
} from "./hooks/useReturnAnchor";
import { useUndoPill } from "./hooks/useUndoPill";

interface ReaderSession {
  chapterId: number;
  workId?: number;
  initialPage?: number;
  entryDirection?: ChapterEntryDirection;
  randomScope: RandomPickRequest;
  /** 退出阅读器后先进入当前作品详情页，再按 Tab 回到来源顶级页 */
  returnToWorkDetail: boolean;
  returnTab: NavTab;
}

interface SelectedWorkState {
  workId: number;
  markFilter?: MarkFilterMode;
  returnTab?: NavTab;
}

/**
 * 连续可逆的详情页透明过渡壳：
 * 不用写死 0/1 起点的 @keyframes，改为 transition-opacity，
 * 无论在进场半途立刻按返回，还是退场半途立刻重进，都从当前真实透明度平滑折返，彻底消除跳闪。
 */
function DetailOverlayShell({
  fadeIn,
  exiting,
  children,
}: {
  fadeIn: boolean;
  exiting: boolean;
  children: React.ReactNode;
}) {
  const [visible, setVisible] = useState(!fadeIn);

  useEffect(() => {
    if (exiting) {
      setVisible(false);
      return;
    }
    if (!fadeIn) {
      setVisible(true);
      return;
    }
    const rafId = window.requestAnimationFrame(() => {
      setVisible(true);
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [fadeIn, exiting]);

  return (
    <div
      className={`absolute inset-0 z-20 flex min-h-0 flex-col overflow-hidden bg-background transition-opacity duration-200 ease-out will-change-[opacity] ${
        exiting ? "pointer-events-none" : ""
      } ${visible ? "opacity-100" : "opacity-0"}`}
    >
      {children}
    </div>
  );
}

const SHELF_FILTER_STORAGE_KEY = "mienna.shelf.filter.v1";
const LAST_VISITED_WORK_STORAGE_KEY = "mienna.lastVisitedWorkId.v1";
const EMPTY_STRING_ARRAY: string[] = [];

function loadInitialLastVisitedWorkId(): number | null {
  try {
    const raw = localStorage.getItem(LAST_VISITED_WORK_STORAGE_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function loadInitialShelfFilter(): ShelfFilterState {
  const defaults: ShelfFilterState = {
    queryText: "",
    statusFilter: "all",
    markMode: "none",
    selectedRootId: undefined,
    selectedCategoryId: undefined,
    selectedPersonalListId: undefined,
    sort: "title",
    sortDir: "asc",
  };
  try {
    const raw = localStorage.getItem(SHELF_FILTER_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ShelfFilterState>;
    return {
      ...defaults,
      statusFilter:
        parsed.statusFilter === "remaining" ||
        parsed.statusFilter === "in_progress" ||
        parsed.statusFilter === "finished"
          ? parsed.statusFilter
          : "all",
      markMode:
        parsed.markMode === "good_doujin" || parsed.markMode === "flagged"
          ? parsed.markMode
          : "none",
      selectedRootId:
        typeof parsed.selectedRootId === "number"
          ? parsed.selectedRootId
          : undefined,
      selectedCategoryId:
        typeof parsed.selectedCategoryId === "number"
          ? parsed.selectedCategoryId
          : undefined,
      selectedPersonalListId:
        typeof parsed.selectedPersonalListId === "number"
          ? parsed.selectedPersonalListId
          : undefined,
      sort: parsed.sort ?? "title",
      sortDir: parsed.sortDir === "desc" ? "desc" : "asc",
    };
  } catch {
    return defaults;
  }
}

export function App() {
  const [activeTab, setActiveTab] = useState<NavTab>("library");
  const appearance = useAppearance();
  const [health, setHealth] = useState<HealthState>({ status: "loading" });
  const [roots, setRoots] = useState<LibraryRootItem[]>([]);
  const [scanning, setScanning] = useState(false);
  const [backendScan, setBackendScan] = useState<{
    scanning: boolean;
    currentRootId: number | null;
  }>({ scanning: false, currentRootId: null });
  const [showScanPill, setShowScanPill] = useState(false);
  const lastSeenScanAtRef = useRef<number | null>(null);
  const scanStatusBootstrappedRef = useRef(false);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [sourceMode, setSourceMode] = useState<LibrarySourceMode>(() =>
    getLibrarySourceMode(),
  );
  const [phoneConfigured, setPhoneConfigured] = useState(() =>
    isPhonePeerConfigured(),
  );
  const [phoneOnline, setPhoneOnline] = useState(() =>
    getLastKnownPhoneOnline(),
  );
  const [phoneDeviceName, setPhoneDeviceName] = useState(
    () => loadPhonePeerConfig().deviceName,
  );
  const lastPhoneProbeAtRef = useRef<number>(0);

  // 单一事实来源：书架全局筛选上下文（供书架展示与阅读器跨作者随机共用）
  const [shelfFilter, setShelfFilter] = useState<ShelfFilterState>(
    loadInitialShelfFilter,
  );
  const [activeTagFilter, setActiveTagFilter] = useState<TagItem | null>(null);

  // 顶栏同步呼吸状态 + 设置一步直达导航指令
  const [syncIndicator, setSyncIndicator] = useState<SyncIndicatorState>({
    status: "off",
    label: "",
  });
  const [settingsNav, setSettingsNav] =
    useState<SettingsNavigationTarget | null>(null);

  const [selectedWork, setSelectedWork] = useState<SelectedWorkState | null>(
    null,
  );
  const [lastVisitedWorkId, setLastVisitedWorkId] = useState<number | null>(
    loadInitialLastVisitedWorkId,
  );
  const [locateWorkSignal, setLocateWorkSignal] = useState<{
    workId: number | null;
    token: number;
  } | null>(null);
  const [returnAnchor, setReturnAnchor] = useState<
    (ReturnAnchorSignal & { tab: NavTab }) | null
  >(null);
  const [visitedTabs, setVisitedTabs] = useState<{
    library: boolean;
    lists: boolean;
    history: boolean;
  }>({ library: true, lists: false, history: false });
  const tabRefreshRef = useRef({ library: 0, lists: 0, history: 0 });
  const mainContentRef = useRef<HTMLDivElement>(null);
  const openWorkSeqRef = useRef(0);
  const [exitingWork, setExitingWork] = useState<SelectedWorkState | null>(
    null,
  );
  const exitUnmountTimerRef = useRef<number | null>(null);
  const deferredExitRefreshTimerRef = useRef<number | null>(null);
  const [detailEnterFade, setDetailEnterFade] = useState(false);
  const [resumeInDetailSignal, setResumeInDetailSignal] = useState(0);

  useEffect(() => {
    if (
      activeTab === "library" ||
      activeTab === "lists" ||
      activeTab === "history"
    ) {
      setVisitedTabs((prev) =>
        prev[activeTab] ? prev : { ...prev, [activeTab]: true },
      );
    }
  }, [activeTab]);

  const clearExitTimers = useCallback(() => {
    if (exitUnmountTimerRef.current !== null) {
      window.clearTimeout(exitUnmountTimerRef.current);
      exitUnmountTimerRef.current = null;
    }
    if (deferredExitRefreshTimerRef.current !== null) {
      window.clearTimeout(deferredExitRefreshTimerRef.current);
      deferredExitRefreshTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearExitTimers();
    };
  }, [clearExitTimers]);

  const measureContentBounds = useCallback((): CoverMorphBounds | null => {
    const el = mainContentRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }, []);

  const rememberVisitedWork = useCallback((workId: number) => {
    setLastVisitedWorkId(workId);
    try {
      localStorage.setItem(LAST_VISITED_WORK_STORAGE_KEY, String(workId));
    } catch {
      // ignore
    }
  }, []);
  const resolveOriginTab = useCallback((): NavTab => {
    if (selectedWork?.returnTab) return selectedWork.returnTab;
    return activeTab === "lists" || activeTab === "history"
      ? activeTab
      : "library";
  }, [activeTab, selectedWork]);

  const openWorkDetail = useCallback(
    (workId: number, markFilter?: MarkFilterMode) => {
      const seq = ++openWorkSeqRef.current;
      const originTab = resolveOriginTab();
      const anchorTab: ReturnAnchorTab =
        originTab === "lists" || originTab === "history"
          ? originTab
          : "library";
      const fromList = selectedWork === null;

      // 在异步预热之前先捕获此刻卡片坐标（若中途折返则读取半空实时坐标）
      const liveMidAir = fromList
        ? coverMorphController.getLiveRect(workId)
        : null;
      const preSnap =
        fromList && !liveMidAir
          ? captureListCoverSnapshot(anchorTab, workId)
          : null;

      const commitOpen = () => {
        if (seq !== openWorkSeqRef.current) return;
        clearExitTimers();
        if (fromList) {
          const latestMidAir = coverMorphController.getLiveRect(workId);
          const freshSnap =
            !latestMidAir && !preSnap
              ? captureListCoverSnapshot(anchorTab, workId)
              : preSnap;
          const startFrom = latestMidAir
            ? { rect: latestMidAir.rect, src: latestMidAir.src }
            : freshSnap
              ? { rect: freshSnap.rect, src: freshSnap.src }
              : null;
          if (startFrom) {
            coverMorphController.start({
              direction: "enter",
              workId,
              src: startFrom.src,
              from: startFrom.rect,
              bounds: measureContentBounds(),
            });
          } else {
            coverMorphController.cancel();
          }
          setDetailEnterFade(true);
        } else {
          coverMorphController.cancel();
          setDetailEnterFade(false);
        }
        setExitingWork(null);
        rememberVisitedWork(workId);
        setSelectedWork({
          workId,
          markFilter,
          returnTab: originTab,
        });
      };

      // 已命中详情缓存时 0ms 同步启动；首次打开先等最多 90ms 预热，杜绝空黑屏闪帧与封面原地愣停
      if (getCachedWorkDetail(workId)) {
        commitOpen();
        return;
      }
      void Promise.race([
        prefetchWorkDetail(workId),
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 90)),
      ]).finally(commitOpen);
    },
    [
      clearExitTimers,
      measureContentBounds,
      rememberVisitedWork,
      resolveOriginTab,
      selectedWork,
    ],
  );
  const [readerSession, setReaderSession] = useState<ReaderSession | null>(
    null,
  );
  const [randomStack, setRandomStack] = useState<RandomHistoryEntry[]>([]);
  const randomStackRef = useRef<RandomHistoryEntry[]>([]);
  randomStackRef.current = randomStack;
  const lastReadingPosRef = useRef<RandomHistoryEntry | null>(null);
  const lastReadingPosStaleRef = useRef<boolean>(false);
  const lastReadingScopeRef = useRef<RandomPickRequest | undefined>(undefined);
  const readerFlushExitRef = useRef<(() => Promise<void>) | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [committedPageDeletion, setCommittedPageDeletion] = useState<{
    chapterId: number;
    resp: DeleteChapterPagesResponse;
    token: number;
  } | null>(null);

  // 拖放导入与导入弹窗
  const [dragHovering, setDragHovering] = useState(false);
  const [importModalPaths, setImportModalPaths] = useState<string[] | null>(
    null,
  );
  const importModalOpenRef = useRef(false);
  importModalOpenRef.current = importModalPaths !== null;

  // 极简留白关闭弹窗（点击即执行，不再二次确认）
  const [closeModalOpen, setCloseModalOpen] = useState(false);
  const [rememberCloseChoice, setRememberCloseChoice] = useState(false);

  const { shortcuts } = useShortcuts();
  const updater = useAppUpdater(health.status === "ok");
  const [updateModalOpen, setUpdateModalOpen] = useState(false);

  const bumpRefresh = useCallback(
    (opts?: { preserveLastReadingPos?: boolean }) => {
      if (!opts?.preserveLastReadingPos) {
        lastReadingPosStaleRef.current = true;
      }
      setRefreshSignal((n) => n + 1);
    },
    [],
  );

  const flushReaderBeforeAppClose = useCallback(async () => {
    const flusher = readerFlushExitRef.current;
    if (!flusher) return;
    try {
      await Promise.race([
        flusher(),
        new Promise<void>((resolve) => window.setTimeout(resolve, 800)),
      ]);
    } catch {
      // 忽略关闭前兜底异常
    }
  }, []);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(
      () => setNotice((curr) => (curr === msg ? null : curr)),
      2400,
    );
  }, []);

  const pageDeletion = usePageDeletionQueue({
    onCommitted: (chapterId, resp) => {
      setCommittedPageDeletion({ chapterId, resp, token: Date.now() });
      bumpRefresh();
    },
    onFailed: (_chapterId, message) => {
      showNotice(message);
    },
  });

  const undoPill = useUndoPill({
    onUndone: () => {
      bumpRefresh();
    },
    onUndoFailed: (message) => {
      showNotice(message);
    },
  });

  useEffect(() => {
    try {
      const toPersist = {
        statusFilter: shelfFilter.statusFilter,
        markMode: shelfFilter.markMode,
        selectedRootId: shelfFilter.selectedRootId,
        selectedCategoryId: shelfFilter.selectedCategoryId,
        selectedPersonalListId: shelfFilter.selectedPersonalListId,
        sort: shelfFilter.sort,
        sortDir: shelfFilter.sortDir,
      };
      localStorage.setItem(SHELF_FILTER_STORAGE_KEY, JSON.stringify(toPersist));
    } catch {
      // 忽略
    }
  }, [shelfFilter]);

  const lastAppliedRevRef = useRef<number>(0);
  const [syncAppliedRev, setSyncAppliedRev] = useState<number>(0);

  const notifySyncApplied = useCallback(() => {
    setSyncAppliedRev((n) => n + 1);
    bumpRefresh();
  }, [bumpRefresh]);

  const refreshSyncIndicator = useCallback(async () => {
    const syncingClient = isRelaySyncRunning();
    try {
      const [relayStatus, lan] = await Promise.all([
        fetchRelayStatus().catch(() => null),
        fetchLanStatus().catch(() => null),
      ]);
      primeLanSyncSnapshot({ lan, relayStatus });
      const syncingNow = syncingClient || Boolean(relayStatus?.syncing);
      const relayConfigured = Boolean(
        relayStatus?.configured && relayStatus.mode !== "off",
      );
      const lanRunning = Boolean(lan?.running);
      const phoneReachable = getLastKnownPhoneOnline();

      if (
        relayStatus &&
        relayStatus.applied_revision > lastAppliedRevRef.current
      ) {
        const hadPrev = lastAppliedRevRef.current > 0;
        lastAppliedRevRef.current = relayStatus.applied_revision;
        if (hadPrev) {
          notifySyncApplied();
        }
      }

      const activeChannels: string[] = [];
      if (relayConfigured) {
        if (relayStatus?.mode === "cloud") activeChannels.push("云同步");
        else if (relayStatus?.mode === "webdav") activeChannels.push("WebDAV");
        else if (relayStatus?.mode === "folder") activeChannels.push("共享目录");
      }
      if (lanRunning) activeChannels.push("局域网共享");
      else if (phoneReachable) activeChannels.push("手机共享");

      if (syncingNow) {
        setSyncIndicator({
          status: "syncing",
          label: "同步中…（点击查看多端同步）",
        });
      } else if (relayConfigured && relayStatus?.last_error_message) {
        setSyncIndicator({
          status: "error",
          label: `同步异常：${relayStatus.last_error_message}`,
        });
      } else if (relayConfigured && relayStatus?.dirty) {
        setSyncIndicator({
          status: "pending",
          label: "待同步：本地有未推送改动（点击查看多端同步）",
        });
      } else if (activeChannels.length > 0) {
        setSyncIndicator({
          status: "active",
          label: `${activeChannels.join(" · ")}已同步（点击查看多端同步）`,
        });
      } else {
        setSyncIndicator({ status: "off", label: "" });
      }
    } catch {
      if (syncingClient) {
        setSyncIndicator({
          status: "syncing",
          label: "同步中…",
        });
      }
    }
  }, [bumpRefresh]);

  useEffect(() => {
    return subscribeRelaySyncState(() => {
      void refreshSyncIndicator();
    });
  }, [refreshSyncIndicator]);

  const maybeProbePhoneInBackground = useCallback((minIntervalMs = 20_000) => {
    if (!isPhonePeerConfigured()) {
      setPhoneOnline(false);
      return;
    }
    const now = Date.now();
    if (now - lastPhoneProbeAtRef.current < minIntervalMs) {
      return;
    }
    lastPhoneProbeAtRef.current = now;
    void probePhonePeer();
  }, []);

  useEffect(() => {
    return subscribePhoneReachability((online) => {
      setPhoneOnline(online);
      void refreshSyncIndicator();
    });
  }, [refreshSyncIndicator]);

  useEffect(() => {
    if (phoneConfigured) {
      maybeProbePhoneInBackground(0);
    } else {
      setPhoneOnline(false);
    }
  }, [phoneConfigured, maybeProbePhoneInBackground]);

  useEffect(() => {
    return subscribeLibrarySource(() => {
      const nextMode = getLibrarySourceMode();
      const cfg = loadPhonePeerConfig();
      const configured = Boolean(cfg.baseUrl && cfg.token);
      setSourceMode(nextMode);
      setPhoneConfigured(configured);
      setPhoneDeviceName(cfg.deviceName);
      if (!configured) {
        setPhoneOnline(false);
      }
      setSelectedWork(null);
      setReaderSession(null);
      lastReadingPosRef.current = null;
      lastReadingPosStaleRef.current = true;
      setRefreshSignal((n) => n + 1);
      void refreshSyncIndicator();
    });
  }, [refreshSyncIndicator]);

  // 窗口切回前台时自动静默检查一次（60 秒冷却），确保手机刚看的进度/清单立刻出现在 PC
  useEffect(() => {
    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      maybeProbePhoneInBackground(20_000);
      void refreshSyncIndicator();
      void triggerSilentRelaySync(60_000).then((applied) => {
        if (applied) notifySyncApplied();
      });
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    return () => {
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [notifySyncApplied, maybeProbePhoneInBackground, refreshSyncIndicator]);

  // 前台每 2 分钟执行一次极轻量摘要检查（< 500B，仅对端 sha256 变更时拉包合并，阅读态也可即时感知跨端新进度）；
  // 同时每 12 秒轻量同步状态灯（感知后台 8 秒防抖自动推的待同步/同步中/异常态）。
  useEffect(() => {
    if (health.status !== "ok") return;
    const statusTimer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void refreshSyncIndicator();
    }, 12_000);
    const pullTimer = window.setInterval(() => {
      if (document.visibilityState === "hidden") {
        return;
      }
      void triggerSilentRelaySync(110_000).then((applied) => {
        if (applied) notifySyncApplied();
      });
    }, 120_000);
    return () => {
      window.clearInterval(statusTimer);
      window.clearInterval(pullTimer);
    };
  }, [health.status, notifySyncApplied, refreshSyncIndicator]);

  // 全局全屏快捷键（默认 F / \ / F11，并额外兼容小键盘 Num*）
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (isEditableElement(e.target)) {
        return;
      }
      if (
        matchesShortcut(e, shortcuts.toggleFullscreen) ||
        (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey && e.code === "NumpadMultiply")
      ) {
        e.preventDefault();
        void toggleAppFullscreen()
          .then((next) => {
            window.dispatchEvent(
              new CustomEvent<boolean>("mienna:fullscreen-changed", {
                detail: next,
              }),
            );
          })
          .catch(() => {});
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  }, [shortcuts.toggleFullscreen]);

  // 监听主窗口关闭请求：按用户偏好直接执行或弹出极简留白关闭卡片
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    void listen("app-close-requested", () => {
      const behavior = loadCloseBehavior();
      if (behavior === "tray") {
        void flushReaderBeforeAppClose().finally(() => {
          void hideAppToTray();
        });
      } else if (behavior === "exit") {
        void flushReaderBeforeAppClose().finally(() => {
          void exitApp();
        });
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
  }, [flushReaderBeforeAppClose]);

  const executeCloseAction = useCallback(
    (choice: "tray" | "exit") => {
      setCloseModalOpen(false);
      if (rememberCloseChoice) {
        saveCloseBehavior(choice);
      }
      void flushReaderBeforeAppClose().finally(() => {
        if (choice === "tray") {
          void hideAppToTray();
        } else {
          void exitApp();
        }
      });
    },
    [rememberCloseChoice, flushReaderBeforeAppClose],
  );

  useEffect(() => {
    if (!closeModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCloseModalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeModalOpen]);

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
      await fetchHealth(signal);
      if (!signal?.aborted) {
        setHealth({ status: "ok" });
      }
    } catch {
      if (signal?.aborted) return;
      setHealth({ status: "error" });
    }
  }, []);

  const loadRoots = useCallback(async () => {
    try {
      const list = await fetchRoots();
      setRoots((prev) =>
        prev.length === list.length &&
        prev.every(
          (r, i) =>
            r.id === list[i].id &&
            r.name === list[i].name &&
            r.path === list[i].path &&
            r.work_count === list[i].work_count,
        )
          ? prev
          : list,
      );
    } catch {
      // 后端尚未就绪时静默等待
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void checkHealth(controller.signal).then(() => {
      void loadRoots();
      void refreshSyncIndicator();
      // 启动后在后台静默同步一次（未配置或离线时自动跳过，不打扰阅读）
      void triggerSilentRelaySync(0).then((synced) => {
        if (synced) bumpRefresh();
        void refreshSyncIndicator();
      });
    });
    return () => controller.abort();
  }, [checkHealth, loadRoots, refreshSyncIndicator, bumpRefresh]);

  // 监听 Tauri 原生窗口拖放事件：
  // 1) 若「导入到本地书库」弹窗已打开，直接把路径追加进弹窗（绝不覆盖弹窗或丢弃新拖入项）
  // 2) 拖放图片到封面区直接换封面
  // 3) 拖放 JSON/CSV/TXT 到「导入译名」投放区直接导入译名
  // 4) 其余拖放归档/文件夹直接打开导入弹窗
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    const isImageFile = (p: string) =>
      /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(p.trim());
    const isTranslationFile = (p: string) =>
      /\.(json|csv|txt)$/i.test(p.trim());
    const isTachibkFile = (p: string) =>
      /\.(tachibk|gz)$/i.test(p.trim());
    const findHit = (pos: { x: number; y: number } | undefined, selector: string) => {
      if (!pos) return null;
      const dpr = window.devicePixelRatio || 1;
      return (
        document
          .elementFromPoint(pos.x / dpr, pos.y / dpr)
          ?.closest<HTMLElement>(selector) ?? null
      );
    };
    const findCoverDropTarget = (pos?: { x: number; y: number }) => {
      const hit = findHit(
        pos,
        "[data-cover-drop-work], [data-cover-drop-chapter], [data-cover-drop-folder]",
      );
      if (!hit) return null;
      if (hit.dataset.coverDropWork) {
        return { kind: "work" as const, id: Number(hit.dataset.coverDropWork) };
      }
      if (hit.dataset.coverDropChapter) {
        return {
          kind: "chapter" as const,
          id: Number(hit.dataset.coverDropChapter),
        };
      }
      if (hit.dataset.coverDropFolder) {
        return {
          kind: "folder" as const,
          id: Number(hit.dataset.coverDropFolder),
        };
      }
      return null;
    };

    const clearDropHovers = () => {
      window.dispatchEvent(
        new CustomEvent("mienna:cover-drag-hover", { detail: null }),
      );
      window.dispatchEvent(
        new CustomEvent("mienna:translation-drag-hover", { detail: false }),
      );
      window.dispatchEvent(
        new CustomEvent("mienna:tachibk-drag-hover", { detail: false }),
      );
      window.dispatchEvent(
        new CustomEvent("mienna:import-drag-hover", { detail: false }),
      );
    };

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type === "over" || event.payload.type === "enter") {
          if (importModalOpenRef.current) {
            clearDropHovers();
            window.dispatchEvent(
              new CustomEvent("mienna:import-drag-hover", { detail: true }),
            );
            setDragHovering(false);
            return;
          }
          const coverHit = findCoverDropTarget(event.payload.position);
          const transHit = coverHit
            ? null
            : findHit(event.payload.position, "[data-translation-drop-zone]");
          const tachibkHit =
            coverHit || transHit
              ? null
              : findHit(event.payload.position, "[data-tachibk-drop-zone]");
          window.dispatchEvent(
            new CustomEvent("mienna:cover-drag-hover", { detail: coverHit }),
          );
          window.dispatchEvent(
            new CustomEvent("mienna:translation-drag-hover", {
              detail: Boolean(transHit),
            }),
          );
          window.dispatchEvent(
            new CustomEvent("mienna:tachibk-drag-hover", {
              detail: Boolean(tachibkHit),
            }),
          );
          window.dispatchEvent(
            new CustomEvent("mienna:import-drag-hover", { detail: false }),
          );
          setDragHovering(!coverHit && !transHit && !tachibkHit);
        } else if (event.payload.type === "leave") {
          clearDropHovers();
          setDragHovering(false);
        } else if (event.payload.type === "drop") {
          clearDropHovers();
          setDragHovering(false);

          const droppedPaths = event.payload.paths ?? [];
          if (droppedPaths.length === 0) return;

          if (importModalOpenRef.current) {
            window.dispatchEvent(
              new CustomEvent("mienna:import-drop-paths", {
                detail: droppedPaths,
              }),
            );
            return;
          }

          const coverHit = findCoverDropTarget(event.payload.position);
          if (
            coverHit &&
            droppedPaths.length === 1 &&
            isImageFile(droppedPaths[0])
          ) {
            window.dispatchEvent(
              new CustomEvent("mienna:cover-drop-file", {
                detail: { ...coverHit, filePath: droppedPaths[0] },
              }),
            );
            return;
          }

          const transHit = findHit(
            event.payload.position,
            "[data-translation-drop-zone]",
          );
          if (transHit) {
            const matched = droppedPaths.filter(isTranslationFile);
            if (matched.length > 0) {
              window.dispatchEvent(
                new CustomEvent("mienna:translation-drop-files", {
                  detail: matched,
                }),
              );
              return;
            }
          }

          const tachibkHit = findHit(
            event.payload.position,
            "[data-tachibk-drop-zone]",
          );
          if (tachibkHit) {
            const matched = droppedPaths.find(isTachibkFile);
            if (matched) {
              window.dispatchEvent(
                new CustomEvent("mienna:tachibk-drop-file", {
                  detail: matched,
                }),
              );
              return;
            }
          }

          setImportModalPaths(droppedPaths);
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

  // 监听后台扫描状态：
  // 1) 后台文件监听自动扫完且有增删/认领时静默刷新书架；
  // 2) 扫描持续超过 800ms 才浮出安静的小胶囊，避免短耗时闪屏打扰。
  useEffect(() => {
    if (health.status !== "ok") return;
    let cancelled = false;
    let timer: number | null = null;

    const poll = async () => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        timer = window.setTimeout(() => void poll(), 4000);
        return;
      }
      let nextDelay = 3000;
      try {
        const st = await fetchScanStatus();
        if (cancelled) return;
        setBackendScan((prev) =>
          prev.scanning === st.scanning &&
          prev.currentRootId === st.current_root_id
            ? prev
            : { scanning: st.scanning, currentRootId: st.current_root_id },
        );
        if (st.scanning) {
          nextDelay = 1000;
        }
        const completedAt = st.last_completed_at ?? null;
        if (!scanStatusBootstrappedRef.current) {
          scanStatusBootstrappedRef.current = true;
          lastSeenScanAtRef.current = completedAt;
        } else if (
          completedAt !== null &&
          completedAt !== lastSeenScanAtRef.current
        ) {
          lastSeenScanAtRef.current = completedAt;
          const rep = st.last_report;
          if (
            rep &&
            rep.chapters_added + rep.chapters_reclaimed + rep.chapters_removed >
              0
          ) {
            void loadRoots();
            bumpRefresh();
          }
        }
      } catch {
        // 忽略短暂轮询失败
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void poll(), nextDelay);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        void poll();
      }
    };

    void poll();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [health.status, loadRoots, bumpRefresh]);

  const anyScanning = scanning || backendScan.scanning;

  useEffect(() => {
    if (!anyScanning) {
      setShowScanPill(false);
      return;
    }
    const timer = window.setTimeout(() => setShowScanPill(true), 800);
    return () => window.clearTimeout(timer);
  }, [anyScanning]);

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

  // 单一事实来源：构造当前书架筛选对应的普通随机上下文（不锁定 work_id）
  const buildActiveShelfRandomScope = useCallback(
    (anchorWorkId?: number): RandomPickRequest => ({
      pool: "filtered",
      q: shelfFilter.queryText.trim() || undefined,
      status: shelfFilter.statusFilter,
      mark_mode: shelfFilter.markMode,
      root_id: shelfFilter.selectedRootId,
      collection_id: shelfFilter.selectedCategoryId,
      personal_list_id: shelfFilter.selectedPersonalListId,
      tag_id: activeTagFilter?.id,
      ...(anchorWorkId !== undefined ? { anchor_work_id: anchorWorkId } : {}),
    }),
    [shelfFilter, activeTagFilter],
  );

  const handleOpenReader = useCallback(
    (
      chapterId: number,
      initialPage?: number,
      randomScope?: RandomPickRequest,
    ) => {
      const mergedScope: RandomPickRequest = {
        ...buildActiveShelfRandomScope(randomScope?.anchor_work_id),
        ...(randomScope ?? {}),
        pool: "filtered",
        work_id: undefined,
      };
      if (randomScope?.anchor_work_id) {
        rememberVisitedWork(randomScope.anchor_work_id);
      }
      setRandomStack([]);
      randomStackRef.current = [];
      lastReadingScopeRef.current = mergedScope;
      lastReadingPosRef.current = {
        workId: randomScope?.anchor_work_id ?? 0,
        chapterId,
        pageIndex: initialPage ?? 0,
      };
      setReaderSession({
        chapterId,
        workId: randomScope?.anchor_work_id,
        initialPage,
        entryDirection: "direct",
        randomScope: mergedScope,
        returnToWorkDetail: true,
        returnTab: resolveOriginTab(),
      });
    },
    [
      buildActiveShelfRandomScope,
      rememberVisitedWork,
      resolveOriginTab,
    ],
  );

  const handleSelectChapterInReader = useCallback(
    (
      chapterId: number,
      initialPage?: number,
      entryDirection: ChapterEntryDirection = "direct",
      departingPos?: RandomHistoryEntry,
    ) => {
      if (departingPos && departingPos.chapterId !== chapterId) {
        const prev = randomStackRef.current;
        const tail = prev[prev.length - 1];
        const nextStack =
          tail && tail.chapterId === departingPos.chapterId
            ? [...prev.slice(0, -1), departingPos]
            : [...prev.slice(-29), departingPos];
        randomStackRef.current = nextStack;
        setRandomStack(nextStack);
      }
      setReaderSession((prev) => {
        const nextScope = prev?.randomScope ?? buildActiveShelfRandomScope();
        lastReadingScopeRef.current = nextScope;
        lastReadingPosRef.current = {
          workId: prev?.workId ?? departingPos?.workId ?? 0,
          chapterId,
          pageIndex: initialPage ?? 0,
        };
        return {
          chapterId,
          workId: prev?.workId,
          initialPage,
          entryDirection,
          randomScope: nextScope,
          returnToWorkDetail: true,
          returnTab: prev?.returnTab ?? resolveOriginTab(),
        };
      });
    },
    [buildActiveShelfRandomScope, resolveOriginTab],
  );

  const handleRandomPickFromShelf = useCallback(
    async (scope: RandomPickRequest) => {
      try {
        const picked = await pickRandomChapter(scope);
        setRandomStack([]);
        randomStackRef.current = [];
        rememberVisitedWork(picked.work_id);
        // 锁定进入阅读器时的藏库筛选上下文作为阅读器内随机对象池（对齐手机端 LocalReadingFilter）
        const readerScope: RandomPickRequest =
          scope.pool === "good_doujin"
            ? {
                ...buildActiveShelfRandomScope(picked.work_id),
                pool: "filtered",
              }
            : {
                ...buildActiveShelfRandomScope(picked.work_id),
                ...(scope.pool === "in_work" ? {} : scope),
                pool: "filtered",
                work_id: undefined,
                anchor_work_id: picked.work_id,
              };
        lastReadingScopeRef.current = readerScope;
        lastReadingPosRef.current = {
          workId: picked.work_id,
          chapterId: picked.chapter_id,
          pageIndex: picked.is_read ? 0 : picked.read_page,
        };
        setReaderSession({
          chapterId: picked.chapter_id,
          workId: picked.work_id,
          // 不强塞 picked.read_page，交由 ReaderView 统一通过 resolveResumePageIndex 决定（未读直达中途页，已读从第 1 页重看）
          initialPage: undefined,
          entryDirection: "direct",
          randomScope: readerScope,
          returnToWorkDetail: true,
          returnTab: resolveOriginTab(),
        });
        if (picked.cooldown_reset) {
          showNotice("本轮已抽完，重新随机");
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : "没有可抽取的作品");
      }
    },
    [
      buildActiveShelfRandomScope,
      rememberVisitedWork,
      resolveOriginTab,
      showNotice,
    ],
  );

  const handleRandomNextInReader = useCallback(
    async (
      pool: RandomPoolKind,
      currentWorkId: number,
      currentChapterId: number,
      currentPage: number,
    ): Promise<boolean> => {
      // 保留进入阅读器时锁定的随机对象池（对齐手机端逻辑），仅动态刷新锚点作品与排除项
      const lockedScope =
        readerSession?.randomScope ?? buildActiveShelfRandomScope(currentWorkId);
      const requestScope: RandomPickRequest =
        pool === "in_work"
          ? {
              pool: "in_work",
              work_id: currentWorkId,
              exclude_chapter_id: currentChapterId,
            }
          : pool === "good_doujin"
            ? {
                pool: "good_doujin",
                root_id: lockedScope.root_id ?? shelfFilter.selectedRootId,
                exclude_work_id: currentWorkId,
                exclude_chapter_id: currentChapterId,
              }
            : {
                ...lockedScope,
                pool: "filtered",
                work_id: undefined,
                anchor_work_id: currentWorkId,
                exclude_work_id: currentWorkId,
                exclude_chapter_id: currentChapterId,
              };

      try {
        const picked = await pickRandomChapter(requestScope);
        rememberVisitedWork(picked.work_id);
        const nextStack = [
          ...randomStackRef.current.slice(-29),
          {
            workId: currentWorkId,
            chapterId: currentChapterId,
            pageIndex: currentPage,
          },
        ];
        randomStackRef.current = nextStack;
        setRandomStack(nextStack);
        const nextScope: RandomPickRequest = {
          ...lockedScope,
          anchor_work_id: picked.work_id,
        };
        lastReadingScopeRef.current = nextScope;
        lastReadingPosRef.current = {
          workId: picked.work_id,
          chapterId: picked.chapter_id,
          pageIndex: picked.is_read ? 0 : picked.read_page,
        };
        setReaderSession({
          chapterId: picked.chapter_id,
          workId: picked.work_id,
          initialPage: undefined,
          entryDirection: "direct",
          randomScope: nextScope,
          returnToWorkDetail: true,
          returnTab: readerSession?.returnTab ?? resolveOriginTab(),
        });
        if (picked.cooldown_reset) {
          showNotice(
            pool === "good_doujin"
              ? "珍藏已抽完，重新随机"
              : pool === "in_work"
                ? "本合集已抽完，重新随机"
                : "本轮已抽完，重新随机",
          );
        }
        return true;
      } catch (err) {
        showNotice(
          err instanceof Error
            ? err.message
            : pool === "in_work"
              ? "当前作者下没有其他可抽篇目"
              : "没有更多可抽取的作品",
        );
        return false;
      }
    },
    [
      readerSession,
      buildActiveShelfRandomScope,
      rememberVisitedWork,
      resolveOriginTab,
      shelfFilter.selectedRootId,
      showNotice,
    ],
  );

  const handleRandomBackInReader = useCallback((): boolean => {
    const prev = randomStackRef.current;
    if (prev.length === 0) return false;
    const last = prev[prev.length - 1];
    const nextStack = prev.slice(0, -1);
    randomStackRef.current = nextStack;
    setRandomStack(nextStack);
    if (last.workId > 0) {
      rememberVisitedWork(last.workId);
    }
    lastReadingPosRef.current = last;
    setReaderSession((curr) => ({
      chapterId: last.chapterId,
      workId: last.workId > 0 ? last.workId : undefined,
      initialPage: last.pageIndex,
      entryDirection: "direct",
      randomScope:
        curr?.randomScope ??
        lastReadingScopeRef.current ??
        buildActiveShelfRandomScope(),
      returnToWorkDetail: true,
      returnTab: curr?.returnTab ?? resolveOriginTab(),
    }));
    return true;
  }, [buildActiveShelfRandomScope, rememberVisitedWork, resolveOriginTab]);

  /** 阅读器外全局按 C / / / Num.：一键续读最近阅读（误退出不丢本轮回退栈；冷启动兜底读历史最新篇目）。 */
  const handleResumeLastReading = useCallback(async () => {
    const originTab = resolveOriginTab();
    const cached = lastReadingPosRef.current;
    if (cached && cached.chapterId > 0) {
      if (cached.workId > 0) {
        rememberVisitedWork(cached.workId);
      }
      setReaderSession({
        chapterId: cached.chapterId,
        workId: cached.workId > 0 ? cached.workId : undefined,
        // 若退出阅读器后发生过跨端同步、删页、手动标已读/未读或库刷新，放弃旧内存页码改由后端最新进度续读
        initialPage: lastReadingPosStaleRef.current ? undefined : cached.pageIndex,
        entryDirection: "direct",
        randomScope:
          lastReadingScopeRef.current ??
          buildActiveShelfRandomScope(
            cached.workId > 0 ? cached.workId : undefined,
          ),
        returnToWorkDetail: true,
        returnTab: originTab,
      });
      return;
    }

    try {
      const res = await fetchUnifiedHistory({ limit: 8, groupBy: "chapter" });
      const latestLocal = res.items.find((entry) => entry.chapter !== null);
      if (!latestLocal?.chapter) {
        showNotice("暂无最近阅读记录");
        return;
      }
      const ch = latestLocal.chapter;
      const scope = buildActiveShelfRandomScope(ch.work_id);
      rememberVisitedWork(ch.work_id);
      lastReadingScopeRef.current = scope;
      lastReadingPosRef.current = {
        workId: ch.work_id,
        chapterId: ch.id,
        pageIndex: ch.is_read ? 0 : ch.read_page,
      };
      setReaderSession({
        chapterId: ch.id,
        workId: ch.work_id,
        initialPage: undefined,
        entryDirection: "direct",
        randomScope: scope,
        returnToWorkDetail: true,
        returnTab: originTab,
      });
    } catch {
      showNotice("无法读取最近阅读记录");
    }
  }, [
    buildActiveShelfRandomScope,
    rememberVisitedWork,
    resolveOriginTab,
    showNotice,
  ]);

  const handlePrepareCloseReader = useCallback(
    async (closedWorkId?: number, lastPos?: RandomHistoryEntry) => {
      openWorkSeqRef.current++;
      const targetWorkId =
        closedWorkId ?? lastPos?.workId ?? readerSession?.workId;
      const targetChapterId =
        lastPos?.chapterId ?? readerSession?.chapterId ?? null;
      const originTab = readerSession?.returnTab ?? resolveOriginTab();
      const anchorTab: ReturnAnchorTab =
        originTab === "lists" || originTab === "history"
          ? originTab
          : "library";
      const shouldReturnToWork = Boolean(
        readerSession?.returnToWorkDetail && targetWorkId,
      );

      clearExitTimers();
      coverMorphController.cancel();
      setExitingWork(null);
      setDetailEnterFade(false);

      if (shouldReturnToWork && targetWorkId) {
        // 阅读器背后先预热目标作品最新详情，再把底层切到该作品，彻底消灭「旧作者详情页」中间态
        await Promise.race([
          prefetchWorkDetail(targetWorkId, true),
          new Promise<null>((resolve) =>
            window.setTimeout(() => resolve(null), 150),
          ),
        ]);
        setSelectedWork((prev) =>
          prev?.workId === targetWorkId
            ? { ...prev, returnTab: prev.returnTab ?? originTab }
            : { workId: targetWorkId, returnTab: originTab },
        );
      } else {
        setSelectedWork(null);
        setActiveTab(originTab);
        if (targetWorkId || targetChapterId) {
          const sig: ReturnAnchorSignal = {
            workId: targetWorkId ?? null,
            chapterId: targetChapterId,
            token: Date.now(),
          };
          // 阅读器遮盖期间直接对齐底层列表，揭幕瞬间零跳动
          prepareReturnAnchor(anchorTab, sig);
          setReturnAnchor({ ...sig, tab: originTab });
        }
      }
    },
    [clearExitTimers, readerSession, resolveOriginTab],
  );

  const handleCloseReader = useCallback(
    (closedWorkId?: number, lastPos?: RandomHistoryEntry) => {
      openWorkSeqRef.current++;
      const targetWorkId = closedWorkId ?? lastPos?.workId ?? readerSession?.workId;
      const targetChapterId = lastPos?.chapterId ?? readerSession?.chapterId ?? null;
      const originTab = readerSession?.returnTab ?? resolveOriginTab();
      const shouldReturnToWork = Boolean(
        readerSession?.returnToWorkDetail && targetWorkId,
      );
      if (lastPos && lastPos.chapterId > 0) {
        lastReadingPosRef.current = lastPos;
        lastReadingPosStaleRef.current = false;
      } else if (readerSession) {
        lastReadingPosRef.current = {
          workId: targetWorkId ?? 0,
          chapterId: readerSession.chapterId,
          pageIndex: readerSession.initialPage ?? 0,
        };
        lastReadingPosStaleRef.current = true;
      }
      if (targetWorkId) {
        rememberVisitedWork(targetWorkId);
      }
      setReaderSession(null);
      // 兜底确保状态已到位（正常路径已在 handlePrepareCloseReader 中完成备底）
      if (shouldReturnToWork && targetWorkId) {
        setSelectedWork((prev) =>
          prev?.workId === targetWorkId
            ? { ...prev, returnTab: prev.returnTab ?? originTab }
            : { workId: targetWorkId, returnTab: originTab },
        );
      } else {
        setSelectedWork(null);
        setActiveTab(originTab);
        if (targetWorkId || targetChapterId) {
          setReturnAnchor((prev) =>
            prev?.tab === originTab &&
            prev.workId === (targetWorkId ?? null) &&
            prev.chapterId === targetChapterId
              ? prev
              : {
                  tab: originTab,
                  workId: targetWorkId ?? null,
                  chapterId: targetChapterId,
                  token: Date.now(),
                },
          );
        }
      }
      bumpRefresh({ preserveLastReadingPos: true });
      // 退出阅读器后在后台静默推送最新阅读进度（仅在启用云同步/离线中转时生效）
      void triggerSilentRelaySync(3_000).then((synced) => {
        if (synced) notifySyncApplied();
      });
    },
    [bumpRefresh, notifySyncApplied, readerSession, rememberVisitedWork, resolveOriginTab],
  );

  const handlePrepareOpenWorkDetailFromReader = useCallback(
    async (workId: number, lastPos?: RandomHistoryEntry) => {
      openWorkSeqRef.current++;
      const originTab = readerSession?.returnTab ?? resolveOriginTab();
      if (lastPos && lastPos.chapterId > 0) {
        lastReadingPosRef.current = lastPos;
        lastReadingPosStaleRef.current = false;
      }
      clearExitTimers();
      coverMorphController.cancel();
      setExitingWork(null);
      setDetailEnterFade(false);
      rememberVisitedWork(workId);
      // 先在阅读器 100% 遮盖下预取目标作品最新详情并挂载详情页，淡出阅读器时直接揭开完整详情页（零历史页中间态）
      await Promise.race([
        prefetchWorkDetail(workId, true),
        new Promise<null>((resolve) =>
          window.setTimeout(() => resolve(null), 150),
        ),
      ]);
      setSelectedWork({ workId, returnTab: originTab });
    },
    [clearExitTimers, readerSession, rememberVisitedWork, resolveOriginTab],
  );

  const handleOpenWorkDetailFromReader = useCallback(
    (workId: number, lastPos?: RandomHistoryEntry) => {
      openWorkSeqRef.current++;
      const originTab = readerSession?.returnTab ?? resolveOriginTab();
      if (lastPos && lastPos.chapterId > 0) {
        lastReadingPosRef.current = lastPos;
        lastReadingPosStaleRef.current = false;
      }
      setReaderSession(null);
      clearExitTimers();
      coverMorphController.cancel();
      setExitingWork(null);
      setDetailEnterFade(false);
      rememberVisitedWork(workId);
      setSelectedWork((prev) =>
        prev?.workId === workId
          ? prev
          : { workId, returnTab: originTab },
      );
      bumpRefresh({ preserveLastReadingPos: true });
      void triggerSilentRelaySync(3_000).then((synced) => {
        if (synced) notifySyncApplied();
      });
    },
    [
      bumpRefresh,
      clearExitTimers,
      notifySyncApplied,
      readerSession,
      rememberVisitedWork,
      resolveOriginTab,
    ],
  );

  const handleGoHome = useCallback(() => {
    openWorkSeqRef.current++;
    clearExitTimers();
    coverMorphController.cancel();
    setExitingWork(null);
    setDetailEnterFade(false);
    setSelectedWork(null);
    setActiveTab("library");
    setActiveTagFilter(null);
    // 若已在藏库主页，顺滑滚回顶部
    window.dispatchEvent(new CustomEvent("mienna:library-scroll-top"));
  }, [clearExitTimers]);

  const handleSelectTab = (tab: NavTab) => {
    if (tab === "library") {
      if (selectedWork !== null) {
        // 详情页中点击已变形的「续读」胶囊：直接回到该作者上次读到的篇目与页码
        setResumeInDetailSignal((n) => n + 1);
        return;
      }
      if (activeTab === "library") {
        // 藏库页中再次点击「藏库」：滚到并高亮上次访问的作品
        setLocateWorkSignal({ workId: lastVisitedWorkId, token: Date.now() });
        return;
      }
      openWorkSeqRef.current++;
      clearExitTimers();
      coverMorphController.cancel();
      setExitingWork(null);
      setDetailEnterFade(false);
      setActiveTab("library");
      return;
    }
    openWorkSeqRef.current++;
    clearExitTimers();
    coverMorphController.cancel();
    setExitingWork(null);
    setDetailEnterFade(false);
    setSelectedWork(null);
    setActiveTab(tab);
  };

  // 全站防呆焦点隔离：
  // 1) 非输入框区域彻底拦截浏览器原生 Tab 遍历（避免乱跳左栏/顶栏按钮或莫名滚页）；
  // 2) 鼠标点击非输入按钮后自动清掉原生按钮焦点残留，杜绝随后按空格/回车误重按。
  useEffect(() => {
    const onGlobalTabShield = (e: KeyboardEvent) => {
      if (e.key === "Tab" && !isEditableElement(e.target)) {
        e.preventDefault();
      }
    };
    const onMouseClickBlurButton = (e: MouseEvent) => {
      if (e.detail <= 0) return;
      const target = e.target as HTMLElement | null;
      if (!target || isEditableElement(target)) return;
      const btn = target.closest("button");
      if (btn) {
        window.requestAnimationFrame(() => {
          const active = document.activeElement;
          if (active instanceof HTMLButtonElement) {
            active.blur();
          }
        });
      }
    };
    window.addEventListener("keydown", onGlobalTabShield);
    window.addEventListener("click", onMouseClickBlurButton);
    return () => {
      window.removeEventListener("keydown", onGlobalTabShield);
      window.removeEventListener("click", onMouseClickBlurButton);
    };
  }, []);

  // 全局非阅读态键盘导航：
  // 1) C / / / Num. 一键续读最近阅读；
  // 2) 1 / 2 / 3 / 4 直达 藏库 / 清单 / 历史 / 设置（主内容区与左栏彻底隔离）。
  useEffect(() => {
    if (readerSession !== null || closeModalOpen || importModalPaths !== null) {
      return;
    }
    const onGlobalNavKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableElement(e.target)) return;

      // 1) 全局一键续读最近阅读（C / / / Num.）
      if (matchesShortcut(e, shortcuts.randomBack)) {
        e.preventDefault();
        void handleResumeLastReading();
        return;
      }

      // 2) 裸数字键 1 / 2 / 3 / 4 直达顶级页面
      if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        let targetTab: NavTab | null = null;
        if (e.code === "Digit1") targetTab = "library";
        else if (e.code === "Digit2") targetTab = "lists";
        else if (e.code === "Digit3") targetTab = "history";
        else if (e.code === "Digit4") targetTab = "settings";
        if (targetTab) {
          e.preventDefault();
          openWorkSeqRef.current++;
          clearExitTimers();
          coverMorphController.cancel();
          setExitingWork(null);
          setDetailEnterFade(false);
          setSelectedWork(null);
          setActiveTab(targetTab);
          return;
        }
      }
    };
    window.addEventListener("keydown", onGlobalNavKeyDown);
    return () => window.removeEventListener("keydown", onGlobalNavKeyDown);
  }, [
    readerSession,
    closeModalOpen,
    importModalPaths,
    shortcuts.randomBack,
    clearExitTimers,
    handleResumeLastReading,
  ]);

  const handleOpenSyncSettings = useCallback(() => {
    openWorkSeqRef.current++;
    clearExitTimers();
    coverMorphController.cancel();
    setExitingWork(null);
    setDetailEnterFade(false);
    setSelectedWork(null);
    setSettingsNav({
      category: "data",
      dataSubPage: "sync",
      token: Date.now(),
    });
    setActiveTab("settings");
  }, [clearExitTimers]);

  return (
    <div className="relative flex h-full w-full overflow-hidden bg-background text-on-surface">
      <NavigationRail
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        onGoHome={handleGoHome}
        libraryActionMode={
          selectedWork !== null
            ? "resume"
            : activeTab === "library"
              ? "locate"
              : "default"
        }
        isDark={appearance.isDark}
        onToggleTheme={appearance.toggleQuickDarkLight}
        syncIndicator={syncIndicator}
        onOpenSyncSettings={handleOpenSyncSettings}
        hasUpdate={updater.hasUnignoredUpdate}
      />

      <div
        ref={mainContentRef}
        className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
      >
        {/* 三大高频主视图首次访问后保活：切 Tab 与进出详情页均 0ms 瞬切、零封面重解码、滚动条原生不丢失 */}
        {(() => {
          if (selectedWork === null) {
            if (activeTab === "library") {
              tabRefreshRef.current.library = refreshSignal;
            } else if (activeTab === "lists") {
              tabRefreshRef.current.lists = refreshSignal;
            } else if (activeTab === "history") {
              tabRefreshRef.current.history = refreshSignal;
            }
          }
          const baseSuspended =
            selectedWork !== null ||
            Boolean(readerSession) ||
            importModalPaths !== null ||
            closeModalOpen;

          return (
            <div
              aria-hidden={selectedWork !== null}
              className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              {visitedTabs.library && (
                <div
                  aria-hidden={activeTab !== "library" || selectedWork !== null}
                  className={`absolute inset-0 flex min-h-0 flex-col overflow-hidden ${
                    activeTab === "library"
                      ? "visible z-10"
                      : "invisible pointer-events-none z-0"
                  }`}
                >
                  <LibraryView
                    roots={roots}
                    filter={shelfFilter}
                    onChangeFilter={setShelfFilter}
                    onOpenAddRoot={() => void handleOpenAddRoot()}
                    onOpenWork={openWorkDetail}
                    onOpenReader={handleOpenReader}
                    onRandomPick={(scope) =>
                      void handleRandomPickFromShelf(scope)
                    }
                    activeTagFilter={activeTagFilter}
                    onClearTagFilter={() => setActiveTagFilter(null)}
                    onNotify={showNotice}
                    onShowUndo={undoPill.show}
                    onLibraryChanged={() => {
                      void loadRoots();
                      bumpRefresh();
                    }}
                    refreshSignal={tabRefreshRef.current.library}
                    locateWorkSignal={locateWorkSignal}
                    returnAnchor={
                      returnAnchor?.tab === "library" ? returnAnchor : null
                    }
                    suspended={activeTab !== "library" || baseSuspended}
                    sourceMode={sourceMode}
                    phoneOnline={phoneOnline}
                    phoneDeviceName={phoneDeviceName}
                    onSwitchSourceMode={(next) => {
                      setLibrarySourceMode(next);
                      showNotice(
                        next === "remote"
                          ? `已切换至手机主库（${phoneDeviceName || "Mihon"}）`
                          : "已切回电脑本机书库",
                      );
                    }}
                  />
                </div>
              )}

              {visitedTabs.lists && (
                <div
                  aria-hidden={activeTab !== "lists" || selectedWork !== null}
                  className={`absolute inset-0 flex min-h-0 flex-col overflow-hidden ${
                    activeTab === "lists"
                      ? "visible z-10"
                      : "invisible pointer-events-none z-0"
                  }`}
                >
                  <PersonalListsView
                    onOpenReader={(chapterId, page) =>
                      handleOpenReader(chapterId, page)
                    }
                    onOpenWork={(workId) => openWorkDetail(workId)}
                    onRandomPick={(scope) =>
                      void handleRandomPickFromShelf(scope)
                    }
                    onNotify={showNotice}
                    onShowUndo={undoPill.show}
                    refreshSignal={tabRefreshRef.current.lists}
                    returnAnchor={
                      returnAnchor?.tab === "lists" ? returnAnchor : null
                    }
                    suspended={activeTab !== "lists" || baseSuspended}
                    onBackToLibrary={() => {
                      openWorkSeqRef.current++;
                      clearExitTimers();
                      coverMorphController.cancel();
                      setExitingWork(null);
                      setActiveTab("library");
                    }}
                  />
                </div>
              )}

              {visitedTabs.history && (
                <div
                  aria-hidden={activeTab !== "history" || selectedWork !== null}
                  className={`absolute inset-0 flex min-h-0 flex-col overflow-hidden ${
                    activeTab === "history"
                      ? "visible z-10"
                      : "invisible pointer-events-none z-0"
                  }`}
                >
                  <HistoryView
                    onOpenReader={(chapterId, page) =>
                      handleOpenReader(chapterId, page)
                    }
                    onOpenWork={(workId) => openWorkDetail(workId)}
                    onNotify={showNotice}
                    onShowUndo={undoPill.show}
                    refreshSignal={tabRefreshRef.current.history}
                    returnAnchor={
                      returnAnchor?.tab === "history" ? returnAnchor : null
                    }
                    suspended={activeTab !== "history" || baseSuspended}
                    onBackToLibrary={() => {
                      openWorkSeqRef.current++;
                      clearExitTimers();
                      coverMorphController.cancel();
                      setExitingWork(null);
                      setActiveTab("library");
                    }}
                  />
                </div>
              )}

              {activeTab === "settings" && (
                <div className="absolute inset-0 z-10 flex min-h-0 flex-col overflow-hidden bg-background">
                  <SettingsView
                    roots={roots}
                    updater={updater}
                    appearance={appearance}
                    onRootsChanged={() => {
                      void loadRoots();
                      bumpRefresh();
                    }}
                    onOpenImport={handleOpenImport}
                    onOpenLibrary={() => setActiveTab("library")}
                    onNotify={showNotice}
                    refreshSignal={refreshSignal}
                    suspended={
                      Boolean(readerSession) ||
                      importModalPaths !== null ||
                      closeModalOpen
                    }
                    initialNavigation={settingsNav}
                  />
                </div>
              )}
            </div>
          );
        })()}

        {/* 漫画详情覆盖层：进出共用同一 key；采用连续可逆 transition-opacity（半途折返零跳闪） */}
        {(() => {
          const panelWork = selectedWork ?? exitingWork;
          if (!panelWork) return null;
          const isExiting = selectedWork === null;
          return (
            <DetailOverlayShell
              key={`work-detail-${panelWork.workId}`}
              fadeIn={detailEnterFade}
              exiting={isExiting}
            >
              <WorkDetailView
                workId={panelWork.workId}
                initialMarkFilter={panelWork.markFilter}
                suspended={
                  isExiting ||
                  Boolean(readerSession) ||
                  importModalPaths !== null ||
                  closeModalOpen
                }
                onBack={() => {
                  if (!selectedWork) return;
                  openWorkSeqRef.current++;
                  clearExitTimers();
                  const leaving = selectedWork;
                  const leavingWorkId = leaving.workId;
                  const targetTab: ReturnAnchorTab =
                    leaving.returnTab === "lists" ||
                    leaving.returnTab === "history"
                      ? leaving.returnTab
                      : "library";
                  const matchedChapterId =
                    lastReadingPosRef.current?.workId === leavingWorkId
                      ? lastReadingPosRef.current.chapterId
                      : null;

                  // 若进场封面仍在半空飞行，直接从半空当前位置丝滑反向收回
                  const liveMidAir =
                    coverMorphController.getLiveRect(leavingWorkId);
                  const detailAnchorEl = liveMidAir
                    ? null
                    : document.querySelector<HTMLElement>(
                        `[data-detail-cover-anchor="${leavingWorkId}"]`,
                      );
                  const fromSnap = liveMidAir
                    ? { rect: liveMidAir.rect, src: liveMidAir.src }
                    : extractCoverSnapshot(detailAnchorEl);

                  const signal: ReturnAnchorSignal = {
                    workId: leavingWorkId,
                    chapterId: matchedChapterId,
                    token: Date.now(),
                  };
                  const toSnap = prepareReturnAnchor(targetTab, signal);
                  if (fromSnap && toSnap) {
                    coverMorphController.start({
                      direction: "exit",
                      workId: leavingWorkId,
                      src: fromSnap.src,
                      from: fromSnap.rect,
                      to: toSnap.rect,
                      scrollContainer: toSnap.scrollContainer,
                      bounds: measureContentBounds(),
                    });
                  } else {
                    coverMorphController.cancel();
                  }

                  setDetailEnterFade(false);
                  setReturnAnchor({
                    ...signal,
                    tab: targetTab,
                  });
                  setExitingWork(leaving);
                  setSelectedWork(null);
                  setActiveTab(targetTab);

                  exitUnmountTimerRef.current = window.setTimeout(() => {
                    exitUnmountTimerRef.current = null;
                    setExitingWork(null);
                  }, 240);

                  // 将退回后的列表保底刷新延后到过渡结束，避免飞行中途重排/重渲染 500+ 卡片
                  deferredExitRefreshTimerRef.current = window.setTimeout(() => {
                    deferredExitRefreshTimerRef.current = null;
                    void loadRoots();
                    bumpRefresh();
                  }, 340);
                }}
                onOpenReader={handleOpenReader}
                onRandomPick={(scope) => void handleRandomPickFromShelf(scope)}
                onFilterByTag={(tag) => {
                  clearExitTimers();
                  coverMorphController.cancel();
                  setExitingWork(null);
                  setDetailEnterFade(false);
                  setActiveTagFilter(tag);
                  setSelectedWork(null);
                  setActiveTab("library");
                }}
                onNotify={showNotice}
                onShowUndo={undoPill.show}
                refreshSignal={refreshSignal}
                resumeSignal={resumeInDetailSignal}
              />
            </DetailOverlayShell>
          );
        })()}

        {/* 后台长耗时扫描时才在左下角浮出的安静胶囊（阅读器与设置页内不打扰） */}
        {!readerSession && activeTab !== "settings" && showScanPill && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute bottom-5 left-5 z-30 flex items-center gap-2 rounded-full border border-outline-variant/50 bg-surface-container-high/95 px-3.5 py-1.5 text-xs text-on-surface-variant shadow-md backdrop-blur-sm"
          >
            <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
            <span>
              {(() => {
                if (roots.length > 1 && backendScan.currentRootId !== null) {
                  const activeRoot = roots.find(
                    (r) => r.id === backendScan.currentRootId,
                  );
                  if (activeRoot) {
                    return `同步藏库中 · ${activeRoot.name}`;
                  }
                }
                return "同步藏库中…";
              })()}
            </span>
          </div>
        )}
      </div>

      <CoverMorphOverlay />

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
          entryDirection={readerSession.entryDirection ?? "direct"}
          syncAppliedRev={syncAppliedRev}
          flushExitRef={readerFlushExitRef}
          canStepBackRandom={randomStack.length > 0}
          pendingDeletedEntryNames={
            pageDeletion.batch &&
            pageDeletion.batch.chapterId === readerSession.chapterId
              ? pageDeletion.batch.entryNames
              : EMPTY_STRING_ARRAY
          }
          committedPageDeletion={committedPageDeletion}
          onQueueDeletePages={(cid, names) => pageDeletion.queueDelete(cid, names)}
          onPrepareClose={handlePrepareCloseReader}
          onClose={handleCloseReader}
          onPrepareWorkDetail={handlePrepareOpenWorkDetailFromReader}
          onOpenWorkDetail={handleOpenWorkDetailFromReader}
          onSelectChapter={handleSelectChapterInReader}
          onRandomNext={(pool, wid, cid, page) =>
            handleRandomNextInReader(pool, wid, cid, page)
          }
          onRandomBack={handleRandomBackInReader}
          onCoverUpdated={bumpRefresh}
        />
      )}

      {/* 极简留白关闭卡片：一步直点，无冗长副标题与冗余确认按钮 */}
      {closeModalOpen && (
        <div
          {...backdropCloseProps(() => setCloseModalOpen(false))}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-[300px] flex-col gap-5 rounded-3xl border border-outline-variant/50 bg-surface-container-high p-6 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-on-surface">
                关闭 Mienna
              </h3>
              <button
                type="button"
                onClick={() => setCloseModalOpen(false)}
                aria-label="取消"
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-col gap-2.5">
              <button
                type="button"
                onClick={() => executeCloseAction("tray")}
                className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-2xl bg-secondary-container text-xs font-medium text-on-secondary-container transition-opacity hover:opacity-90"
              >
                <Minimize2 className="h-4 w-4" />
                最小化到托盘
              </button>

              <button
                type="button"
                onClick={() => executeCloseAction("exit")}
                className="flex h-11 cursor-pointer items-center justify-center gap-2 rounded-2xl bg-surface-container text-xs font-medium text-on-surface transition-colors hover:bg-error-container hover:text-on-error-container"
              >
                <Power className="h-4 w-4" />
                直接退出
              </button>
            </div>

            <label className="flex cursor-pointer items-center justify-center gap-2 pt-0.5 text-[11px] text-on-surface-variant select-none">
              <input
                type="checkbox"
                checked={rememberCloseChoice}
                onChange={(e) => setRememberCloseChoice(e.target.checked)}
                className="h-3.5 w-3.5 accent-primary"
              />
              <span>记住选择</span>
            </label>
          </div>
        </div>
      )}

      {/* 仅在非阅读态与非设置页显示克制浮层更新提示；阅读器内永不打扰 */}
      {!readerSession && activeTab !== "settings" && !updateModalOpen && (
        <UpdateBanner
          updater={updater}
          onNotify={showNotice}
          onOpenDetails={() => setUpdateModalOpen(true)}
        />
      )}

      {updateModalOpen && (
        <UpdateModal
          updater={updater}
          onNotify={showNotice}
          onClose={() => setUpdateModalOpen(false)}
        />
      )}

      {/* App 级 5 秒可撤销删页悬浮条（退出阅读器后仍无缝保留直至撤销或落盘） */}
      <PageDeletionUndoBar
        batch={pageDeletion.batch}
        onUndo={pageDeletion.undo}
        onHoverChange={pageDeletion.setPaused}
      />

      {/* App 级 5 秒全局操作撤销胶囊（已读/未读/珍藏/清单/历史移除，支持悬停暂停与 Ctrl+Z） */}
      <UndoPillBar
        pill={undoPill.pill}
        onUndo={() => void undoPill.undo()}
        onDismiss={undoPill.dismiss}
        onHoverChange={undoPill.setPaused}
        lifted={pageDeletion.batch !== null}
      />

      {notice && (
        <div className="pointer-events-none fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full bg-surface-container-highest px-4 py-1.5 text-xs font-medium text-on-surface shadow-lg">
          {notice}
        </div>
      )}
    </div>
  );
}

export default App;
