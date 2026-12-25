import { useCallback, useEffect, useRef, useState } from "react";
import { backdropCloseProps } from "../utils/backdropClose";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  QrCode,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  Unlink,
  Wifi,
  X,
} from "lucide-react";
import {
  COMPANION_LINKS,
  allowLanFirewall,
  buildCloudSyncShareUri,
  cancelRelaySync,
  clearPhonePeerConfig,
  deleteCloudRoomDevice,
  fetchCloudRoomDevices,
  fetchLanFirewallStatus,
  fetchLanStatus,
  fetchRelayConfig,
  fetchRelayStatus,
  fetchSyncClients,
  getLastKnownPhoneOnline,
  getLibrarySourceMode,
  hasKnownCompanionApp,
  isRelaySyncRunning,
  loadPhonePeerConfig,
  localQrSvgUrl,
  markCompanionAppKnown,
  openExternalUrl,
  parsePhonePairUri,
  pickFolderDialog,
  probePhonePeer,
  runRelaySync,
  savePhonePeerConfig,
  setLibrarySourceMode,
  subscribeLibrarySource,
  subscribeRelaySyncState,
  updateLanSettings,
  updateRelayConfig,
  verifyPhonePeer,
  type CloudRoomDeviceInfo,
  type LanFirewallStatus,
  type LanStatusResponse,
  type LibrarySourceMode,
  type PhonePeerFailureKind,
  type RelayConfig,
  type RelayMode,
  type RelaySyncReport,
  type SyncClientItem,
  type SyncStatusSnapshot,
} from "../api/client";

type SyncTab = "cloud" | "lan";

interface LanSyncCache {
  status: LanStatusResponse | null;
  clients: SyncClientItem[];
  relay: RelayConfig | null;
  relayStatus: SyncStatusSnapshot | null;
  activeTab: SyncTab | null;
}

const lanSyncCache: LanSyncCache = {
  status: null,
  clients: [],
  relay: null,
  relayStatus: null,
  activeTab: null,
};

function resolveDefaultSyncTab(
  lanEnabled: boolean,
  relayMode: RelayMode | undefined,
): SyncTab {
  const lanHasActivity = lanEnabled || Boolean(loadPhonePeerConfig().baseUrl);
  if (relayMode === "cloud" && !lanHasActivity) {
    return "cloud";
  }
  return "lan";
}

/** 供 App 顶层轮询预热缓存，避免冷启动首次点进「多端同步」时先闪局域网再跳云同步 */
export function primeLanSyncSnapshot(snapshot: {
  lan?: LanStatusResponse | null;
  relayStatus?: SyncStatusSnapshot | null;
}) {
  if (snapshot.lan) {
    lanSyncCache.status = snapshot.lan;
  }
  if (snapshot.relayStatus) {
    lanSyncCache.relayStatus = snapshot.relayStatus;
  }
  if (lanSyncCache.status && (lanSyncCache.relay || lanSyncCache.relayStatus)) {
    const mode = lanSyncCache.relay?.mode ?? lanSyncCache.relayStatus?.mode;
    lanSyncCache.activeTab = resolveDefaultSyncTab(
      lanSyncCache.status.enabled,
      mode,
    );
  }
}

interface LanSyncPanelProps {
  onBack?: () => void;
  onSynced?: () => void;
  onOpenLibrary?: () => void;
}

function formatRelativeTime(ts: number): string {
  if (!ts || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function LiveStatusDot({
  active,
  syncing,
  pending = false,
  hasError = false,
}: {
  active: boolean;
  syncing: boolean;
  pending?: boolean;
  hasError?: boolean;
}) {
  if (syncing) {
    return <RefreshCw className="h-4 w-4 shrink-0 animate-spin text-primary" />;
  }
  if (hasError) {
    return (
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <span className="h-2 w-2 rounded-full bg-error" />
      </span>
    );
  }
  if (pending) {
    return (
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <span className="h-2 w-2 rounded-full bg-secondary" />
      </span>
    );
  }
  if (!active) {
    return (
      <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <span className="h-2 w-2 rounded-full bg-outline-variant" />
      </span>
    );
  }
  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
      <span className="h-2 w-2 rounded-full bg-tertiary" />
    </span>
  );
}

function formatSizeCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function LanSyncPanel({
  onBack,
  onSynced,
  onOpenLibrary,
}: LanSyncPanelProps) {
  const initialTab = lanSyncCache.activeTab;
  const [activeTab, setActiveTab] = useState<SyncTab>(initialTab ?? "lan");
  const [tabReady, setTabReady] = useState<boolean>(initialTab !== null);
  const tabInitializedRef = useRef<boolean>(initialTab !== null);

  const [status, setStatus] = useState<LanStatusResponse | null>(
    lanSyncCache.status,
  );
  const [clients, setClients] = useState<SyncClientItem[]>(lanSyncCache.clients);
  const [portDraft, setPortDraft] = useState(
    lanSyncCache.status ? String(lanSyncCache.status.port) : "14280",
  );
  const [nameDraft, setNameDraft] = useState(
    lanSyncCache.status?.device_name ?? "",
  );
  const [showToken, setShowToken] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [firewallStatus, setFirewallStatus] = useState<LanFirewallStatus | null>(
    null,
  );
  const [firewallFixing, setFirewallFixing] = useState(false);

  // 顶栏极简弹窗
  const [downloadModalOpen, setDownloadModalOpen] = useState(false);
  const [advancedModalOpen, setAdvancedModalOpen] = useState(false);
  const [showCloudShareQr, setShowCloudShareQr] = useState(false);
  const [showCloudPass, setShowCloudPass] = useState(false);

  // 连接手机书库状态
  const [phonePairDraft, setPhonePairDraft] = useState("");
  const [phoneUrl, setPhoneUrl] = useState(() => loadPhonePeerConfig().baseUrl);
  const [phoneToken, setPhoneToken] = useState(
    () => loadPhonePeerConfig().token,
  );
  const [phoneName, setPhoneName] = useState(
    () => loadPhonePeerConfig().deviceName,
  );
  const [phoneUrlDraft, setPhoneUrlDraft] = useState(
    () => loadPhonePeerConfig().baseUrl,
  );
  const [phoneTokenDraft, setPhoneTokenDraft] = useState(
    () => loadPhonePeerConfig().token,
  );
  const [sourceMode, setSourceMode] = useState<LibrarySourceMode>(() =>
    getLibrarySourceMode(),
  );
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneReachability, setPhoneReachability] = useState<
    "idle" | "checking" | "online" | "offline"
  >(() => {
    const cfg = loadPhonePeerConfig();
    if (!cfg.baseUrl || !cfg.token) return "idle";
    return getLastKnownPhoneOnline() ? "online" : "checking";
  });
  const [phoneWorkCount, setPhoneWorkCount] = useState<number | null>(null);
  const [phoneFailureKind, setPhoneFailureKind] =
    useState<PhonePeerFailureKind | null>(null);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [companionKnown, setCompanionKnown] = useState<boolean>(() =>
    hasKnownCompanionApp(),
  );

  // 云同步与高级备用中转状态
  const [relay, setRelay] = useState<RelayConfig | null>(lanSyncCache.relay);
  const [relayStatus, setRelayStatus] = useState<SyncStatusSnapshot | null>(
    lanSyncCache.relayStatus,
  );
  const [cloudUrl, setCloudUrl] = useState(lanSyncCache.relay?.cloud_url ?? "");
  const [cloudPassphrase, setCloudPassphrase] = useState(
    lanSyncCache.relay?.cloud_passphrase ?? "",
  );
  const [advancedRelayMode, setAdvancedRelayMode] = useState<
    "folder" | "webdav"
  >(lanSyncCache.relay?.mode === "webdav" ? "webdav" : "folder");
  const [relayFolder, setRelayFolder] = useState(
    lanSyncCache.relay?.folder_path ?? "",
  );
  const [relayDavUrl, setRelayDavUrl] = useState(
    lanSyncCache.relay?.webdav_url ?? "",
  );
  const [relayDavUser, setRelayDavUser] = useState(
    lanSyncCache.relay?.webdav_username ?? "",
  );
  const [relayDavPass, setRelayDavPass] = useState(
    lanSyncCache.relay?.webdav_password ?? "",
  );
  const [relayBusy, setRelayBusy] = useState(false);
  const [bgRelaySyncing, setBgRelaySyncing] = useState(() =>
    isRelaySyncRunning(),
  );
  const [relayError, setRelayError] = useState<string | null>(null);
  const [relayReport, setRelayReport] = useState<RelaySyncReport | null>(null);
  const [roomDevices, setRoomDevices] = useState<CloudRoomDeviceInfo[]>([]);
  const [roomDevicesLoading, setRoomDevicesLoading] = useState(false);
  const [roomDevicesError, setRoomDevicesError] = useState<string | null>(null);
  const [deletingDevice, setDeletingDevice] = useState<string | null>(null);

  useEffect(() => {
    return subscribeLibrarySource(() => {
      setSourceMode(getLibrarySourceMode());
      const cfg = loadPhonePeerConfig();
      setPhoneUrl(cfg.baseUrl);
      setPhoneToken(cfg.token);
      setPhoneName(cfg.deviceName);
      setPhoneUrlDraft(cfg.baseUrl);
      setPhoneTokenDraft(cfg.token);
      if (!cfg.baseUrl || !cfg.token) {
        setPhoneReachability("idle");
        setPhoneWorkCount(null);
      }
    });
  }, []);

  const probeLinkedPhone = useCallback(
    async (url = phoneUrl, tok = phoneToken) => {
      const cleanUrl = url.trim();
      const cleanTok = tok.trim();
      if (!cleanUrl || !cleanTok) {
        setPhoneReachability("idle");
        setPhoneWorkCount(null);
        setPhoneFailureKind(null);
        return { ok: false as const, error: undefined };
      }
      setPhoneReachability("checking");
      const res = await probePhonePeer(cleanUrl, cleanTok, 2500);
      if (res.online) {
        if (res.deviceName && res.deviceName !== phoneName) {
          setPhoneName(res.deviceName);
          savePhonePeerConfig({
            baseUrl: cleanUrl,
            token: cleanTok,
            deviceName: res.deviceName,
          });
        }
        setPhoneWorkCount(res.workCount ?? null);
        setPhoneFailureKind(null);
        setPhoneReachability("online");
        setPhoneError(null);
        setCompanionKnown(true);
        return { ok: true as const };
      }
      setPhoneWorkCount(null);
      setPhoneFailureKind(res.failureKind ?? "network");
      setPhoneReachability("offline");
      return { ok: false as const, error: res.error };
    },
    [phoneUrl, phoneToken, phoneName],
  );

  useEffect(() => {
    if (phoneUrl.trim() && phoneToken.trim()) {
      void probeLinkedPhone(phoneUrl, phoneToken);
    }
    // 仅在首次挂载或已配对目标切换时自动做一次轻量探活
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phoneUrl, phoneToken]);

  const load = useCallback(async () => {
    try {
      const [lan, syncList, relayCfg, st] = await Promise.all([
        fetchLanStatus(),
        fetchSyncClients(),
        fetchRelayConfig(),
        fetchRelayStatus().catch(() => null),
      ]);
      const nextDefaultTab = resolveDefaultSyncTab(lan.enabled, relayCfg.mode);
      lanSyncCache.status = lan;
      lanSyncCache.clients = syncList;
      lanSyncCache.relay = relayCfg;
      lanSyncCache.relayStatus = st;
      lanSyncCache.activeTab = nextDefaultTab;

      setStatus(lan);
      setPortDraft(String(lan.port));
      setNameDraft(lan.device_name);
      setClients(syncList);
      setRelay(relayCfg);
      setRelayStatus(st);
      setCloudUrl(relayCfg.cloud_url);
      setCloudPassphrase(relayCfg.cloud_passphrase);
      setRelayFolder(relayCfg.folder_path);
      setRelayDavUrl(relayCfg.webdav_url);
      setRelayDavUser(relayCfg.webdav_username);
      setRelayDavPass(relayCfg.webdav_password);
      if (
        syncList.length > 0 ||
        relayCfg.mode === "cloud" ||
        relayCfg.last_sync_at > 0
      ) {
        markCompanionAppKnown();
        setCompanionKnown(true);
      }
      if (relayCfg.mode === "webdav") {
        setAdvancedRelayMode("webdav");
      } else if (relayCfg.mode === "folder") {
        setAdvancedRelayMode("folder");
      }
      if (!tabInitializedRef.current) {
        tabInitializedRef.current = true;
        setActiveTab(nextDefaultTab);
        setTabReady(true);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      if (!tabInitializedRef.current) {
        tabInitializedRef.current = true;
        setTabReady(true);
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const checkFirewall = useCallback(async () => {
    try {
      const fw = await fetchLanFirewallStatus();
      setFirewallStatus(fw);
    } catch {
      // 无法检测时保持静默，不误报
      setFirewallStatus(null);
    }
  }, []);

  useEffect(() => {
    if (activeTab === "lan" && status?.running) {
      void checkFirewall();
    } else if (!status?.running) {
      setFirewallStatus(null);
    }
  }, [activeTab, status?.running, status?.port, checkFirewall]);

  const handleAllowFirewall = async () => {
    if (firewallFixing) return;
    setFirewallFixing(true);
    setErrorMsg(null);
    try {
      const res = await allowLanFirewall();
      setFirewallStatus(res.status);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setFirewallFixing(false);
    }
  };

  useEffect(() => {
    return subscribeRelaySyncState(() => {
      const running = isRelaySyncRunning();
      setBgRelaySyncing(running);
      void Promise.all([
        fetchRelayConfig().catch(() => null),
        fetchRelayStatus().catch(() => null),
      ]).then(([cfg, st]) => {
        if (cfg) {
          lanSyncCache.relay = cfg;
          setRelay(cfg);
          if (lanSyncCache.status) {
            lanSyncCache.activeTab = resolveDefaultSyncTab(
              lanSyncCache.status.enabled,
              cfg.mode,
            );
          }
        }
        if (st) {
          lanSyncCache.relayStatus = st;
          setRelayStatus(st);
        }
      });
    });
  }, []);

  const loadRoomDevices = useCallback(async () => {
    setRoomDevicesLoading(true);
    setRoomDevicesError(null);
    try {
      const list = await fetchCloudRoomDevices();
      setRoomDevices(list);
    } catch (err) {
      setRoomDevicesError(err instanceof Error ? err.message : String(err));
    } finally {
      setRoomDevicesLoading(false);
    }
  }, []);

  useEffect(() => {
    if (advancedModalOpen && relay?.mode === "cloud" && relay.cloud_url.trim()) {
      void loadRoomDevices();
    }
  }, [advancedModalOpen, relay?.mode, relay?.cloud_url, loadRoomDevices]);

  const handleDeleteRoomDevice = async (filename: string) => {
    setDeletingDevice(filename);
    setRoomDevicesError(null);
    try {
      await deleteCloudRoomDevice(filename);
      setRoomDevices((prev) => prev.filter((d) => d.filename !== filename));
    } catch (err) {
      setRoomDevicesError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingDevice(null);
    }
  };

  const isPhoneLinked = Boolean(phoneUrl.trim() && phoneToken.trim());
  const isPhoneOnline = isPhoneLinked && phoneReachability === "online";
  const isPhoneChecking = phoneBusy || phoneReachability === "checking";
  const relayMode = relay?.mode ?? relayStatus?.mode;
  const cloudEnabled = relayMode === "cloud";
  const cloudConfigured =
    cloudUrl.trim().length > 0 && cloudPassphrase.trim().length >= 4;
  const cloudDraftChanged =
    cloudUrl.trim() !== (relay?.cloud_url ?? "").trim() ||
    cloudPassphrase !== (relay?.cloud_passphrase ?? "");
  const cloudShareUri = cloudConfigured
    ? buildCloudSyncShareUri(cloudUrl, cloudPassphrase)
    : "";
  const isCloudSyncing =
    relayBusy || bgRelaySyncing || Boolean(relayStatus?.syncing);
  const cloudDirty = Boolean(
    cloudEnabled && (relayStatus?.dirty || relay?.local_dirty),
  );
  const cloudLastError =
    relayError ??
    (cloudEnabled
      ? (relayStatus?.last_error_message ?? relay?.last_error_message ?? null)
      : null);
  const lanActive = Boolean(status?.running || isPhoneOnline);
  const showMobileCompanionHint =
    !isPhoneLinked &&
    !companionKnown &&
    !cloudEnabled &&
    clients.length === 0 &&
    (relay?.last_sync_at ?? 0) <= 0;

  const applyUpdate = async (payload: {
    enabled?: boolean;
    port?: number;
    device_name?: string;
    rotate_token?: boolean;
  }) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const next = await updateLanSettings(payload);
      const nextClients = await fetchSyncClients();
      lanSyncCache.status = next;
      lanSyncCache.clients = nextClients;
      lanSyncCache.activeTab = resolveDefaultSyncTab(
        next.enabled,
        lanSyncCache.relay?.mode ?? lanSyncCache.relayStatus?.mode,
      );
      setStatus(next);
      setPortDraft(String(next.port));
      setNameDraft(next.device_name);
      setClients(nextClients);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(key);
      window.setTimeout(() => setCopiedField(null), 1500);
    } catch {
      // 忽略剪贴板权限错误
    }
  };

  const handleSavePortAndName = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedPort = Number(portDraft);
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      setErrorMsg("端口号需为 1024 - 65535 之间的整数");
      return;
    }
    void applyUpdate({
      port: parsedPort,
      device_name: nameDraft.trim() || undefined,
    });
  };

  const handleVerifyPhone = async (url = phoneUrlDraft, tok = phoneTokenDraft) => {
    setPhoneBusy(true);
    setPhoneError(null);
    setPhoneReachability("checking");
    try {
      const res = await verifyPhonePeer(url, tok);
      setPhoneUrl(url.trim().replace(/\/+$/, ""));
      setPhoneToken(tok.trim());
      setPhoneName(res.deviceName);
      setPhoneUrlDraft(url.trim().replace(/\/+$/, ""));
      setPhoneTokenDraft(tok.trim());
      setPhoneWorkCount(res.workCount);
      setPhoneFailureKind(null);
      setPhoneReachability("online");
      setCompanionKnown(true);
      savePhonePeerConfig({
        baseUrl: url,
        token: tok,
        deviceName: res.deviceName,
      });
      return true;
    } catch (err) {
      setPhoneError(err instanceof Error ? err.message : String(err));
      setPhoneReachability(isPhoneLinked ? "offline" : "idle");
      return false;
    } finally {
      setPhoneBusy(false);
    }
  };

  const handleApplyPhonePairUri = async () => {
    const parsed = parsePhonePairUri(phonePairDraft);
    if (!parsed) {
      setPhoneError("配对码格式无效");
      return;
    }
    const ok = await handleVerifyPhone(parsed.baseUrl, parsed.token);
    if (ok) {
      setPhonePairDraft("");
    }
  };

  const handleDisconnectPhone = () => {
    clearPhonePeerConfig();
    setPhoneUrl("");
    setPhoneToken("");
    setPhoneName("");
    setPhoneUrlDraft("");
    setPhoneTokenDraft("");
    setPhoneWorkCount(null);
    setPhoneFailureKind(null);
    setPhoneReachability("idle");
    setPhoneError(null);
    lanSyncCache.activeTab = resolveDefaultSyncTab(
      Boolean(lanSyncCache.status?.enabled),
      lanSyncCache.relay?.mode ?? lanSyncCache.relayStatus?.mode,
    );
  };

  const handleTogglePhoneLibrary = async () => {
    if (sourceMode === "remote") {
      setLibrarySourceMode("local");
      return;
    }
    if (!isPhoneOnline) {
      const probe = await probeLinkedPhone(phoneUrl, phoneToken);
      if (!probe || !probe.ok) {
        setPhoneError(
          probe?.error || "手机未在线，请在手机端开启「共享本机书库」后重试",
        );
        return;
      }
    }
    setLibrarySourceMode("remote");
    onOpenLibrary?.();
  };

  const handleCloudSyncNow = async () => {
    setRelayBusy(true);
    setRelayError(null);
    setRelayReport(null);
    try {
      await updateRelayConfig({
        mode: "cloud",
        cloud_url: cloudUrl,
        cloud_passphrase: cloudPassphrase,
      });
      const rep = await runRelaySync();
      setRelayReport(rep);
      const nextRelay = await fetchRelayConfig();
      lanSyncCache.relay = nextRelay;
      if (lanSyncCache.status) {
        lanSyncCache.activeTab = resolveDefaultSyncTab(
          lanSyncCache.status.enabled,
          nextRelay.mode,
        );
      }
      setRelay(nextRelay);
      onSynced?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("已取消当前同步")) {
        setRelayError(msg);
      }
    } finally {
      setRelayBusy(false);
    }
  };

  const handleCancelCloudSync = async () => {
    try {
      await cancelRelaySync();
      const nextStatus = await fetchRelayStatus();
      lanSyncCache.relayStatus = nextStatus;
      setRelayStatus(nextStatus);
    } catch {
      // 忽略取消时的竞态错误
    } finally {
      setRelayBusy(false);
    }
  };

  const handleDisableRelay = async () => {
    setRelayBusy(true);
    setRelayError(null);
    try {
      const nextRelay = await updateRelayConfig({ mode: "off" });
      lanSyncCache.relay = nextRelay;
      if (lanSyncCache.status) {
        lanSyncCache.activeTab = resolveDefaultSyncTab(
          lanSyncCache.status.enabled,
          nextRelay.mode,
        );
      }
      setRelay(nextRelay);
    } catch (err) {
      setRelayError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleRunAdvancedRelay = async (mode: RelayMode) => {
    setRelayBusy(true);
    setRelayError(null);
    setRelayReport(null);
    try {
      await updateRelayConfig({
        mode,
        folder_path: relayFolder,
        webdav_url: relayDavUrl,
        webdav_username: relayDavUser,
        webdav_password: relayDavPass,
      });
      const rep = await runRelaySync();
      setRelayReport(rep);
      const nextRelay = await fetchRelayConfig();
      lanSyncCache.relay = nextRelay;
      if (lanSyncCache.status) {
        lanSyncCache.activeTab = resolveDefaultSyncTab(
          lanSyncCache.status.enabled,
          nextRelay.mode,
        );
      }
      setRelay(nextRelay);
      onSynced?.();
    } catch (err) {
      setRelayError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelayBusy(false);
    }
  };

  const handlePickRelayFolder = async () => {
    const picked = await pickFolderDialog("选择离线同步共享目录");
    if (picked) setRelayFolder(picked);
  };

  return (
    <div className="flex flex-col gap-5">
      {/* 顶栏：返回 + 多端同步 + 极简动作图标 */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
              title="返回"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          <h2 className="text-base font-semibold text-on-surface">多端同步</h2>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setDownloadModalOpen(true)}
            title="获取 Mihon"
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
          >
            <Download className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setAdvancedModalOpen(true)}
            title="高级"
            className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
          >
            <SlidersHorizontal className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* 顶部双栏分段切换：局域网 | 云同步 */}
      {tabReady && (
      <div className="grid grid-cols-2 gap-1 rounded-2xl bg-surface-container-high p-1">
        <button
          type="button"
          onClick={() => setActiveTab("lan")}
          className={`flex cursor-pointer items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-medium transition-colors ${
            activeTab === "lan"
              ? "bg-secondary-container text-on-secondary-container"
              : "text-on-surface-variant hover:text-on-surface"
          }`}
        >
          <Wifi className="h-4 w-4" />
          <span>局域网</span>
          {lanActive && (
            <span className="h-1.5 w-1.5 rounded-full bg-tertiary" />
          )}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab("cloud")}
          className={`flex cursor-pointer items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-medium transition-colors ${
            activeTab === "cloud"
              ? "bg-secondary-container text-on-secondary-container"
              : "text-on-surface-variant hover:text-on-surface"
          }`}
        >
          <Cloud className="h-4 w-4" />
          <span>云同步</span>
          {cloudEnabled && (
            <span className="h-1.5 w-1.5 rounded-full bg-tertiary" />
          )}
        </button>
      </div>
      )}

      {/* Tab 1 · 云同步 */}
      {tabReady && activeTab === "cloud" && (
        <div className="flex flex-col gap-4">
          {/* 动态运行状态卡 */}
          <section className="rounded-2xl bg-surface-container-low px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <LiveStatusDot
                  active={cloudEnabled}
                  syncing={isCloudSyncing}
                  pending={cloudDirty}
                  hasError={Boolean(cloudLastError)}
                />
                <div>
                  <div className="text-sm font-medium text-on-surface">
                    {isCloudSyncing
                      ? "同步中…"
                      : cloudLastError
                        ? "同步异常"
                        : cloudDirty
                          ? "待同步"
                          : cloudEnabled
                            ? "已同步"
                            : "未启用"}
                  </div>
                  {!isCloudSyncing && (
                    <div className="mt-0.5 text-xs text-on-surface-variant">
                      {cloudDirty
                        ? "本地改动等待自动推送"
                        : relay && relay.last_sync_at > 0
                          ? formatRelativeTime(relay.last_sync_at)
                          : cloudEnabled
                            ? "等待首次同步"
                            : ""}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                {cloudEnabled && !isCloudSyncing && (
                  <button
                    type="button"
                    onClick={() => void handleDisableRelay()}
                    className="cursor-pointer rounded-full px-3 py-1.5 text-xs text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
                  >
                    停用
                  </button>
                )}
                {isCloudSyncing && !cloudDraftChanged ? (
                  <button
                    type="button"
                    onClick={() => void handleCancelCloudSync()}
                    className="cursor-pointer rounded-full bg-surface-container-high px-4 py-1.5 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
                  >
                    取消
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!cloudConfigured}
                    onClick={() => void handleCloudSyncNow()}
                    className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    立即同步
                  </button>
                )}
              </div>
            </div>

            {cloudLastError && (
              <div className="mt-3 rounded-xl bg-error-container/60 px-3.5 py-2 text-xs text-on-error-container">
                {cloudLastError}
              </div>
            )}

            {relayReport && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-outline-variant/40 pt-3 text-xs text-on-surface-variant">
                <span>
                  {relayReport.peers_merged === 0 && relayReport.skipped_upload
                    ? "已是最新（无需传输）"
                    : `合并设备 ${relayReport.peers_merged} · 更新 ${
                        relayReport.applied_chapters +
                        relayReport.applied_works +
                        relayReport.applied_marks +
                        relayReport.applied_collections +
                        (relayReport.applied_personal_lists ?? 0) +
                        (relayReport.applied_ledger_records ?? 0)
                      }`}
                </span>
                {relayReport.unmatched_details.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(
                        "relay-unmatched",
                        relayReport.unmatched_details
                          .map(
                            (u) =>
                              `[${u.kind}] ${u.rel_path ?? u.sync_uid ?? "-"} (${u.reason})`,
                          )
                          .join("\n"),
                      )
                    }
                    className="flex cursor-pointer items-center gap-1 text-error hover:underline"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" />
                    {copiedField === "relay-unmatched"
                      ? "已复制未匹配清单"
                      : `${relayReport.unmatched_details.length} 条未匹配`}
                  </button>
                )}
              </div>
            )}
          </section>

          {/* 服务器与口令配置卡 */}
          <section className="flex flex-col gap-3.5 rounded-2xl bg-surface-container-low p-5">
            <label className="flex flex-col gap-1.5">
              <span className="text-xs text-on-surface-variant">服务器地址</span>
              <input
                type="text"
                value={cloudUrl}
                onChange={(e) => setCloudUrl(e.target.value)}
                placeholder="https://IP:端口#pin=… 或 https://域名"
                className="h-10 rounded-xl bg-surface-container-high px-3.5 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-xs text-on-surface-variant">同步口令</span>
              <div className="flex items-center rounded-xl bg-surface-container-high pr-2">
                <input
                  type={showCloudPass ? "text" : "password"}
                  value={cloudPassphrase}
                  onChange={(e) => setCloudPassphrase(e.target.value)}
                  placeholder="至少 4 位字符"
                  className="h-10 flex-1 bg-transparent px-3.5 text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowCloudPass((v) => !v)}
                  className="cursor-pointer p-1.5 text-on-surface-variant hover:text-on-surface"
                >
                  {showCloudPass ? (
                    <EyeOff className="h-4 w-4" />
                  ) : (
                    <Eye className="h-4 w-4" />
                  )}
                </button>
              </div>
            </label>

            {cloudConfigured && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowCloudShareQr((v) => !v)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                >
                  <QrCode className="h-3.5 w-3.5" />
                  {showCloudShareQr ? "收起二维码" : "手机扫码导入"}
                </button>
                <button
                  type="button"
                  onClick={() => void copyText("cloud-uri", cloudShareUri)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                >
                  {copiedField === "cloud-uri" ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-tertiary" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      复制云同步码
                    </>
                  )}
                </button>
              </div>
            )}

            {showCloudShareQr && cloudShareUri && (
              <div className="flex items-center justify-center rounded-xl bg-surface-container p-4">
                <img
                  src={localQrSvgUrl(cloudShareUri)}
                  alt="云同步二维码"
                  className="h-36 w-36 rounded-xl border border-outline-variant/60"
                />
              </div>
            )}
          </section>

          <p className="pt-0.5 text-center text-[11px] text-on-surface-variant/70">
            仅同步阅读数据，不含漫画文件
          </p>
        </div>
      )}

      {/* Tab 2 · 局域网 */}
      {tabReady && activeTab === "lan" && (
        <div className="flex flex-col gap-4">
          {/* 卡片 1：共享本机书库 */}
          <section className="flex flex-col gap-4 rounded-2xl bg-surface-container-low p-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <LiveStatusDot active={Boolean(status?.running)} syncing={false} />
                <div>
                  <div className="text-sm font-medium text-on-surface">
                    共享本机书库
                  </div>
                  {status?.running && status.candidate_urls[0] && (
                    <div className="mt-0.5 text-xs text-on-surface-variant">
                      等待连接 ·{" "}
                      <span className="font-mono">
                        {status.candidate_urls[0]}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <button
                type="button"
                disabled={busy || !status}
                onClick={() => void applyUpdate({ enabled: !status?.enabled })}
                className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                  status?.enabled
                    ? "bg-primary text-on-primary"
                    : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                }`}
              >
                {status?.enabled ? "已开启" : "开启"}
              </button>
            </div>

            {(errorMsg || status?.last_error) && (
              <div className="rounded-xl bg-error-container/60 px-3.5 py-2 text-xs text-on-error-container">
                {errorMsg ?? status?.last_error}
              </div>
            )}

            {status?.running && firewallStatus?.needs_action && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl bg-tertiary-container/70 px-3.5 py-2.5 text-xs text-on-tertiary-container">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span className="leading-relaxed">
                    {firewallStatus.summary ??
                      "Windows 防火墙可能拦截了局域网连接"}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={firewallFixing}
                  onClick={() => void handleAllowFirewall()}
                  className="shrink-0 cursor-pointer rounded-full bg-primary px-3.5 py-1 text-xs font-medium text-on-primary transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {firewallFixing ? "正在放行…" : "一键放行"}
                </button>
              </div>
            )}

            {status?.enabled && status.qr_svg && (
              <div className="flex flex-col items-center gap-4 rounded-xl bg-surface-container p-4 sm:flex-row">
                <img
                  src={`data:image/svg+xml;utf8,${encodeURIComponent(status.qr_svg)}`}
                  alt="局域网配对二维码"
                  className="h-32 w-32 shrink-0 rounded-xl border border-outline-variant/60"
                />
                <div className="flex flex-col items-start gap-2.5">
                  <button
                    type="button"
                    onClick={() => void copyText("pair", status.pair_uri)}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-4 py-2 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                  >
                    {copiedField === "pair" ? (
                      <>
                        <Check className="h-3.5 w-3.5 text-tertiary" />
                        已复制配对码
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        复制配对码
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </section>

          {/* 卡片 2：连接手机书库 */}
          <section className="flex flex-col gap-3.5 rounded-2xl bg-surface-container-low p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-3">
                <LiveStatusDot
                  active={isPhoneOnline}
                  syncing={isPhoneChecking}
                />
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-on-surface">
                    {isPhoneLinked ? phoneName || "Mihon" : "连接手机书库"}
                  </div>
                  {isPhoneLinked && (
                    <div className="mt-0.5 text-xs text-on-surface-variant">
                      {isPhoneChecking
                        ? "正在检测连接…"
                        : isPhoneOnline
                          ? phoneWorkCount !== null
                            ? `在线 · ${phoneWorkCount} 部作品`
                            : "在线"
                          : phoneFailureKind === "unauthorized"
                            ? "配对密钥已失效 · 请重新连接"
                            : phoneFailureKind === "forbidden"
                              ? "连接被拒绝 · 请确认未走代理"
                              : phoneFailureKind === "timeout"
                                ? "连接超时 · 请确认同一 Wi-Fi 且手机已开启共享"
                                : "未在线 · 请在手机端开启共享"}
                    </div>
                  )}
                </div>
              </div>

              {isPhoneLinked && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isPhoneChecking}
                    onClick={() => void probeLinkedPhone(phoneUrl, phoneToken)}
                    title="重新检测手机连接"
                    aria-label="重新检测手机连接"
                    className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${isPhoneChecking ? "animate-spin" : ""}`}
                    />
                  </button>
                  <button
                    type="button"
                    disabled={phoneBusy}
                    onClick={handleDisconnectPhone}
                    title="断开连接"
                    aria-label="断开连接"
                    className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-error-container/60 hover:text-on-error-container disabled:opacity-50"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={phoneBusy}
                    onClick={() => void handleTogglePhoneLibrary()}
                    className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
                      sourceMode === "remote"
                        ? "bg-primary text-on-primary"
                        : isPhoneOnline
                          ? "bg-secondary-container text-on-secondary-container hover:opacity-90"
                          : "bg-surface-container-high text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface"
                    }`}
                  >
                    {sourceMode === "remote" ? "切回本机书库" : "打开手机书库"}
                  </button>
                </div>
              )}
            </div>

            {phoneError && (
              <div className="rounded-xl bg-error-container/60 px-3.5 py-2 text-xs text-on-error-container">
                {phoneError}
              </div>
            )}

            {!isPhoneLinked && (
              <>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={phonePairDraft}
                    onChange={(e) => setPhonePairDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && phonePairDraft.trim() && !phoneBusy) {
                        void handleApplyPhonePairUri();
                      }
                    }}
                    placeholder="粘贴手机配对码（mienna-phone://pair?…）"
                    className="h-10 flex-1 rounded-xl bg-surface-container-high px-3.5 font-mono text-xs text-on-surface placeholder:text-on-surface-variant/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={phoneBusy || !phonePairDraft.trim()}
                    onClick={() => void handleApplyPhonePairUri()}
                    className="cursor-pointer rounded-xl bg-primary px-4 text-xs font-medium text-on-primary disabled:opacity-50"
                  >
                    连接
                  </button>
                </div>

                {showMobileCompanionHint && (
                  <div className="flex justify-center pt-0.5">
                    <button
                      type="button"
                      onClick={() => setDownloadModalOpen(true)}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/10"
                    >
                      <Smartphone className="h-3.5 w-3.5" />
                      <span>还没有手机端？获取 Mihon</span>
                    </button>
                  </div>
                )}
              </>
            )}
          </section>

          <p className="pt-0.5 text-center text-[11px] text-on-surface-variant/70">
            支持直连阅读、互传文件与同步
          </p>
        </div>
      )}

      {/* 极简弹窗：获取手机端 Mihon */}
      {downloadModalOpen && (
        <div
          {...backdropCloseProps(() => setDownloadModalOpen(false))}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-xs flex-col items-center gap-4 rounded-2xl border border-outline-variant/60 bg-surface-container-high p-5 shadow-2xl"
          >
            <div className="flex w-full items-center justify-between">
              <span className="flex items-center gap-2 text-sm font-medium text-on-surface">
                <Smartphone className="h-4 w-4 text-primary" />
                获取 Mihon
              </span>
              <button
                type="button"
                onClick={() => setDownloadModalOpen(false)}
                className="cursor-pointer rounded-full p-1 text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <img
              src={localQrSvgUrl(COMPANION_LINKS.mihonViennaReleases)}
              alt="Mihon 下载二维码"
              className="h-40 w-40 rounded-xl border border-outline-variant/60"
            />

            <button
              type="button"
              onClick={() =>
                void openExternalUrl(COMPANION_LINKS.mihonViennaReleases)
              }
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-full bg-primary py-2 text-xs font-medium text-on-primary hover:opacity-90"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              打开下载页
            </button>
          </div>
        </div>
      )}

      {/* 极简弹窗：高级设置（端口、密钥、手动连接、共享目录/WebDAV） */}
      {advancedModalOpen && (
        <div
          {...backdropCloseProps(() => setAdvancedModalOpen(false))}
          className="fixed inset-0 z-50 flex items-center justify-center bg-surface-container-lowest/75 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-outline-variant/60 bg-surface-container-high shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-outline-variant/40 px-5 py-3.5">
              <span className="text-sm font-medium text-on-surface">高级</span>
              <button
                type="button"
                onClick={() => setAdvancedModalOpen(false)}
                className="cursor-pointer rounded-full p-1 text-on-surface-variant hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex flex-col gap-5 overflow-y-auto p-5">
              {status && (
                <div className="flex flex-col gap-3">
                  <div className="text-xs font-medium text-primary">局域网</div>
                  <form
                    onSubmit={handleSavePortAndName}
                    className="grid grid-cols-3 gap-2.5"
                  >
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={portDraft}
                      onChange={(e) => setPortDraft(e.target.value)}
                      placeholder="端口"
                      className="h-9 rounded-xl bg-surface-container px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <div className="col-span-2 flex gap-2">
                      <input
                        type="text"
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        placeholder="设备名称"
                        className="h-9 flex-1 rounded-xl bg-surface-container px-3 text-xs text-on-surface focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={busy}
                        className="cursor-pointer rounded-xl bg-surface-container px-3 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                      >
                        保存
                      </button>
                    </div>
                  </form>

                  <div>
                    <div className="mb-1 flex items-center justify-between text-xs text-on-surface-variant">
                      <span className="flex items-center gap-1">
                        <KeyRound className="h-3 w-3" />
                        配对密钥
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setShowToken((v) => !v)}
                          className="cursor-pointer hover:text-on-surface"
                        >
                          {showToken ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => void copyText("token", status.token)}
                          className="cursor-pointer hover:text-on-surface"
                        >
                          {copiedField === "token" ? (
                            <Check className="h-3.5 w-3.5 text-tertiary" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void applyUpdate({ rotate_token: true })
                          }
                          className="cursor-pointer text-primary hover:opacity-80"
                        >
                          轮换
                        </button>
                      </div>
                    </div>
                    <div className="truncate rounded-xl bg-surface-container px-3 py-2 font-mono text-[11px] text-on-surface select-text">
                      {showToken
                        ? status.token
                        : `${status.token.slice(0, 6)}••••••••••••••••••••••••${status.token.slice(-4)}`}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <input
                      type="text"
                      value={phoneUrlDraft}
                      onChange={(e) => setPhoneUrlDraft(e.target.value)}
                      placeholder="手机地址"
                      className="h-9 rounded-xl bg-surface-container px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <input
                      type="password"
                      value={phoneTokenDraft}
                      onChange={(e) => setPhoneTokenDraft(e.target.value)}
                      placeholder="手机密钥"
                      className="h-9 rounded-xl bg-surface-container px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={
                        phoneBusy ||
                        !phoneUrlDraft.trim() ||
                        !phoneTokenDraft.trim()
                      }
                      onClick={() => void handleVerifyPhone()}
                      className="cursor-pointer rounded-xl bg-surface-container px-3 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                    >
                      测试连接
                    </button>
                  </div>

                  {clients.length > 0 && (
                    <div className="flex flex-col divide-y divide-outline-variant/40 rounded-xl bg-surface-container px-3">
                      {clients.map((c) => (
                        <div
                          key={c.client_id}
                          className="flex items-center justify-between py-2 text-xs"
                        >
                          <span className="text-on-surface">
                            {c.device_name}
                          </span>
                          <span className="text-[11px] text-on-surface-variant">
                            {c.last_sync_at
                              ? formatRelativeTime(c.last_sync_at)
                              : "已配对"}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* 云同步房间设备清理（仅已启用云同步时显示） */}
              {cloudEnabled && cloudConfigured && (
                <div className="flex flex-col gap-2.5 border-t border-outline-variant/40 pt-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-primary">
                      房间设备
                    </span>
                    <button
                      type="button"
                      disabled={roomDevicesLoading}
                      onClick={() => void loadRoomDevices()}
                      className="flex cursor-pointer items-center gap-1 text-[11px] text-on-surface-variant hover:text-on-surface disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${roomDevicesLoading ? "animate-spin" : ""}`}
                      />
                      刷新
                    </button>
                  </div>

                  {roomDevicesError && (
                    <div className="rounded-xl bg-error-container/60 px-3 py-2 text-xs text-on-error-container">
                      {roomDevicesError}
                    </div>
                  )}

                  {roomDevices.length > 0 ? (
                    <div className="flex flex-col divide-y divide-outline-variant/40 rounded-xl bg-surface-container px-3">
                      {roomDevices.map((dev) => (
                        <div
                          key={dev.filename}
                          className="flex items-center justify-between gap-2 py-2.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 truncate text-on-surface">
                              <span className="truncate">
                                {dev.device_name ||
                                  dev.filename.replace(/\.json\.gz$/, "")}
                              </span>
                              {dev.is_self && (
                                <span className="shrink-0 rounded-full bg-secondary-container px-1.5 py-0.5 text-[10px] text-on-secondary-container">
                                  本机
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11px] text-on-surface-variant">
                              {formatSizeCompact(dev.size)}
                              {dev.updated_at > 0
                                ? ` · ${formatRelativeTime(dev.updated_at)}`
                                : ""}
                            </div>
                          </div>
                          {!dev.is_self && (
                            <button
                              type="button"
                              disabled={deletingDevice === dev.filename}
                              onClick={() =>
                                void handleDeleteRoomDevice(dev.filename)
                              }
                              title="清理旧设备槽位"
                              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-error-container/60 hover:text-on-error-container disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    !roomDevicesLoading &&
                    !roomDevicesError && (
                      <div className="text-xs text-on-surface-variant/70">
                        暂无已上传设备
                      </div>
                    )
                  )}
                </div>
              )}

              {/* 共享目录 / WebDAV 备用中转 */}
              <div className="flex flex-col gap-3 border-t border-outline-variant/40 pt-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-primary">
                    备用中转
                  </span>
                  <div className="flex items-center gap-1 rounded-full bg-surface-container p-0.5 text-xs">
                    {(
                      [
                        ["folder", "共享目录"],
                        ["webdav", "WebDAV"],
                      ] as const
                    ).map(([m, label]) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setAdvancedRelayMode(m)}
                        className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium ${
                          advancedRelayMode === m
                            ? "bg-secondary-container text-on-secondary-container"
                            : "text-on-surface-variant hover:text-on-surface"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {advancedRelayMode === "folder" ? (
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={relayFolder}
                      onChange={(e) => setRelayFolder(e.target.value)}
                      placeholder="共享目录路径"
                      className="h-9 flex-1 rounded-xl bg-surface-container px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handlePickRelayFolder()}
                      className="flex cursor-pointer items-center gap-1 rounded-xl bg-surface-container px-3 text-xs text-on-surface hover:bg-surface-container-highest"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      选择
                    </button>
                    <button
                      type="button"
                      disabled={relayBusy || !relayFolder.trim()}
                      onClick={() => void handleRunAdvancedRelay("folder")}
                      className="cursor-pointer rounded-xl bg-primary px-3.5 text-xs font-medium text-on-primary disabled:opacity-50"
                    >
                      同步
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <input
                      type="text"
                      value={relayDavUrl}
                      onChange={(e) => setRelayDavUrl(e.target.value)}
                      placeholder="WebDAV 地址"
                      className="h-9 rounded-xl bg-surface-container px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={relayDavUser}
                        onChange={(e) => setRelayDavUser(e.target.value)}
                        placeholder="用户名"
                        className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface focus:outline-none"
                      />
                      <input
                        type="password"
                        value={relayDavPass}
                        onChange={(e) => setRelayDavPass(e.target.value)}
                        placeholder="密码"
                        className="h-9 rounded-xl bg-surface-container px-3 text-xs text-on-surface focus:outline-none"
                      />
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={relayBusy || !relayDavUrl.trim()}
                        onClick={() => void handleRunAdvancedRelay("webdav")}
                        className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
                      >
                        同步
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
