import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelUpdateDownload,
  checkForUpdates,
  fetchUpdaterState,
  installDownloadedUpdate,
  startUpdateDownload,
  updateUpdaterPrefs,
  type UpdaterSnapshot,
} from "../api/client";

export interface AppUpdaterController {
  snapshot: UpdaterSnapshot | null;
  checking: boolean;
  error: string | null;
  hasUnignoredUpdate: boolean;
  shouldShowBanner: boolean;
  checkNow: (opts?: { silent?: boolean }) => Promise<UpdaterSnapshot | null>;
  startDownload: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  installNow: () => Promise<void>;
  skipThisSession: () => void;
  ignoreVersion: (version: string) => Promise<void>;
  clearIgnored: () => Promise<void>;
  setAutoCheck: (enabled: boolean) => Promise<void>;
}

export function useAppUpdater(backendReady: boolean): AppUpdaterController {
  const [snapshot, setSnapshot] = useState<UpdaterSnapshot | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [skippedVersion, setSkippedVersion] = useState<string | null>(null);
  const autoCheckedRef = useRef(false);

  const checkNow = useCallback(async (opts?: { silent?: boolean }) => {
    setChecking(true);
    if (!opts?.silent) setError(null);
    try {
      const next = await checkForUpdates();
      setSnapshot(next);
      return next;
    } catch (err) {
      if (!opts?.silent) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return null;
    } finally {
      setChecking(false);
    }
  }, []);

  // 后端就绪后读取初始更新状态，并在开启自动检查时延后静默检测（不拖慢首屏）
  useEffect(() => {
    if (!backendReady) return;
    let cancelled = false;
    let timerId: number | undefined;

    void fetchUpdaterState()
      .then((initial) => {
        if (cancelled) return;
        setSnapshot(initial);
        if (initial.auto_check && !autoCheckedRef.current) {
          autoCheckedRef.current = true;
          timerId = window.setTimeout(() => {
            if (!cancelled) {
              void checkNow({ silent: true });
            }
          }, 2500);
        }
      })
      .catch(() => {
        // 静默忽略启动期读取异常
      });

    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [backendReady, checkNow]);

  // 仅在下载或校验进行中轮询状态（250ms），完成后立即停止
  const isDownloading =
    snapshot?.download.status === "downloading" ||
    snapshot?.download.status === "verifying";

  useEffect(() => {
    if (!isDownloading) return;
    const id = window.setInterval(() => {
      void fetchUpdaterState()
        .then((next) => setSnapshot(next))
        .catch(() => {});
    }, 250);
    return () => window.clearInterval(id);
  }, [isDownloading]);

  const startDownload = useCallback(async () => {
    setError(null);
    try {
      const next = await startUpdateDownload();
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const cancelDownload = useCallback(async () => {
    try {
      const next = await cancelUpdateDownload();
      setSnapshot(next);
    } catch {
      // 忽略取消异常
    }
  }, []);

  const installNow = useCallback(async () => {
    setError(null);
    try {
      await installDownloadedUpdate();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const skipThisSession = useCallback(() => {
    if (snapshot?.latest_release?.version) {
      setSkippedVersion(snapshot.latest_release.version);
    }
  }, [snapshot?.latest_release?.version]);

  const ignoreVersion = useCallback(async (version: string) => {
    setError(null);
    try {
      const next = await updateUpdaterPrefs({ ignored_version: version });
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const clearIgnored = useCallback(async () => {
    setError(null);
    try {
      const next = await updateUpdaterPrefs({ ignored_version: "" });
      setSnapshot(next);
      setSkippedVersion(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const setAutoCheck = useCallback(async (enabled: boolean) => {
    setError(null);
    try {
      const next = await updateUpdaterPrefs({ auto_check: enabled });
      setSnapshot(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const hasUnignoredUpdate = Boolean(
    snapshot?.update_available && !snapshot.is_ignored,
  );
  const latestVersion = snapshot?.latest_release?.version ?? null;
  const shouldShowBanner = Boolean(
    hasUnignoredUpdate &&
      latestVersion &&
      skippedVersion !== latestVersion,
  );

  return {
    snapshot,
    checking,
    error,
    hasUnignoredUpdate,
    shouldShowBanner,
    checkNow,
    startDownload,
    cancelDownload,
    installNow,
    skipThisSession,
    ignoreVersion,
    clearIgnored,
    setAutoCheck,
  };
}
