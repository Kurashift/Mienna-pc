import { useMemo } from "react";
import { ArrowUpRight, Check, Download, X } from "lucide-react";
import { openExternalUrl } from "../api/client";
import type { AppUpdaterController } from "../hooks/useAppUpdater";
import { extractReleasePreview } from "./ReleaseNotesView";

interface UpdateBannerProps {
  updater: AppUpdaterController;
  onNotify: (msg: string) => void;
  onOpenDetails: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdateBanner({
  updater,
  onNotify,
  onOpenDetails,
}: UpdateBannerProps) {
  const { snapshot, shouldShowBanner, isBusy } = updater;
  const release = snapshot?.latest_release;

  const previewText = useMemo(
    () => (release?.body ? extractReleasePreview(release.body) : ""),
    [release?.body],
  );

  if (!shouldShowBanner || !snapshot || !release) return null;

  const download = snapshot.download;
  const progressRatio =
    download.status === "downloading" &&
    download.total_bytes &&
    download.total_bytes > 0
      ? Math.min(1, download.downloaded_bytes / download.total_bytes)
      : null;

  return (
    <aside
      aria-label="版本更新"
      className="fixed right-6 bottom-6 z-40 flex w-[320px] flex-col gap-3.5 rounded-2xl border border-outline-variant/45 bg-surface-container-high/95 p-5 shadow-2xl backdrop-blur-md"
    >
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onOpenDetails}
          title="查看更新内容"
          className="flex cursor-pointer items-center gap-2 text-left transition-opacity hover:opacity-80"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-primary" />
          <span className="text-xs font-medium tracking-wide text-on-surface">
            发现新版本{" "}
            <span className="font-mono tabular-nums">{release.version}</span>
          </span>
        </button>

        {!isBusy && (
          <button
            type="button"
            onClick={updater.skipThisSession}
            title="暂不更新"
            aria-label="暂不更新"
            className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {previewText && download.status === "idle" && (
        <button
          type="button"
          onClick={onOpenDetails}
          className="cursor-pointer text-left transition-opacity hover:opacity-85"
        >
          <p className="line-clamp-3 whitespace-pre-line text-xs leading-relaxed text-on-surface-variant">
            {previewText}
          </p>
        </button>
      )}

      {download.status === "downloading" && (
        <div className="flex flex-col gap-2">
          <div className="h-[2px] w-full overflow-hidden rounded-full bg-outline-variant/40">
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
            </span>
            <button
              type="button"
              onClick={() => void updater.cancelDownload()}
              className="cursor-pointer transition-colors hover:text-on-surface"
            >
              停止下载
            </button>
          </div>
        </div>
      )}

      {download.status === "verifying" && (
        <div className="flex flex-col gap-2">
          <div className="h-[2px] w-full overflow-hidden rounded-full bg-outline-variant/40">
            <div className="h-full w-full animate-pulse bg-primary" />
          </div>
          <span className="text-[11px] text-on-surface-variant">
            校验中…
          </span>
        </div>
      )}

      {download.status === "error" && (
        <p className="text-xs text-error">{download.message}</p>
      )}

      {download.status === "ready" ? (
        <div className="flex items-center justify-between gap-3 pt-0.5">
          <button
            type="button"
            onClick={() => void updater.installNow()}
            className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
          >
            <Check className="h-3.5 w-3.5" />
            立即安装
          </button>
          <button
            type="button"
            onClick={updater.skipThisSession}
            className="cursor-pointer text-xs text-on-surface-variant transition-colors hover:text-on-surface"
          >
            稍后
          </button>
        </div>
      ) : isBusy ? null : (
        <div className="flex items-center justify-between gap-3 pt-0.5">
          {release.asset_url ? (
            <button
              type="button"
              onClick={() => void updater.startDownload()}
              className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" />
              {download.status === "error" ? "重试" : "更新"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void openExternalUrl(release.html_url)}
              className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
            >
              前往下载
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          )}

          <div className="flex items-center gap-3 text-xs text-on-surface-variant">
            <button
              type="button"
              onClick={() => {
                void updater.ignoreVersion(release.version);
                onNotify(`已忽略 ${release.version}`);
              }}
              className="cursor-pointer transition-colors hover:text-on-surface"
            >
              忽略这版
            </button>
            <button
              type="button"
              onClick={() => {
                void updater.setAutoCheck(false);
                onNotify("已关闭启动更新提示，可在设置 → 关于重新开启");
              }}
              className="cursor-pointer transition-colors hover:text-on-surface"
            >
              不再提示
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
