import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  RefreshCw,
  Smartphone,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  fetchLanStatus,
  fetchSyncClients,
  updateLanSettings,
  type LanStatusResponse,
  type SyncClientItem,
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

  const load = useCallback(async () => {
    try {
      const [lan, syncList] = await Promise.all([
        fetchLanStatus(),
        fetchSyncClients(),
      ]);
      setStatus(lan);
      setPortDraft(String(lan.port));
      setNameDraft(lan.device_name);
      setClients(syncList);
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

  return (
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
  );
}
