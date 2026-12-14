import { invoke, isTauri } from "@tauri-apps/api/core";

export interface ApiInfo {
  base_url: string;
  port: number;
  data_dir: string;
  db_path: string;
}

export interface DatabaseHealth {
  connected: boolean;
  journal_mode: string;
  foreign_keys: boolean;
  schema_version: number;
  path: string;
}

export interface HealthResponse {
  status: string;
  service: string;
  version: string;
  uptime_ms: number;
  api_base_url: string;
  database: DatabaseHealth;
}

export interface HealthCheckResult {
  runtime: "tauri" | "web";
  apiBaseUrl: string;
  latencyMs: number;
  data: HealthResponse;
  apiInfo?: ApiInfo;
}

const DEFAULT_WEB_API_BASE = "http://127.0.0.1:14210";

let cachedApiInfo: ApiInfo | null = null;

function resolveFallbackBaseUrl(): string {
  const envUrl = import.meta.env.VITE_API_BASE_URL as string | undefined;
  return (envUrl && envUrl.trim().replace(/\/+$/, "")) || DEFAULT_WEB_API_BASE;
}

export async function resolveApiEndpoint(): Promise<{
  runtime: "tauri" | "web";
  baseUrl: string;
  apiInfo?: ApiInfo;
}> {
  if (isTauri()) {
    if (!cachedApiInfo) {
      cachedApiInfo = await invoke<ApiInfo>("get_api_info");
    }
    return {
      runtime: "tauri",
      baseUrl: cachedApiInfo.base_url.replace(/\/+$/, ""),
      apiInfo: cachedApiInfo,
    };
  }

  return {
    runtime: "web",
    baseUrl: resolveFallbackBaseUrl(),
  };
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthCheckResult> {
  const endpoint = await resolveApiEndpoint();
  const startedAt = performance.now();

  const response = await fetch(`${endpoint.baseUrl}/api/v1/health`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
  }

  const data = (await response.json()) as HealthResponse;
  const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));

  return {
    runtime: endpoint.runtime,
    apiBaseUrl: endpoint.baseUrl,
    latencyMs,
    data,
    apiInfo: endpoint.apiInfo,
  };
}
