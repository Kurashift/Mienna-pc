import { useEffect } from "react";
import { ArrowUpRight, Check, Download, FolderOpen, X } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { openExternalUrl, revealInExplorer } from "../api/client";
import type { AppUpdaterController } from "../hooks/useAppUpdater";
import { ReleaseNotesView } from "./ReleaseNotesView";

interface UpdateModalProps {
  updater: AppUpdaterController;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdateModal({ updater, onNotify, onClose }: UpdateModalProps) {
  const { snapshot, isBusy } = updater;
  const release = snapshot?.latest_release ?? null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isBusy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isBusy, onClose]);

  if (!snapshot || !release) return null;

  const download = snapshot.download;
  const progressRatio =
    download.status === "downloading" &&
    download.total_bytes &&
    download.total_bytes > 0
      ? Math.min(1, download.downloaded_bytes / download.total_bytes)
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="发现新版本"
        className="flex max-h-[82vh] w-full max-w-[520px] flex-col overflow-hidden rounded-2xl border border-outline-variant/45 bg-surface-container-high shadow-2xl"
      >
        {/* 紧凑顶栏：标题 + 版本胶囊 + 浏览器外链 + 非忙态关闭 */}
        <div className="flex items-center justify-between gap-3 px-6 pt-5 pb-3">
          <div className="flex items-center gap-2.5">
            <h3 className="text-base font-semibold text-on-surface">
              发现新版本
            </h3>
            <span className="rounded-full bg-secondary-container px-2.5 py-0.5 font-mono text-xs font-medium tabular-nums text-on-secondary-container">
              {release.version}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void openExternalUrl(release.html_url)}
              title="打开 GitHub 页面"
              aria-label="打开 GitHub 页面"
              className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
            >
              <ArrowUpRight className="h-4 w-4" />
            </button>
            {!isBusy && (
              <button
                type="button"
                onClick={onClose}
                title="关闭"
                aria-label="关闭"
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-surface-container-highest hover:text-on-surface"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* 正文区：无嵌套渲染 Markdown */}
        {release.body && (
          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-2">
            <ReleaseNotesView body={release.body} className="pb-3" />
          </div>
        )}

        <div className="h-px bg-outline-variant/35" />

        {/* 底栏固定操作区：下载中与空闲态原位切换 */}
        <div className="flex flex-col gap-3 px-6 py-4">
          {download.status === "downloading" && (
            <>
              <div className="flex flex-col gap-2">
                <div className="h-[3px] w-full overflow-hidden rounded-full bg-outline-variant/35">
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
                <div className="flex items-center justify-between text-xs tabular-nums text-on-surface-variant">
                  <span>
                    {formatBytes(download.downloaded_bytes)}
                    {download.total_bytes
                      ? ` / ${formatBytes(download.total_bytes)}`
                      : ""}
                    {progressRatio !== null
                      ? `  ${Math.round(progressRatio * 100)}%`
                      : ""}
                  </span>
                  {download.speed_bps > 0 && (
                    <span>{formatBytes(download.speed_bps)}/s</span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void updater.cancelDownload()}
                className="w-full cursor-pointer rounded-full border border-outline-variant/60 py-2 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
              >
                停止下载
              </button>
            </>
          )}

          {download.status === "verifying" && (
            <>
              <div className="flex flex-col gap-2">
                <div className="h-[3px] w-full overflow-hidden rounded-full bg-outline-variant/35">
                  <div className="h-full w-full animate-pulse bg-primary" />
                </div>
                <span className="text-xs text-on-surface-variant">
                  正在校验文件完整性…
                </span>
              </div>
              <button
                type="button"
                onClick={() => void updater.cancelDownload()}
                className="w-full cursor-pointer rounded-full border border-outline-variant/60 py-2 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest"
              >
                停止下载
              </button>
            </>
          )}

          {download.status === "error" && (
            <p className="text-xs text-error">{download.message}</p>
          )}

          {download.status === "ready" ? (
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => void updater.installNow()}
                className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-primary px-5 py-2 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
              >
                <Check className="h-3.5 w-3.5" />
                立即安装
              </button>
              {isTauri() && (
                <button
                  type="button"
                  onClick={() => void revealInExplorer(download.file_path)}
                  className="flex cursor-pointer items-center gap-1.5 rounded-full border border-outline-variant/50 px-4 py-2 text-xs text-on-surface-variant transition-colors hover:text-on-surface"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  定位文件
                </button>
              )}
            </div>
          ) : !isBusy ? (
            <div className="flex flex-col gap-2.5">
              {release.asset_url ? (
                <button
                  type="button"
                  onClick={() => void updater.startDownload()}
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-full bg-primary px-5 py-2.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
                >
                  <Download className="h-3.5 w-3.5" />
                  {download.status === "error" ? "重试下载" : "下载并安装"}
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
                  className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-full bg-primary px-5 py-2.5 text-xs font-medium text-on-primary transition-opacity hover:opacity-90"
                >
                  前往 GitHub 下载
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
              )}

              <div className="flex items-center justify-center gap-6 text-xs text-on-surface-variant">
                <button
                  type="button"
                  onClick={() => {
                    void updater.ignoreVersion(release.version);
                    onNotify(`已忽略 ${release.version}`);
                    onClose();
                  }}
                  className="cursor-pointer py-1 transition-colors hover:text-on-surface"
                >
                  忽略这版
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void updater.setAutoCheck(false);
                    onNotify("已关闭启动更新提示，可在设置 → 关于重新开启");
                    onClose();
                  }}
                  className="cursor-pointer py-1 transition-colors hover:text-on-surface"
                >
                  不再提示
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
