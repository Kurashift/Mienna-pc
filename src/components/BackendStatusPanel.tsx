import { RefreshCw } from "lucide-react";
import type { HealthCheckResult } from "../api/client";

export type HealthState =
  | { status: "loading" }
  | { status: "ok"; result: HealthCheckResult }
  | { status: "error"; message: string };

interface BackendStatusPanelProps {
  health: HealthState;
  onRefresh: () => void;
}

function StatusRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-4 border-b border-outline-variant/40 py-2.5 last:border-b-0">
      <span className="shrink-0 text-xs text-on-surface-variant">{label}</span>
      <span
        className={`truncate text-right text-xs text-on-surface select-text ${
          mono ? "font-mono" : ""
        }`}
        title={value}
      >
        {value}
      </span>
    </div>
  );
}

export function BackendStatusPanel({
  health,
  onRefresh,
}: BackendStatusPanelProps) {
  const isLoading = health.status === "loading";
  const isOk = health.status === "ok";

  return (
    <section className="w-full max-w-xl rounded-2xl border border-outline-variant/60 bg-surface-container-low p-5">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2.5">
          <span
            className={`h-2.5 w-2.5 rounded-full ${
              isOk
                ? "bg-tertiary"
                : isLoading
                  ? "animate-pulse bg-primary"
                  : "bg-error"
            }`}
          />
          <h2 className="text-sm font-medium text-on-surface">本地引擎连接</h2>
          {isOk && (
            <span className="rounded-full bg-surface-container-highest px-2 py-0.5 text-[11px] font-medium text-tertiary">
              {health.result.latencyMs} ms
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          className="flex cursor-pointer items-center gap-1.5 rounded-full bg-surface-container-high px-3 py-1.5 text-xs font-medium text-on-surface transition-colors hover:bg-surface-container-highest disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
          重测
        </button>
      </div>

      {health.status === "loading" && (
        <div className="py-6 text-center text-xs text-on-surface-variant">
          正在连接本地 Axum 服务…
        </div>
      )}

      {health.status === "error" && (
        <div className="rounded-xl bg-error-container/60 px-4 py-3 text-xs text-on-error-container select-text">
          健康检查失败：{health.message}
        </div>
      )}

      {health.status === "ok" && (
        <div>
          <StatusRow
            label="运行环境"
            value={health.result.runtime === "tauri" ? "Tauri 桌面容器" : "Web 调试模式"}
          />
          <StatusRow
            label="服务版本"
            value={`${health.result.data.service} v${health.result.data.version}`}
            mono
          />
          <StatusRow
            label="本地 API"
            value={health.result.apiBaseUrl}
            mono
          />
          <StatusRow
            label="SQLite 日志模式"
            value={health.result.data.database.journal_mode.toUpperCase()}
            mono
          />
          <StatusRow
            label="外键约束 / Schema"
            value={`${health.result.data.database.foreign_keys ? "ON" : "OFF"} · v${health.result.data.database.schema_version}`}
            mono
          />
          <StatusRow
            label="数据库文件"
            value={health.result.data.database.path}
            mono
          />
        </div>
      )}
    </section>
  );
}
