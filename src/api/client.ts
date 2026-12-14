import { invoke, isTauri } from "@tauri-apps/api/core";
import type { PageDimension, ReadingMode } from "../reader/smartSpread";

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

export interface LibraryRootItem {
  id: number;
  path: string;
  name: string;
  watch_enabled: boolean;
  last_scan_at: number | null;
  work_count: number;
  chapter_count: number;
}

export interface ScanReport {
  root_id: number;
  works_total: number;
  chapters_total: number;
  chapters_added: number;
  chapters_reclaimed: number;
  chapters_removed: number;
  duration_ms: number;
}

export interface ScanStatus {
  scanning: boolean;
  current_root_id: number | null;
  last_report: ScanReport | null;
  last_error: string | null;
}

export type ReadStatusFilter = "all" | "unread" | "reading" | "read";
export type WorkSort =
  | "updated_desc"
  | "recent_read_desc"
  | "title_asc"
  | "chapters_desc";

export interface WorksQueryParams {
  q?: string;
  status?: ReadStatusFilter;
  favorite_only?: boolean;
  root_id?: number;
  artist?: string;
  sort?: WorkSort;
  limit?: number;
  offset?: number;
}

export interface FilterCounts {
  all: number;
  unread: number;
  reading: number;
  read: number;
  favorite: number;
}

export interface WorkSummary {
  id: number;
  sync_uid: string;
  root_id: number;
  rel_path: string;
  is_single_chapter: boolean;
  original_title: string;
  translated_title: string | null;
  display_title: string;
  artist: string | null;
  circle: string | null;
  rating: number | null;
  favorite: boolean;
  reading_mode: ReadingMode;
  spread_offset: number;
  chapter_count: number;
  read_chapter_count: number;
  unread_count: number;
  read_status: "unread" | "reading" | "read";
  last_read_at: number | null;
  first_chapter_id: number;
  resume_chapter_id: number;
  cover_version: number;
  updated_at: number;
}

export interface WorksListResponse {
  items: WorkSummary[];
  total: number;
  counts: FilterCounts;
}

export interface ChapterItem {
  id: number;
  sync_uid: string;
  work_id: number;
  root_id: number;
  work_title: string;
  rel_path: string;
  source_type: string;
  original_title: string;
  translated_title: string | null;
  display_title: string;
  page_count: number;
  read_page: number;
  is_read: boolean;
  last_read_at: number | null;
  file_size: number;
  file_mtime: number;
  updated_at: number;
}

export interface WorkDetailResponse {
  work: WorkSummary;
  root_path: string;
  chapters: ChapterItem[];
}

export interface ChaptersListResponse {
  items: ChapterItem[];
  total: number;
  counts: FilterCounts;
}

export interface AuthorGroupItem {
  name: string;
  work_count: number;
  chapter_count: number;
  unread_count: number;
  cover_work_id: number;
  cover_version: number;
}

export interface TreeFolderNode {
  name: string;
  rel_path: string;
  chapter_count: number;
  work_id: number | null;
  cover_chapter_id: number | null;
}

export interface DirectoryTreeResponse {
  root_id: number;
  root_name: string;
  prefix: string;
  folders: TreeFolderNode[];
  chapters: ChapterItem[];
}

export interface ChapterPagesResponse {
  chapter: ChapterItem;
  work_reading_mode: ReadingMode;
  work_spread_offset: number;
  work_favorite: boolean;
  pages: PageDimension[];
}

export interface RandomPickRequest {
  q?: string;
  status?: ReadStatusFilter;
  favorite_only?: boolean;
  root_id?: number;
  artist?: string;
  work_id?: number;
  exclude_work_id?: number;
  exclude_chapter_id?: number;
}

export interface RandomPickResponse {
  work_id: number;
  chapter_id: number;
  work_title: string;
  chapter_title: string;
  read_page: number;
  page_count: number;
  cooldown_reset: boolean;
  candidate_works: number;
}

const DEFAULT_WEB_API_BASE = "http://127.0.0.1:14210";

let cachedApiInfo: ApiInfo | null = null;
let cachedBaseUrl: string | null = null;

function resolveFallbackBaseUrl(): string {
  const envUrl = import.meta.env.VITE_API_BASE_URL as string | undefined;
  return (envUrl && envUrl.trim().replace(/\/+$/, "")) || DEFAULT_WEB_API_BASE;
}

export function getCachedBaseUrl(): string {
  return cachedBaseUrl ?? resolveFallbackBaseUrl();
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
    const baseUrl = cachedApiInfo.base_url.replace(/\/+$/, "");
    cachedBaseUrl = baseUrl;
    return {
      runtime: "tauri",
      baseUrl,
      apiInfo: cachedApiInfo,
    };
  }

  const baseUrl = resolveFallbackBaseUrl();
  cachedBaseUrl = baseUrl;
  return {
    runtime: "web",
    baseUrl,
  };
}

async function apiRequest<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const { baseUrl } = await resolveApiEndpoint();
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });

  if (!response.ok) {
    let msg = `HTTP ${response.status} ${response.statusText}`.trim();
    try {
      const errJson = (await response.json()) as { message?: string };
      if (errJson.message) msg = errJson.message;
    } catch {
      // 忽略非 JSON 错误体
    }
    throw new Error(msg);
  }

  return (await response.json()) as T;
}

function buildWorksQueryString(params: WorksQueryParams): string {
  const qs = new URLSearchParams();
  if (params.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params.status && params.status !== "all") qs.set("status", params.status);
  if (params.favorite_only) qs.set("favorite_only", "true");
  if (params.root_id !== undefined) qs.set("root_id", String(params.root_id));
  if (params.artist) qs.set("artist", params.artist);
  if (params.sort) qs.set("sort", params.sort);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.offset !== undefined) qs.set("offset", String(params.offset));
  const str = qs.toString();
  return str ? `?${str}` : "";
}

// ============================================================
// Health
// ============================================================

export async function fetchHealth(
  signal?: AbortSignal,
): Promise<HealthCheckResult> {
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

// ============================================================
// Roots & Scanner
// ============================================================

export function fetchRoots(): Promise<LibraryRootItem[]> {
  return apiRequest<LibraryRootItem[]>("/api/v1/roots");
}

export function createRoot(payload: {
  path: string;
  name?: string;
  watch_enabled?: boolean;
  scan_immediately?: boolean;
}): Promise<{ root: LibraryRootItem; scan_report: ScanReport | null }> {
  return apiRequest("/api/v1/roots", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updateRoot(
  rootId: number,
  payload: { name?: string; watch_enabled?: boolean },
): Promise<LibraryRootItem> {
  return apiRequest(`/api/v1/roots/${rootId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function deleteRoot(rootId: number): Promise<{ deleted: boolean }> {
  return apiRequest(`/api/v1/roots/${rootId}`, {
    method: "DELETE",
  });
}

export function triggerScan(
  rootId?: number,
): Promise<{ reports: ScanReport[] }> {
  return apiRequest("/api/v1/roots/scan", {
    method: "POST",
    body: JSON.stringify(rootId !== undefined ? { root_id: rootId } : {}),
  });
}

export function fetchScanStatus(): Promise<ScanStatus> {
  return apiRequest("/api/v1/scan/status");
}

// ============================================================
// Library Views
// ============================================================

export function fetchWorks(
  params: WorksQueryParams = {},
): Promise<WorksListResponse> {
  return apiRequest(`/api/v1/works${buildWorksQueryString(params)}`);
}

export function fetchWorkDetail(workId: number): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}`);
}

export function patchWork(
  workId: number,
  patch: {
    favorite?: boolean;
    reading_mode?: ReadingMode;
    spread_offset?: number;
    translated_title?: string;
  },
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function fetchChaptersFlat(
  params: WorksQueryParams = {},
): Promise<ChaptersListResponse> {
  return apiRequest(`/api/v1/chapters${buildWorksQueryString(params)}`);
}

export function fetchAuthors(): Promise<AuthorGroupItem[]> {
  return apiRequest("/api/v1/authors");
}

export function fetchHistory(limit = 100): Promise<ChapterItem[]> {
  return apiRequest(`/api/v1/history?limit=${limit}`);
}

export function fetchDirectoryTree(
  rootId: number,
  prefix = "",
): Promise<DirectoryTreeResponse> {
  const qs = new URLSearchParams({ root_id: String(rootId), prefix });
  return apiRequest(`/api/v1/tree?${qs.toString()}`);
}

// ============================================================
// Reader, Covers & Random
// ============================================================

export function fetchChapterPages(
  chapterId: number,
): Promise<ChapterPagesResponse> {
  return apiRequest(`/api/v1/chapters/${chapterId}/pages`);
}

export function updateChapterProgress(
  chapterId: number,
  readPage: number,
  isRead?: boolean,
): Promise<ChapterItem> {
  return apiRequest(`/api/v1/chapters/${chapterId}/progress`, {
    method: "POST",
    body: JSON.stringify({
      read_page: readPage,
      ...(isRead !== undefined ? { is_read: isRead } : {}),
    }),
  });
}

export function setChapterPageAsCover(
  chapterId: number,
  pageIndex: number,
  target: "work" | "chapter",
): Promise<{ target: string; updated_at: number }> {
  return apiRequest(`/api/v1/chapters/${chapterId}/cover`, {
    method: "POST",
    body: JSON.stringify({ page_index: pageIndex, target }),
  });
}

export function pickRandomChapter(
  req: RandomPickRequest = {},
): Promise<RandomPickResponse> {
  return apiRequest("/api/v1/random/pick", {
    method: "POST",
    body: JSON.stringify(req),
  });
}

export function workCoverUrl(workId: number, version?: number): string {
  const base = getCachedBaseUrl();
  return `${base}/api/v1/covers/works/${workId}${version ? `?v=${version}` : ""}`;
}

export function chapterCoverUrl(chapterId: number, version?: number): string {
  const base = getCachedBaseUrl();
  return `${base}/api/v1/covers/chapters/${chapterId}${version ? `?v=${version}` : ""}`;
}

export function chapterPageUrl(
  chapterId: number,
  pageIndex: number,
  thumb = false,
): string {
  const base = getCachedBaseUrl();
  return `${base}/api/v1/chapters/${chapterId}/pages/${pageIndex}${thumb ? "?thumb=1" : ""}`;
}

// ============================================================
// Tauri 原生桌面操作
// ============================================================

export async function pickFolderDialog(): Promise<string | null> {
  if (!isTauri()) {
    return null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: true,
    multiple: false,
    title: "选择漫画 / 本子书库目录",
  });
  return typeof selected === "string" ? selected : null;
}

export async function exportChapterPageWithDialog(
  chapterId: number,
  pageIndex: number,
  suggestedName: string,
): Promise<boolean> {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const dest = await save({
      defaultPath: suggestedName,
      title: "导出原图",
    });
    if (!dest) return false;
    await invoke("export_chapter_page", {
      chapterId,
      pageIndex,
      destPath: dest,
    });
    return true;
  }

  // Web 调试模式回退浏览器下载
  const url = chapterPageUrl(chapterId, pageIndex, false);
  const res = await fetch(url);
  if (!res.ok) throw new Error("拉取原图失败");
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objUrl;
  a.download = suggestedName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objUrl);
  return true;
}

export async function revealInExplorer(path: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("reveal_in_explorer", { path });
}

export async function toggleAppFullscreen(): Promise<boolean> {
  if (isTauri()) {
    return invoke<boolean>("toggle_fullscreen");
  }
  if (!document.fullscreenElement) {
    await document.documentElement.requestFullscreen();
    return true;
  }
  await document.exitFullscreen();
  return false;
}
