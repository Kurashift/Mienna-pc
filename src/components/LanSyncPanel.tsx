import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArchiveRestore,
  Check,
  Cloud,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  RefreshCw,
  Smartphone,
  Upload,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  exportTachibkDownload,
  fetchLanStatus,
  fetchRelayConfig,
  fetchSyncClients,
  getLibrarySourceMode,
  importTachibkFile,
  loadPhonePeerConfig,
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

  // .tachibk 备份导入/导出状态
  const tachibkInputRef = useRef<HTMLInputElement | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupReport, setBackupReport] = useState<TachibkImportReport | null>(
    null,
  );

  // 离线错峰中转（共享目录 / WebDAV）状态
  const [relay, setRelay] = useState<RelayConfig | null>(null);
  const [relayMode, setRelayMode] = useState<RelayMode>("off");
  const [relayFolder, setRelayFolder] = useState("");
  const [relayDavUrl, setRelayDavUrl] = useState("");
  const [relayDavUser, setRelayDavUser] = useState("");
  const [relayDavPass, setRelayDavPass] = useState("");
  const [relayBusy, setRelayBusy] = useState(false);
  const [relayError, setRelayError] = useState<string | null>(null);
  const [relayReport, setRelayReport] = useState<RelaySyncReport | null>(null);

  // 连接手机主库（阶段 B）状态
  const [phonePairDraft, setPhonePairDraft] = useState("");
  const [phoneUrl, setPhoneUrl] = useState(() => loadPhonePeerConfig().baseUrl);
  const [phoneToken, setPhoneToken] = useState(() => loadPhonePeerConfig().token);
  const [phoneName, setPhoneName] = useState(() => loadPhonePeerConfig().deviceName);
  const [sourceMode, setSourceMode] = useState<LibrarySourceMode>(() =>
    getLibrarySourceMode(),
  );
  const [phoneBusy, setPhoneBusy] = useState(false);
  const [phoneStatusMsg, setPhoneStatusMsg] = useState<string | null>(null);
  const [phoneError, setPhoneError] = useState<string | null>(null);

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
      setRelayMode(relayCfg.mode);
      setRelayFolder(relayCfg.folder_path);
      setRelayDavUrl(relayCfg.webdav_url);
      setRelayDavUser(relayCfg.webdav_username);
      setRelayDavPass(relayCfg.webdav_password);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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

  const handleSaveRelay = async () => {
    setRelayBusy(true);
    setRelayError(null);
    try {
      const next = await updateRelayConfig({
        mode: relayMode,
        folder_path: relayFolder,
        webdav_url: relayDavUrl,
        webdav_username: relayDavUser,
        webdav_password: relayDavPass,
      });
      setRelay(next);
    } catch (err) {
      setRelayError(err instanceof Error ? err.message : String(err));
    } finally {
      setRelayBusy(false);
    }
  };

  const handleRunRelay = async () => {
    setRelayBusy(true);
    setRelayError(null);
    setRelayReport(null);
    try {
      await updateRelayConfig({
        mode: relayMode,
        folder_path: relayFolder,
        webdav_url: relayDavUrl,
        webdav_username: relayDavUser,
        webdav_password: relayDavPass,
      });
      const rep = await runRelaySync();
      setRelayReport(rep);
      const next = await fetchRelayConfig();
      setRelay(next);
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

  const handleApplyPhonePairUri = async () => {
    const parsed = parsePhonePairUri(phonePairDraft);
    if (!parsed) {
      setPhoneError("无效的手机配对链接（应为 mienna-phone://pair?…）");
      return;
    }
    setPhoneUrl(parsed.baseUrl);
    setPhoneToken(parsed.token);
    setPhoneName(parsed.deviceName);
    setPhonePairDraft("");
    savePhonePeerConfig(parsed);
    await handleVerifyPhone(parsed.baseUrl, parsed.token);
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
        `已连接：${res.deviceName}（手机本地库 ${res.workCount} 部作品）`,
      );
    } catch (err) {
      setPhoneError(err instanceof Error ? err.message : String(err));
    } finally {
      setPhoneBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
    {/* 连接手机主库（手机端开启共享后，电脑免拷贝直接串流阅读并实时写回） */}
    <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Smartphone className="h-4 w-4 text-primary" />
          <h2 className="text-sm font-medium text-on-surface">
            连接手机主库（Mihon Vienna 共享）
          </h2>
          {sourceMode === "remote" && (
            <span className="rounded-full bg-primary-container px-2.5 py-0.5 text-[11px] font-medium text-on-primary-container">
              正在直连手机库
            </span>
          )}
        </div>

        <button
          type="button"
          disabled={phoneBusy || !phoneUrl.trim() || !phoneToken.trim()}
          onClick={() => {
            if (sourceMode === "remote") {
              setLibrarySourceMode("local");
            } else {
              savePhonePeerConfig({
                baseUrl: phoneUrl,
                token: phoneToken,
                deviceName: phoneName || "Mihon Vienna",
              });
              setLibrarySourceMode("remote");
            }
          }}
          className={`cursor-pointer rounded-full px-4 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 ${
            sourceMode === "remote"
              ? "bg-primary text-on-primary"
              : "bg-surface-container-high text-on-surface hover:bg-surface-container-highest"
          }`}
        >
          {sourceMode === "remote" ? "切回本机书库" : "切换到手机主库"}
        </button>
      </div>

      {phoneError && (
        <div className="mb-3 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
          {phoneError}
        </div>
      )}
      {phoneStatusMsg && (
        <div className="mb-3 rounded-xl bg-surface-container px-4 py-2 text-xs text-tertiary">
          {phoneStatusMsg}
        </div>
      )}

      <div className="flex flex-col gap-3">
        <div className="flex gap-2">
          <input
            type="text"
            value={phonePairDraft}
            onChange={(e) => setPhonePairDraft(e.target.value)}
            placeholder="粘贴手机端复制的 mienna-phone://pair?… 配对链接"
            className="h-9 flex-1 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
          />
          <button
            type="button"
            disabled={phoneBusy || !phonePairDraft.trim()}
            onClick={() => void handleApplyPhonePairUri()}
            className="cursor-pointer rounded-xl bg-primary px-3.5 text-xs font-medium text-on-primary disabled:opacity-50"
          >
            解析并连接
          </button>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <input
            type="text"
            value={phoneUrl}
            onChange={(e) => setPhoneUrl(e.target.value)}
            placeholder="手机地址（如 http://192.168.1.110:14281）"
            className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
          />
          <input
            type="password"
            value={phoneToken}
            onChange={(e) => setPhoneToken(e.target.value)}
            placeholder="手机共享 Bearer Token"
            className="h-9 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
          />
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={phoneBusy || !phoneUrl.trim() || !phoneToken.trim()}
            onClick={() => void handleVerifyPhone()}
            className="cursor-pointer rounded-xl bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
          >
            测试手机连接
          </button>
        </div>
      </div>
    </section>

    <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
      <div className="mb-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          {status?.running ? (
            <Wifi className="h-4 w-4 text-tertiary" />
          ) : (
            <WifiOff className="h-4 w-4 text-on-surface-variant" />
          )}
          <h2 className="text-sm font-medium text-on-surface">
            局域网访问与手机 Mihon 联动
          </h2>
          {status?.running && (
            <span className="rounded-full bg-surface-container-highest px-2 py-0.5 text-[11px] font-medium text-tertiary">
              仅内网监听中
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
          {status?.enabled ? "已开启" : "已关闭"}
        </button>
      </div>

      {errorMsg && (
        <div className="mb-4 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
          {errorMsg}
        </div>
      )}

      {status?.last_error && (
        <div className="mb-4 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
          {status.last_error}
        </div>
      )}

      {status && (
        <div className="flex flex-col gap-4">
          {/* 端口与设备名 */}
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

          {/* 配对二维码 + Bearer Token */}
          <div className="flex flex-col gap-4 rounded-xl bg-surface-container p-4 sm:flex-row sm:items-center">
            {status.qr_svg && (
              <div className="flex shrink-0 flex-col items-center gap-1.5">
                <img
                  src={`data:image/svg+xml;utf8,${encodeURIComponent(status.qr_svg)}`}
                  alt="局域网扫码配对二维码"
                  className="h-36 w-36 rounded-xl border border-outline-variant/60"
                />
                <span className="text-[10px] text-on-surface-variant">
                  Mihon 扫码配对
                </span>
              </div>
            )}

            <div className="flex min-w-0 flex-1 flex-col gap-3 text-xs">
              <div>
                <div className="mb-1 text-on-surface-variant">局域网服务地址</div>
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
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-on-surface-variant">
                  <span className="flex items-center gap-1">
                    <KeyRound className="h-3 w-3" />
                    Bearer Token
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setShowToken((v) => !v)}
                      className="cursor-pointer text-on-surface-variant hover:text-on-surface"
                      title={showToken ? "隐藏" : "显示"}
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
                      className="cursor-pointer text-on-surface-variant hover:text-on-surface"
                      title="复制 Token"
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
                      title="重新生成配对密钥（旧设备需重新配对）"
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

              <div>
                <button
                  type="button"
                  onClick={() => void copyText("pair", status.pair_uri)}
                  className="flex cursor-pointer items-center gap-1.5 text-[11px] text-primary hover:underline"
                >
                  {copiedField === "pair" ? (
                    <>
                      <Check className="h-3 w-3 text-tertiary" />
                      已复制配对链接
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      复制 mienna://pair 配对链接
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* 已配对与同步设备 */}
          <div className="border-t border-outline-variant/40 pt-3">
            <div className="mb-2 flex items-center justify-between text-xs text-on-surface-variant">
              <span className="flex items-center gap-1.5">
                <Smartphone className="h-3.5 w-3.5" />
                已配对设备（{clients.length}）
              </span>
              <button
                type="button"
                onClick={() => void load()}
                className="cursor-pointer text-[11px] hover:text-on-surface"
              >
                刷新
              </button>
            </div>

            {clients.length === 0 ? (
              <div className="py-2 text-xs text-on-surface-variant/70">
                暂无手机端同步记录
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-outline-variant/40">
                {clients.map((c) => (
                  <div
                    key={c.client_id}
                    className="flex items-center justify-between py-2 text-xs"
                  >
                    <div>
                      <div className="font-medium text-on-surface">
                        {c.device_name}
                      </div>
                      <div className="font-mono text-[10px] text-on-surface-variant">
                        {c.client_id}
                      </div>
                    </div>
                    <span className="text-[11px] text-on-surface-variant">
                      {c.last_sync_at
                        ? `最近同步：${new Date(c.last_sync_at).toLocaleString("zh-CN")}`
                        : "已配对"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>

    {/* Mihon .tachibk 通用备份互通 */}
    <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <ArchiveRestore className="h-4 w-4 text-primary" />
          <h2 className="text-sm font-medium text-on-surface">
            Mihon .tachibk 通用备份
          </h2>
        </div>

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
            className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-medium text-on-primary transition-opacity disabled:opacity-50"
          >
            <Upload className="h-3.5 w-3.5" />
            导入 .tachibk
          </button>
          <button
            type="button"
            disabled={backupBusy}
            onClick={() => void handleExportTachibk()}
            className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            导出 .tachibk
          </button>
        </div>
      </div>

      {backupError && (
        <div className="mb-3 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
          {backupError}
        </div>
      )}

      {backupReport && (
        <div className="flex flex-col gap-2.5 rounded-xl bg-surface-container p-3.5 text-xs">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-on-surface">
            <span>匹配作品 {backupReport.matched_works}/{backupReport.local_works_in_backup}</span>
            <span>篇目进度 {backupReport.updated_chapters}</span>
            <span>译名 {backupReport.updated_translations}</span>
            <span>好本子/标记 {backupReport.imported_marks}</span>
            <span>分类 {backupReport.imported_categories}</span>
            <span>时长 {backupReport.imported_durations}</span>
            {backupReport.imported_covers > 0 && (
              <span>自定义封面 {backupReport.imported_covers}</span>
            )}
          </div>
          {backupReport.unmatched.length > 0 && (
            <div className="rounded-lg border border-outline-variant/50 bg-surface-container-low p-2.5">
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-error">
                <span className="flex items-center gap-1">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  未匹配路径（{backupReport.unmatched.length}）
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      "backup-unmatched",
                      backupReport.unmatched
                        .map((u) => `[${u.kind}] ${u.rel_path} (${u.reason})`)
                        .join("\n"),
                    )
                  }
                  className="cursor-pointer text-primary hover:underline"
                >
                  {copiedField === "backup-unmatched" ? "已复制" : "复制清单"}
                </button>
              </div>
              <div className="max-h-36 overflow-y-auto font-mono text-[11px] text-on-surface-variant">
                {backupReport.unmatched.slice(0, 50).map((item, idx) => (
                  <div key={`${item.rel_path}-${idx}`} className="truncate py-0.5">
                    [{item.kind}] {item.rel_path} — {item.reason}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>

    {/* 离线错峰中转同步（共享同步目录 / WebDAV） */}
    <section className="rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <Cloud className="h-4 w-4 text-primary" />
          <h2 className="text-sm font-medium text-on-surface">
            离线错峰中转同步
          </h2>
          {relay && relay.last_sync_at > 0 && (
            <span className="text-[11px] text-on-surface-variant">
              上次：{new Date(relay.last_sync_at).toLocaleString("zh-CN")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 rounded-full bg-surface-container-high p-0.5 text-xs">
          {(
            [
              ["off", "关闭"],
              ["folder", "共享目录"],
              ["webdav", "WebDAV"],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => setRelayMode(mode)}
              className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                relayMode === mode
                  ? "bg-primary text-on-primary"
                  : "text-on-surface-variant hover:text-on-surface"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {relayError && (
        <div className="mb-3 rounded-xl bg-error-container/60 px-4 py-2.5 text-xs text-on-error-container">
          {relayError}
        </div>
      )}

      {relayMode === "folder" && (
        <div className="mb-3 flex gap-2">
          <input
            type="text"
            value={relayFolder}
            onChange={(e) => setRelayFolder(e.target.value)}
            placeholder="例如 Syncthing / 坚果云同步目录下的 MiennaSync 文件夹"
            className="h-9 flex-1 rounded-xl bg-surface-container-high px-3 font-mono text-xs text-on-surface focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void handlePickRelayFolder()}
            className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-surface-container-high px-3 text-xs text-on-surface hover:bg-surface-container-highest"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            选择目录
          </button>
        </div>
      )}

      {relayMode === "webdav" && (
        <div className="mb-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <input
            type="text"
            value={relayDavUrl}
            onChange={(e) => setRelayDavUrl(e.target.value)}
            placeholder="WebDAV 目录 URL（如 https://dav.jianguoyun.com/dav/MiennaSync）"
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
      )}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={relayBusy}
          onClick={() => void handleSaveRelay()}
          className="cursor-pointer rounded-xl bg-surface-container-high px-3.5 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container-highest disabled:opacity-50"
        >
          保存配置
        </button>
        <button
          type="button"
          disabled={relayBusy || relayMode === "off"}
          onClick={() => void handleRunRelay()}
          className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-xs font-medium text-on-primary disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${relayBusy ? "animate-spin" : ""}`} />
          立即同步中转
        </button>
      </div>

      {relayReport && (
        <div className="mt-3 flex flex-col gap-2 rounded-xl bg-surface-container p-3.5 text-xs">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-on-surface">
            <span>合并对端 {relayReport.peers_merged} 台</span>
            <span>作品 {relayReport.applied_works}</span>
            <span>篇目 {relayReport.applied_chapters}</span>
            <span>好本子/标记 {relayReport.applied_marks}</span>
            <span>分类 {relayReport.applied_collections}</span>
            <span>时长 {relayReport.applied_durations}</span>
            <span>封面 ↑{relayReport.uploaded_covers}/↓{relayReport.downloaded_covers}</span>
          </div>
          {relayReport.unmatched_details.length > 0 && (
            <div className="max-h-32 overflow-y-auto rounded-lg border border-outline-variant/50 bg-surface-container-low p-2 font-mono text-[11px] text-on-surface-variant">
              {relayReport.unmatched_details.slice(0, 40).map((u, i) => (
                <div key={i} className="truncate py-0.5">
                  [{u.kind}] {u.rel_path ?? u.sync_uid ?? "-"} — {u.reason}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
    </div>
  );
}
