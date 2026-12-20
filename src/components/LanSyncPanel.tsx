import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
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
  SlidersHorizontal,
  Smartphone,
  Upload,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  COMPANION_LINKS,
  buildCloudSyncShareUri,
  exportTachibkDownload,
  fetchLanStatus,
  fetchRelayConfig,
  fetchSyncClients,
  getLibrarySourceMode,
  importTachibkFile,
  loadPhonePeerConfig,
  localQrSvgUrl,
  openExternalUrl,
  parsePhonePairUri,
  pickFolderDialog,
  runRelaySync,
  savePhonePeerConfig,
  setLibrarySourceMode,
  subscribeLibrarySource,
  updateLanSettings,
  updateRelayConfig,
  verifyPhonePeer,
  type LanStatusResponse,
  type LibrarySourceMode,
  type RelayConfig,
  type RelayMode,
  type RelaySyncReport,
  type SyncClientItem,
  type TachibkImportReport,
} from "../api/client";

export function LanSyncPanel() {
  const [status, setStatus] = useState<LanStatusResponse | null>(null);
  const [clients, setClients] = useState<SyncClientItem[]>([]);
  const [portDraft, setPortDraft] = useState("14280");
  const [nameDraft, setNameDraft] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 下载引导与高级设置折叠状态
  const [showDownloadQr, setShowDownloadQr] = useState(false);
  const [showCloudShareQr, setShowCloudShareQr] = useState(false);
  const [showCloudPass, setShowCloudPass] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // 连接手机书库状态
  const [phonePairDraft, setPhonePairDraft] = useState("");
  const [phoneUrl, setPhoneUrl] = useState(() => loadPhonePeerConfig().baseUrl);
  const [phoneToken, setPhoneToken] = useState(
    () => loadPhonePeerConfig().token,
  );
  const [phoneName, setPhoneName] = useState(
    () => loadPhonePeerConfig().deviceName,
  );
  const [sourceMode, setSourceMode] = useState<LibrarySourceMode>(() =>
    getLibrarySourceMode(),
  );
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneStatusMsg, setPhoneStatusMsg] = useState<string | null>(null);
  const [phoneError, setPhoneError] = useState<string | null>(null);

  // 云同步与高级离线中转状态
  const [relay, setRelay] = useState<RelayConfig | null>(null);
  const [cloudUrl, setCloudUrl] = useState("");
  const [cloudPassphrase, setCloudPassphrase] = useState("");
  const [advancedRelayMode, setAdvancedRelayMode] = useState<
    "folder" | "webdav"
  >("folder");
  const [relayFolder, setRelayFolder] = useState("");
  const [relayDavUrl, setRelayDavUrl] = useState("");
  const [relayDavUser, setRelayDavUser] = useState("");
  const [relayDavPass, setRelayDavPass] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [relayReport, setRelayReport] = useState<RelaySyncReport | null>(null);

  // .tachibk 备份导入/导出状态
  const tachibkInputRef = useRef<HTMLInputElement | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupReport, setBackupReport] = useState<TachibkImportReport | null>(
    null,
  );

  useEffect(() => {
    return subscribeLibrarySource(() => {
      setSourceMode(getLibrarySourceMode());
    });
  }, []);

  const load = useCallback(async () => {
    try {
      const [lan, syncList, relayCfg] = await Promise.all([
        fetchLanStatus(),
        fetchSyncClients(),
        fetchRelayConfig(),
      ]);
      setStatus(lan);
      setPortDraft(String(lan.port));
      setNameDraft(lan.device_name);
      setClients(syncList);
      setRelay(relayCfg);
      setCloudUrl(relayCfg.cloud_url);
      setCloudPassphrase(relayCfg.cloud_passphrase);
      setRelayFolder(relayCfg.folder_path);
      setRelayDavUrl(relayCfg.webdav_url);
      setRelayDavUser(relayCfg.webdav_username);
      setRelayDavPass(relayCfg.webdav_password);
      if (relayCfg.mode === "webdav") {
        setAdvancedRelayMode("webdav");
      } else if (relayCfg.mode === "folder") {
        setAdvancedRelayMode("folder");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const isPhoneLinked = Boolean(phoneUrl.trim() && phoneToken.trim());
  const hasAnyPairedPhone = isPhoneLinked || clients.length > 0;
  const cloudConfigured =
    cloudUrl.trim().length > 0 && cloudPassphrase.trim().length >= 4;
  const cloudShareUri = cloudConfigured
    ? buildCloudSyncShareUri(cloudUrl, cloudPassphrase)
    : "";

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
      setStatus(next);
      setPortDraft(String(next.port));
      setNameDraft(next.device_name);
      const syncList = await fetchSyncClients();
      setClients(syncList);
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

  const handleVerifyPhone = async (url = phoneUrl, tok = phoneToken) => {
    setPhoneBusy(true);
    setPhoneError(null);
    setPhoneStatusMsg(null);
    try {
      const res = await verifyPhonePeer(url, tok);
      setPhoneName(res.deviceName);
      savePhonePeerConfig({
        baseUrl: url,
        token: tok,
        deviceName: res.deviceName,
      });
      setPhoneStatusMsg(
        `已连接 ${res.deviceName}（手机库 ${res.workCount} 部作品）`,
      );
    } catch (err) {
      setPhoneError(err instanceof Error ? err.message : String(err));
    } finally {
      setPhoneBusy(false);
    }
  };

  const handleApplyPhonePairUri = async () => {
    const parsed = parsePhonePairUri(phonePairDraft);
    if (!parsed) {
      setPhoneError("配对码格式无效，请粘贴手机端复制的完整配对码");
      return;
    }
    setPhoneUrl(parsed.baseUrl);
    setPhoneToken(parsed.token);
    setPhoneName(parsed.deviceName);
    setPhonePairDraft("");
    savePhonePeerConfig(parsed);
    await handleVerifyPhone(parsed.baseUrl, parsed.token);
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
      setRelay(await fetchRelayConfig());
    } catch (err) {
      setRelayError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleDisableRelay = async () => {
    setRelayBusy(true);
    setRelayError(null);
    try {
      const next = await updateRelayConfig({ mode: "off" });
      setRelay(next);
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
      setRelay(await fetchRelayConfig());
    } catch (err) {
      setRelayError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelayBusy(false);
    }
  };

  const handlePickRelayFolder = async () => {
    const picked = await pickFolderDialog("选择离线同步共享目录");
    if (picked) {
      setRelayFolder(picked);
    }
  };

  const handleImportTachibk = async (file: File) => {
    setBackupBusy(true);
    setBackupError(null);
    setBackupReport(null);
    try {
      const rep = await importTachibkFile(file);
      setBackupReport(rep);
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(false);
    }
  };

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
    <div className="flex flex-col gap-5">
      {/* 未配对手机时的安静下载引导卡片（配对后自动收起） */}
      {!hasAnyPairedPhone && (
        <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary-container/80 text-on-primary-container">
                <Smartphone className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-medium text-on-surface">
                  配套手机端 · Mihon Vienna
                </div>
                <div className="mt-0.5 text-xs text-on-surface-variant">
                  在 Android 手机安装后，可扫码互看书库并自动同步进度与译名
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowDownloadQr((v) => !v)}
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
              >
                <QrCode className="h-3.5 w-3.5" />
                {showDownloadQr ? "收起二维码" : "扫码下载"}
              </button>
              <button
                type="button"
                onClick={() =>
                  void openExternalUrl(COMPANION_LINKS.mihonViennaReleases)
                }
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-medium text-on-primary hover:opacity-90"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                下载安装包
              </button>
            </div>
          </div>

          {showDownloadQr && (
            <div className="mt-4 flex items-center gap-4 rounded-xl bg-surface-container p-3.5">
              <img
                src={localQrSvgUrl(COMPANION_LINKS.mihonViennaReleases)}
                alt="Mihon Vienna 下载二维码"
                className="h-28 w-28 shrink-0 rounded-xl border border-outline-variant/60"
              />
              <div className="flex flex-col gap-1.5 text-xs text-on-surface-variant">
                <div className="font-medium text-on-surface">
                  手机相机扫码即可打开 GitHub 下载页
                </div>
                <div className="font-mono text-[11px] break-all">
                  {COMPANION_LINKS.mihonViennaReleases}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 板块 1：局域网手机互联（免服务器） */}
      <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            {status?.running ? (
              <Wifi className="h-4 w-4 text-tertiary" />
            ) : (
              <WifiOff className="h-4 w-4 text-on-surface-variant" />
            )}
            <h2 className="text-sm font-medium text-on-surface">
              局域网互联（同一 Wi-Fi）
            </h2>
            {status?.running && (
              <span className="rounded-full bg-surface-container-highest px-2 py-0.5 text-[11px] font-medium text-tertiary">
                共享中
              </span>
            )}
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
            {status?.enabled ? "已开启电脑共享" : "开启电脑共享"}
          </button>
        </div>

        {(errorMsg || status?.last_error) && (
          <div className="mb-4 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
            {errorMsg ?? status?.last_error}
          </div>
        )}

        {/* 电脑共享给手机：扫码配对 */}
        {status?.enabled && status.qr_svg && (
          <div className="mb-4 flex flex-col items-center gap-4 rounded-xl bg-surface-container p-4 sm:flex-row">
            <img
              src={`data:image/svg+xml;utf8,${encodeURIComponent(status.qr_svg)}`}
              alt="局域网扫码配对二维码"
              className="h-36 w-36 shrink-0 rounded-xl border border-outline-variant/60"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-2.5 text-xs">
              <div className="font-medium text-on-surface">
                用手机 Mihon Vienna 扫码即可连上本机
              </div>
              <div className="text-on-surface-variant">
                打开手机「本地书库 → 右上角菜单 → 电脑联动」，扫码或粘贴配对码即可互看书库与同步进度。
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void copyText("pair", status.pair_uri)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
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
          </div>
        )}

        {/* 电脑连到手机书库 */}
        <div className="rounded-xl bg-surface-container p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-on-surface">
              <Smartphone className="h-3.5 w-3.5 text-primary" />
              <span>
                {isPhoneLinked
                  ? `已连手机：${phoneName || "Mihon Vienna"}`
                  : "连到手机书库"}
              </span>
              {sourceMode === "remote" && (
                <span className="rounded-full bg-primary-container px-2 py-0.5 text-[10px] font-medium text-on-primary-container">
                  正在浏览手机库
                </span>
              )}
            </div>

            {isPhoneLinked && (
              <button
                type="button"
                disabled={phoneBusy}
                onClick={() => {
                  if (sourceMode === "remote") {
                    setLibrarySourceMode("local");
                  } else {
                    setLibrarySourceMode("remote");
                  }
                }}
                className={`cursor-pointer rounded-full px-3.5 py-1 text-xs font-medium transition-colors ${
                  sourceMode === "remote"
                    ? "bg-primary text-on-primary"
                    : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
                }`}
              >
                {sourceMode === "remote" ? "切回本机书库" : "打开手机书库"}
              </button>
            )}
          </div>

          {phoneError && (
            <div className="mb-2.5 rounded-lg bg-error-container/60 px-3 py-2 text-xs text-on-error-container">
              {phoneError}
            </div>
          )}
          {phoneStatusMsg && (
            <div className="mb-2.5 rounded-lg bg-surface-container-high px-3 py-2 text-xs text-tertiary">
              {phoneStatusMsg}
            </div>
          )}

          <div className="flex gap-2">
            <input
              type="text"
              value={phonePairDraft}
              onChange={(e) => setPhonePairDraft(e.target.value)}
              placeholder="粘贴手机端复制的共享配对码"
              className="h-9 flex-1 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
            />
            <button
              type="button"
              disabled={phoneBusy || !phonePairDraft.trim()}
              onClick={() => void handleApplyPhonePairUri()}
              className="cursor-pointer rounded-xl bg-primary px-4 text-xs font-medium text-on-primary disabled:opacity-50"
            >
              {phoneBusy ? "连接中…" : "连接"}
            </button>
          </div>
        </div>
      </section>

      {/* 板块 2：免注册云同步（跨公网 / 错峰自动同步） */}
      <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Cloud className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-medium text-on-surface">
              云同步（跨网 / 错峰）
            </h2>
            {relay?.mode === "cloud" && (
              <span className="rounded-full bg-surface-container-highest px-2 py-0.5 text-[11px] font-medium text-tertiary">
                自动同步已开启
              </span>
            )}
          </div>

          <div className="flex items-center gap-3 text-xs">
            {relay && relay.last_sync_at > 0 && (
              <span className="text-[11px] text-on-surface-variant">
                上次：{new Date(relay.last_sync_at).toLocaleString("zh-CN")}
              </span>
            )}
            <button
              type="button"
              onClick={() =>
                void openExternalUrl(COMPANION_LINKS.relayDeployGuide)
              }
              className="flex cursor-pointer items-center gap-1 text-[11px] text-primary hover:underline"
            >
              自建中继教程
              <ExternalLink className="h-3 w-3" />
            </button>
          </div>
        </div>

        <p className="mb-3 text-xs text-on-surface-variant">
          无需注册账号。两端填写同一个中继地址和自定义口令，启动软件与退出阅读时会自动静默同步。
        </p>

        {relayError && (
          <div className="mb-3 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
            {relayError}
          </div>
        )}

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <input
            type="text"
            value={cloudUrl}
            onChange={(e) => setCloudUrl(e.target.value)}
            placeholder="中继地址（https://IP:端口#pin=... 或 https://域名）"
            className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
          />
          <div className="flex items-center rounded-xl bg-surface-container-high pr-2">
            <input
              type={showCloudPass ? "text" : "password"}
              value={cloudPassphrase}
              onChange={(e) => setCloudPassphrase(e.target.value)}
              placeholder="同步口令（自定义，至少 4 位）"
              className="h-9 flex-1 bg-transparent px-3 text-xs text-on-surface focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setShowCloudPass((v) => !v)}
              className="cursor-pointer p-1 text-on-surface-variant hover:text-on-surface"
              title={showCloudPass ? "隐藏口令" : "显示口令"}
            >
              {showCloudPass ? (
                <EyeOff className="h-3.5 w-3.5" />
              ) : (
                <Eye className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {cloudConfigured && (
              <>
                <button
                  type="button"
                  onClick={() => setShowCloudShareQr((v) => !v)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface hover:bg-surface-container-highest"
                >
                  <QrCode className="h-3.5 w-3.5" />
                  {showCloudShareQr ? "收起同步码" : "扫码传给手机"}
                </button>
                <button
                  type="button"
                  onClick={() => void copyText("cloud-uri", cloudShareUri)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 py-1.5 text-xs text-on-surface hover:bg-surface-container-highest"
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
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            {relay?.mode === "cloud" && (
              <button
                type="button"
                disabled={relayBusy}
                onClick={() => void handleDisableRelay()}
                className="cursor-pointer rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface disabled:opacity-50"
              >
                停用
              </button>
            )}
            <button
              type="button"
              disabled={relayBusy || !cloudConfigured}
              onClick={() => void handleCloudSyncNow()}
              className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${relayBusy ? "animate-spin" : ""}`}
              />
              {relayBusy ? "同步中…" : "立即同步"}
            </button>
          </div>
        </div>

        {showCloudShareQr && cloudShareUri && (
          <div className="mt-3 flex items-center gap-4 rounded-xl bg-surface-container p-3.5">
            <img
              src={localQrSvgUrl(cloudShareUri)}
              alt="云同步配置二维码"
              className="h-28 w-28 shrink-0 rounded-xl border border-outline-variant/60"
            />
            <div className="text-xs text-on-surface-variant">
              在手机 Mihon Vienna「电脑联动」中扫码或粘贴云同步码，即可免手打自动填入服务器地址与口令。
            </div>
          </div>
        )}

        {relayReport && (
          <div className="mt-3 flex flex-col gap-2 rounded-xl bg-surface-container p-3 text-xs">
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-on-surface">
              <span>已合并设备 {relayReport.peers_merged}</span>
              <span>篇目 {relayReport.applied_chapters}</span>
              <span>标记 {relayReport.applied_marks}</span>
              <span>分类 {relayReport.applied_collections}</span>
              {relayReport.downloaded_covers + relayReport.uploaded_covers >
                0 && (
                <span>
                  封面 +{relayReport.downloaded_covers} / ↑
                  {relayReport.uploaded_covers}
                </span>
              )}
            </div>
            {relayReport.unmatched_details.length > 0 && (
              <div className="flex items-center justify-between text-[11px] text-error">
                <span className="flex items-center gap-1">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {relayReport.unmatched_details.length} 条记录未在本机找到对应路径
                </span>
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
                  className="cursor-pointer text-primary hover:underline"
                >
                  {copiedField === "relay-unmatched" ? "已复制" : "复制清单"}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 可折叠区：高级设置与备份工具 */}
      <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          className="flex w-full cursor-pointer items-center justify-between px-5 py-3.5 text-left text-xs font-medium text-on-surface-variant hover:text-on-surface"
        >
          <span className="flex items-center gap-2">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            高级设置与备份工具（端口、Token、共享目录 / WebDAV、.tachibk）
          </span>
          {advancedOpen ? (
            <ChevronDown className="h-4 w-4" />
          ) : (
            <ChevronRight className="h-4 w-4" />
          )}
        </button>

        {advancedOpen && (
          <div className="flex flex-col gap-5 border-t border-outline-variant/40 p-5">
            {/* 局域网高级设置 */}
            {status && (
              <div className="flex flex-col gap-3">
                <h3 className="text-xs font-medium text-on-surface">
                  局域网端口、地址与密钥
                </h3>
                <form
                  onSubmit={handleSavePortAndName}
                  className="grid grid-cols-1 gap-3 sm:grid-cols-3"
                >
                  <label className="flex flex-col gap-1 text-xs">
                    <span className="text-on-surface-variant">局域网端口</span>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={portDraft}
                      onChange={(e) => setPortDraft(e.target.value)}
                      className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                  </label>

                  <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                    <span className="text-on-surface-variant">本机识别名称</span>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        className="h-9 flex-1 rounded-xl bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={busy}
                        className="cursor-pointer rounded-xl bg-surface-container-high px-3.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest"
                      >
                        应用
                      </button>
                    </div>
                  </label>
                </form>

                <div className="flex flex-wrap gap-1.5">
                  {status.candidate_urls.map((url) => (
                    <button
                      key={url}
                      type="button"
                      onClick={() => void copyText(url, url)}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg bg-surface-container-high px-2.5 py-1 font-mono text-[11px] text-on-surface hover:bg-surface-container-highest"
                    >
                      <span>{url}</span>
                      {copiedField === url ? (
                        <Check className="h-3 w-3 text-tertiary" />
                      ) : (
                        <Copy className="h-3 w-3 text-on-surface-variant" />
                      )}
                    </button>
                  ))}
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between text-xs text-on-surface-variant">
                    <span className="flex items-center gap-1">
                      <KeyRound className="h-3 w-3" />
                      Bearer Token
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
                        onClick={() => void applyUpdate({ rotate_token: true })}
                        className="flex cursor-pointer items-center gap-0.5 text-primary hover:opacity-80"
                      >
                        <RefreshCw className="h-3 w-3" />
                        轮换
                      </button>
                    </div>
                  </div>
                  <div className="truncate rounded-lg bg-surface-container-high px-2.5 py-1.5 font-mono text-[11px] text-on-surface select-text">
                    {showToken
                      ? status.token
                      : `${status.token.slice(0, 6)}••••••••••••••••••••••••${status.token.slice(-4)}`}
                  </div>
                </div>

                {/* 手动填写手机地址与 Token */}
                <div className="pt-2">
                  <div className="mb-1.5 text-xs text-on-surface-variant">
                    手动填写手机共享地址
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <input
                      type="text"
                      value={phoneUrl}
                      onChange={(e) => setPhoneUrl(e.target.value)}
                      placeholder="http://192.168.1.110:14281"
                      className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <input
                      type="password"
                      value={phoneToken}
                      onChange={(e) => setPhoneToken(e.target.value)}
                      placeholder="手机 Bearer Token"
                      className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={
                        phoneBusy || !phoneUrl.trim() || !phoneToken.trim()
                      }
                      onClick={() => void handleVerifyPhone()}
                      className="cursor-pointer rounded-xl bg-surface-container-high px-3 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                    >
                      测试手机连接
                    </button>
                  </div>
                </div>

                {/* 已配对设备列表 */}
                {clients.length > 0 && (
                  <div className="pt-2">
                    <div className="mb-1.5 flex items-center justify-between text-xs text-on-surface-variant">
                      <span>已配对设备（{clients.length}）</span>
                      <button
                        type="button"
                        onClick={() => void load()}
                        className="cursor-pointer text-[11px] hover:text-on-surface"
                      >
                        刷新
                      </button>
                    </div>
                    <div className="flex flex-col divide-y divide-outline-variant/40 rounded-xl bg-surface-container px-3">
                      {clients.map((c) => (
                        <div
                          key={c.client_id}
                          className="flex items-center justify-between py-2 text-xs"
                        >
                          <span className="font-medium text-on-surface">
                            {c.device_name}
                          </span>
                          <span className="text-[11px] text-on-surface-variant">
                            {c.last_sync_at
                              ? new Date(c.last_sync_at).toLocaleString("zh-CN")
                              : "已配对"}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 离线同步备用方式：共享目录 / WebDAV */}
            <div className="border-t border-outline-variant/40 pt-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-on-surface">
                  备用离线中转（共享目录 / WebDAV）
                </h3>
                <div className="flex items-center gap-1 rounded-full bg-surface-container-high p-0.5 text-xs">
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
                          ? "bg-primary text-on-primary"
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
                    placeholder="Syncthing / 坚果云同步目录下的文件夹"
                    className="h-9 flex-1 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePickRelayFolder()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-surface-container-high px-3 text-xs text-on-surface hover:bg-surface-container-highest"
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
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      value={relayDavUrl}
                      onChange={(e) => setRelayDavUrl(e.target.value)}
                      placeholder="WebDAV 目录 URL"
                      className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none sm:col-span-2"
                    />
                    <input
                      type="text"
                      value={relayDavUser}
                      onChange={(e) => setRelayDavUser(e.target.value)}
                      placeholder="用户名"
                      className="h-9 rounded-xl bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
                    />
                    <input
                      type="password"
                      value={relayDavPass}
                      onChange={(e) => setRelayDavPass(e.target.value)}
                      placeholder="应用密码"
                      className="h-9 rounded-xl bg-surface-container-high px-3 text-xs text-on-surface focus:outline-none"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={relayBusy || !relayDavUrl.trim()}
                      onClick={() => void handleRunAdvancedRelay("webdav")}
                      className="cursor-pointer rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
                    >
                      使用 WebDAV 同步
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Mihon .tachibk 通用备份 */}
            <div className="border-t border-outline-variant/40 pt-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium text-on-surface">
                  <ArchiveRestore className="h-3.5 w-3.5 text-primary" />
                  Mihon .tachibk 离线备份
                </span>
                <div className="flex items-center gap-2">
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
                  <button
                    type="button"
                    disabled={backupBusy}
                    onClick={() => tachibkInputRef.current?.click()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    导入 .tachibk
                  </button>
                  <button
                    type="button"
                    disabled={backupBusy}
                    onClick={() => void handleExportTachibk()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    导出 .tachibk
                  </button>
                </div>
              </div>

              {backupError && (
                <div className="mb-2 rounded-xl bg-error-container/60 px-3 py-2 text-xs text-on-error-container">
                  {backupError}
                </div>
              )}

              {backupReport && (
                <div className="flex flex-col gap-2 rounded-xl bg-surface-container p-3 text-xs">
                  <div className="flex flex-wrap gap-x-4 gap-y-1 text-on-surface">
                    <span>
                      作品 {backupReport.matched_works}/
                      {backupReport.local_works_in_backup}
                    </span>
                    <span>进度 {backupReport.updated_chapters}</span>
                    <span>译名 {backupReport.updated_translations}</span>
                    <span>标记 {backupReport.imported_marks}</span>
                    <span>分类 {backupReport.imported_categories}</span>
                  </div>
                  {backupReport.unmatched.length > 0 && (
                    <div className="flex items-center justify-between text-[11px] text-error">
                      <span>未匹配路径：{backupReport.unmatched.length}</span>
                      <button
                        type="button"
                        onClick={() =>
                          void copyText(
                            "backup-unmatched",
                            backupReport.unmatched
                              .map(
                                (u) => `[${u.kind}] ${u.rel_path} (${u.reason})`,
                              )
                              .join("\n"),
                          )
                        }
                        className="cursor-pointer text-primary hover:underline"
                      >
                        {copiedField === "backup-unmatched"
                          ? "已复制"
                          : "复制清单"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {hasAnyPairedPhone && (
              <div className="flex items-center justify-between border-t border-outline-variant/40 pt-3 text-xs text-on-surface-variant">
                <span>配套 Android 端：Mihon Vienna</span>
                <button
                  type="button"
                  onClick={() =>
                    void openExternalUrl(COMPANION_LINKS.mihonViennaReleases)
                  }
                  className="flex cursor-pointer items-center gap-1 text-primary hover:underline"
                >
                  前往下载页
                  <ExternalLink className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
