import {
  ArrowUpRight,
  Check,
  Download,
  FolderOpen,
  RefreshCw,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import {
  COMPANION_LINKS,
  openExternalUrl,
  revealInExplorer,
} from "../api/client";
import type { AppUpdaterController } from "../hooks/useAppUpdater";
import { MiennaLogo } from "./MiennaLogo";
import { ReleaseNotesView } from "./ReleaseNotesView";

interface AboutPanelProps {
  updater: AppUpdaterController;
  onNotify: (msg: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}.${m}.${day}`;
}

export function AboutPanel({ updater, onNotify }: AboutPanelProps) {
  const { snapshot, checking, error } = updater;
  const currentVersion = snapshot?.current_version ?? "0.1.5";
  const release = snapshot?.latest_release ?? null;
  const download = snapshot?.download ?? { status: "idle" as const };
  const updateAvailable = Boolean(snapshot?.update_available && release);
  const isIgnored = Boolean(snapshot?.is_ignored);
  const autoCheck = snapshot?.auto_check ?? true;
  const promptSwitchOn = autoCheck && !isIgnored;
  const repoUrl = snapshot?.repo_url ?? COMPANION_LINKS.githubRepo;
  const releasesUrl = snapshot?.releases_url ?? COMPANION_LINKS.miennaReleases;

  const progressRatio =
    download.status === "downloading" &&
    download.total_bytes &&
    download.total_bytes > 0
      ? Math.min(1, download.downloaded_bytes / download.total_bytes)
      : null;

  const statusLine = (() => {
    if (checking) return "正在检查…";
    if (download.status === "downloading") {
      return `正在下载 ${download.version}`;
    }
    if (download.status === "verifying") {
      return "正在校验安装包…";
    }
    if (download.status === "ready") {
      return `${download.version} 已就绪`;
    }
    if (updateAvailable && release) {
      return isIgnored
        ? `已忽略 ${release.version}`
        : `发现新版本 ${release.version}`;
    }
    if (snapshot?.last_checked_at) {
      return "已是最新版本";
    }
    return `当前 ${currentVersion}`;
  })();

  const handleManualCheck = async () => {
    const res = await updater.checkNow();
    if (!res) return;
    if (!res.update_available) {
      onNotify("已是最新版本");
    }
  };

  return (
    <div className="flex flex-col gap-10 py-4">
      {/* 版权扉页：克制留白 + 清晰字标 */}
      <header className="flex flex-col gap-4 pt-2">
        <div className="flex items-center gap-4">
          <MiennaLogo className="h-12 w-12 shrink-0" />
          <div className="flex flex-col gap-0.5">
            <div className="flex items-baseline gap-2.5">
              <h2 className="text-xl font-medium tracking-wide text-on-surface">
                Mienna
              </h2>
              <span className="font-mono text-xs tabular-nums text-on-surface-variant/75">
                {currentVersion}
              </span>
            </div>
            <p className="text-xs text-on-surface-variant/75">
              本地漫画阅读器
            </p>
          </div>
        </div>
      </header>

      <div className="h-px bg-outline-variant/35" />

      {/* 版本更新区 */}
      <section className="flex flex-col gap-6">
        <div className="flex items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-medium text-on-surface">
                软件更新
              </span>
              {updateAvailable && !isIgnored && (
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              )}
            </div>
            <span className="text-xs text-on-surface-variant/80">
              {statusLine}
            </span>
          </div>

          <button
            type="button"
            disabled={checking || download.status === "downloading"}
            onClick={() => void handleManualCheck()}
            className="flex cursor-pointer items-center gap-1.5 rounded-full border border-outline-variant/50 bg-surface-container-low px-4 py-1.5 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-high disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${checking ? "animate-spin" : ""}`}
            />
            检查更新
          </button>
        </div>

        {error && (
          <p className="text-xs text-error">{error}</p>
        )}

        <div className="flex items-center justify-between gap-4">
          <span className="text-sm text-on-surface">启动时提示新版本</span>
          <button
            type="button"
            role="switch"
            aria-checked={promptSwitchOn}
            onClick={() => void updater.setAutoCheck(!promptSwitchOn)}
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full transition-colors ${
              promptSwitchOn ? "bg-primary" : "bg-surface-container-highest"
            }`}
          >
            <span
              className={`inline-block h-4 w-4 rounded-full bg-on-primary shadow-sm transition-transform ${
                promptSwitchOn ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* 新版本展开卡：留白、细线、聚焦核心动作 */}
        {updateAvailable && release && (
          <div className="flex flex-col gap-5 rounded-2xl border border-outline-variant/40 bg-surface-container-low/70 p-6">
            <div className="flex items-baseline justify-between gap-4">
              <div className="flex items-baseline gap-2.5">
                <span className="font-mono text-sm font-medium tabular-nums text-on-surface">
                  {currentVersion} → {release.version}
                </span>
                {isIgnored && (
                  <span className="text-[11px] text-on-surface-variant/70">
                    已忽略
                  </span>
                )}
              </div>
              {formatDate(release.published_at) && (
                <span className="font-mono text-[11px] tabular-nums text-on-surface-variant/65">
                  {formatDate(release.published_at)}
                </span>
              )}
            </div>

            {release.body && (
              <div className="max-h-56 overflow-y-auto pr-1">
                <ReleaseNotesView body={release.body} />
              </div>
            )}

            {/* 下载中：2px 极细进度轨 */}
            {download.status === "downloading" && (
              <div className="flex flex-col gap-2.5">
                <div className="h-[2px] w-full overflow-hidden rounded-full bg-outline-variant/35">
                  <div
                    className={`h-full bg-primary transition-[width] duration-200 ${
                      progressRatio === null ? "w-1/3 animate-pulse" : ""
                    }`}
                    style={
                      progressRatio !== null
                        ? { width: `${Math.round(progressRatio * 100)}%` }
                        : undefined
                    }
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] tabular-nums text-on-surface-variant">
                  <span>
                    {formatBytes(download.downloaded_bytes)}
                    {download.total_bytes
                      ? ` / ${formatBytes(download.total_bytes)}`
                      : ""}
                    {progressRatio !== null
                      ? `  ${Math.round(progressRatio * 100)}%`
                      : ""}
                  </span>
                  <div className="flex items-center gap-3">
                    {download.speed_bps > 0 && (
                      <span>{formatBytes(download.speed_bps)}/s</span>
                    )}
                    <button
                      type="button"
                      onClick={() => void updater.cancelDownload()}
                      className="cursor-pointer text-on-surface-variant transition-colors hover:text-on-surface"
                    >
                      取消
                    </button>
                  </div>
                </div>
              </div>
            )}

            {download.status === "verifying" && (
              <div className="flex flex-col gap-2">
                <div className="h-[2px] w-full overflow-hidden rounded-full bg-outline-variant/35">
                  <div className="h-full w-full animate-pulse bg-primary" />
                </div>
                <span className="text-[11px] text-on-surface-variant">
                  正在校验文件完整性…
                </span>
              </div>
            )}

            {download.status === "error" && (
              <p className="text-xs text-error">{download.message}</p>
            )}

            {/* 动作栏 */}
            <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
              <div className="flex items-center gap-2.5">
                {download.status === "ready" ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void updater.installNow()}
                      className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
                    >
                      <Check className="h-3.5 w-3.5" />
                      立即安装
                    </button>
                    {isTauri() && (
                      <button
                        type="button"
                        onClick={() => void revealInExplorer(download.file_path)}
                        className="flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-2 text-xs text-on-surface-variant transition-colors hover:text-on-surface"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        定位文件
                      </button>
                    )}
                  </>
                ) : download.status === "downloading" ||
                  download.status === "verifying" ? null : release.asset_url ? (
                  <button
                    type="button"
                    onClick={() => void updater.startDownload()}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {download.status === "error" ? "重新下载" : "下载更新"}
                    {release.asset_size ? (
                      <span className="opacity-75">
                        {formatBytes(release.asset_size)}
                      </span>
                    ) : null}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void openExternalUrl(release.html_url)}
                    className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-5 py-2 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
                  >
                    前往 GitHub 下载
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-4 text-xs text-on-surface-variant">
                {isIgnored ? (
                  <button
                    type="button"
                    onClick={() => void updater.clearIgnored()}
                    className="cursor-pointer transition-colors hover:text-on-surface"
                  >
                    恢复提醒
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      void updater.ignoreVersion(release.version);
                      onNotify(`已忽略 ${release.version}`);
                    }}
                    className="cursor-pointer transition-colors hover:text-on-surface"
                  >
                    忽略此版本
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void openExternalUrl(release.html_url)}
                  className="flex cursor-pointer items-center gap-0.5 transition-colors hover:text-on-surface"
                >
                  发行说明
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 已忽略版本恢复提醒 */}
        {snapshot?.ignored_version && !updateAvailable && (
          <div className="flex items-center justify-between gap-4">
            <span className="text-xs text-on-surface-variant/75">
              已忽略版本{" "}
              <span className="font-mono tabular-nums">
                {snapshot.ignored_version}
              </span>
            </span>
            <button
              type="button"
              onClick={() => {
                void updater.clearIgnored();
                onNotify("已恢复更新提醒");
              }}
              className="cursor-pointer text-xs text-on-surface-variant transition-colors hover:text-on-surface"
            >
              取消忽略
            </button>
          </div>
        )}
      </section>

      <div className="h-px bg-outline-variant/35" />

      {/* 外部链接：极简行，无冗余描述 */}
      <section className="flex flex-col gap-1">
        <button
          type="button"
          onClick={() => void openExternalUrl(COMPANION_LINKS.mihonViennaRepo)}
          className="group -mx-3 flex cursor-pointer items-center justify-between rounded-xl px-3 py-3 text-left transition-colors hover:bg-surface-container-low"
        >
          <span className="text-sm text-on-surface">Mihon Vienna 手机版</span>
          <span className="flex items-center gap-1.5 font-mono text-xs text-on-surface-variant transition-colors group-hover:text-on-surface">
            Kurashift/mihon-vienna
            <ArrowUpRight className="h-3.5 w-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => void openExternalUrl(repoUrl)}
          className="group -mx-3 flex cursor-pointer items-center justify-between rounded-xl px-3 py-3 text-left transition-colors hover:bg-surface-container-low"
        >
          <span className="text-sm text-on-surface">GitHub</span>
          <span className="flex items-center gap-1.5 font-mono text-xs text-on-surface-variant transition-colors group-hover:text-on-surface">
            Kurashift/Mienna-pc
            <ArrowUpRight className="h-3.5 w-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => void openExternalUrl(releasesUrl)}
          className="group -mx-3 flex cursor-pointer items-center justify-between rounded-xl px-3 py-3 text-left transition-colors hover:bg-surface-container-low"
        >
          <span className="text-sm text-on-surface">版本发布</span>
          <span className="flex items-center gap-1.5 text-xs text-on-surface-variant transition-colors group-hover:text-on-surface">
            Releases
            <ArrowUpRight className="h-3.5 w-3.5" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => void openExternalUrl(COMPANION_LINKS.miennaIssues)}
          className="group -mx-3 flex cursor-pointer items-center justify-between rounded-xl px-3 py-3 text-left transition-colors hover:bg-surface-container-low"
        >
          <span className="text-sm text-on-surface">反馈问题</span>
          <span className="flex items-center gap-1.5 text-xs text-on-surface-variant transition-colors group-hover:text-on-surface">
            Issues
            <ArrowUpRight className="h-3.5 w-3.5" />
          </span>
        </button>
      </section>

      <footer className="pt-2 text-[11px] tracking-wide text-on-surface-variant/45">
        MIT License
      </footer>
    </div>
  );
}
