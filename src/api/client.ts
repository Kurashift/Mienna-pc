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
  nested_under_root_id: number | null;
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
  last_completed_at?: number | null;
  last_error: string | null;
}

export type ReadStatusFilter = "all" | "remaining" | "in_progress" | "finished";
export type MarkFilterMode = "none" | "good_doujin" | "flagged";
export type SortDirection = "asc" | "desc";
export type ChapterSortMode = "alphabet" | "import_date" | "custom";
export type ChapterDisplayMode =
  | "original_only"
  | "translated_only"
  | "translated_and_original"
  | "chapter_number";
export type WorkSort =
  | "updated"
  | "last_opened"
  | "last_read"
  | "finished_at"
  | "good_doujin_at"
  | "flagged_at"
  | "title"
  | "chapters";

export type RandomPoolKind = "filtered" | "good_doujin" | "in_work";

export type TagNamespace = "artist" | "circle" | "parody" | "genre" | "custom";

export interface TagItem {
  id: number;
  namespace: TagNamespace;
  name: string;
  work_count: number;
  source?: "auto" | "manual";
}

export interface CollectionItem {
  id: number;
  sync_uid: string;
  name: string;
  sort_order: number;
  work_count: number;
}

export interface WorksQueryParams {
  q?: string;
  status?: ReadStatusFilter;
  mark_mode?: MarkFilterMode;
  favorite_only?: boolean;
  root_id?: number;
  artist?: string;
  tag_id?: number;
  collection_id?: number;
  personal_list_id?: number;
  min_rating?: number;
  sort?: WorkSort;
  sort_dir?: SortDirection;
  limit?: number;
  offset?: number;
}

export interface FilterCounts {
  all: number;
  remaining: number;
  in_progress: number;
  finished: number;
  good_doujin: number;
  flagged: number;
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
  chapter_sort_mode: ChapterSortMode;
  chapter_sort_dir: SortDirection;
  chapter_display_mode: ChapterDisplayMode;
  chapter_count: number;
  read_chapter_count: number;
  unread_count: number;
  good_doujin_count: number;
  flagged_count: number;
  read_status: "unread" | "in_progress" | "finished";
  last_read_at: number | null;
  last_opened_at: number | null;
  finished_at: number | null;
  good_doujin_at: number | null;
  flagged_at: number | null;
  hidden_at: number | null;
  first_chapter_id: number;
  resume_chapter_id: number;
  cover_version: number;
  date_added: number;
  updated_at: number;
  matched_chapter_title?: string | null;
}

export interface ChapterPersonalListBadge {
  id: number;
  name: string;
  color_key: PersonalListColorKey;
  icon_key: PersonalListIconKey;
}

export interface WorksListResponse {
  items: WorkSummary[];
  total: number;
  counts: FilterCounts;
  latest_opened_work_id: number | null;
}

export interface HiddenWorkItem {
  id: number;
  root_id: number;
  root_name: string;
  rel_path: string;
  display_title: string;
  chapter_count: number;
  hidden_at: number;
}

export interface ChapterItem {
  id: number;
  sync_uid: string;
  work_id: number;
  root_id: number;
  work_title: string;
  rel_path: string;
  folder_id?: number | null;
  folder_rel_path?: string | null;
  folder_display_title?: string | null;
  source_type: string;
  original_title: string;
  translated_title: string | null;
  display_title: string;
  page_count: number;
  read_page: number;
  is_read: boolean;
  last_read_at: number | null;
  marked_read_at: number | null;
  last_opened_at: number | null;
  is_good_doujin: boolean;
  good_doujin_at: number | null;
  is_flagged: boolean;
  flagged_at: number | null;
  file_size: number;
  file_mtime: number;
  updated_at: number;
  cover_version: number;
  custom_order: number;
  personal_lists: ChapterPersonalListBadge[];
}

export interface ChapterFolderItem {
  id: number;
  sync_uid: string;
  work_id: number;
  rel_path: string;
  original_title: string;
  translated_title: string | null;
  display_title: string;
  cover_version: number;
  custom_order: number;
  episode_count: number;
  read_episode_count: number;
  unread_episode_count: number;
  in_progress_episode_count: number;
  good_doujin_count: number;
  flagged_count: number;
  first_chapter_id: number;
  resume_chapter_id: number;
  latest_mtime: number;
  last_read_at: number | null;
  last_opened_at: number | null;
  personal_lists: ChapterPersonalListBadge[];
}

export interface ReorderWorkEntry {
  kind: "chapter" | "folder";
  id: number;
}

export interface WorkDetailResponse {
  work: WorkSummary;
  root_path: string;
  chapters: ChapterItem[];
  folders?: ChapterFolderItem[];
  tags: TagItem[];
  collection_ids: number[];
  work_personal_lists: ChapterPersonalListBadge[];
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
  in_personal_lists: boolean;
  can_delete_pages: boolean;
  work_chapters: ChapterItem[];
  pages: PageDimension[];
}

export interface DeleteChapterPagesResponse {
  chapter: ChapterItem;
  pages: PageDimension[];
  can_delete_pages: boolean;
  deleted_count: number;
}

export interface RandomPickRequest {
  pool?: RandomPoolKind;
  q?: string;
  status?: ReadStatusFilter;
  mark_mode?: MarkFilterMode;
  favorite_only?: boolean;
  root_id?: number;
  artist?: string;
  tag_id?: number;
  collection_id?: number;
  personal_list_id?: number;
  min_rating?: number;
  work_id?: number;
  anchor_work_id?: number;
  exclude_work_id?: number;
  exclude_chapter_id?: number;
}

export interface RandomPickResponse {
  pool: RandomPoolKind;
  work_id: number;
  chapter_id: number;
  work_title: string;
  chapter_title: string;
  read_page: number;
  page_count: number;
  is_read?: boolean;
  cooldown_reset: boolean;
  candidate_works: number;
}

export interface TrashResponse {
  journal_id: number;
  trashed_path: string;
  removed_chapters: number;
}

export interface TranslationImportReport {
  total_rows: number;
  matched_works: number;
  matched_folders?: number;
  matched_chapters: number;
  skipped_empty: number;
  skipped_reference: number;
  unmatched: number;
}

export type FolderImportStrategy = "keep_dir" | "pack_cbz";

export interface ImportPathsResponse {
  journal_id: number;
  imported_count: number;
  imported_paths: string[];
  trashed_sources: number;
  scan_report: ScanReport;
}

export interface DuplicateChapterCandidate {
  chapter: ChapterItem;
  work_favorite: boolean;
  work_rating: number | null;
  content_hash: string | null;
}

export interface DuplicateGroup {
  group_key: string;
  match_type: "exact_hash" | "similar_title";
  items: DuplicateChapterCandidate[];
}

export interface OpJournalEntry {
  id: number;
  op_type: string;
  payload_json: string;
  status: string;
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

export interface LanStatusResponse {
  enabled: boolean;
  running: boolean;
  port: number;
  token: string;
  device_name: string;
  primary_ip: string;
  candidate_urls: string[];
  pair_uri: string;
  qr_svg: string;
  last_error: string | null;
}

export interface SyncClientItem {
  client_id: string;
  device_name: string;
  last_sync_at: number | null;
  created_at: number;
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

export type LibrarySourceMode = "local" | "remote";

export interface PhonePeerConfig {
  baseUrl: string;
  token: string;
  deviceName: string;
}

const SOURCE_MODE_KEY = "mienna.library.sourceMode";
const PHONE_PEER_KEY = "mienna.library.phonePeer";
const COMPANION_KNOWN_KEY = "mienna.companion.known";

export type LanFirewallHealthStatus =
  | "allowed"
  | "missing_allow_rule"
  | "blocked_by_rule"
  | "unknown"
  | "not_applicable";

export interface LanFirewallStatus {
  status: LanFirewallHealthStatus;
  needs_action: boolean;
  network_profile: string | null;
  interface_alias: string | null;
  exe_path: string | null;
  port: number;
  summary: string | null;
}

export interface LanFirewallAllowResult {
  cancelled: boolean;
  status: LanFirewallStatus;
}

export type PhonePeerFailureKind =
  | "timeout"
  | "unauthorized"
  | "forbidden"
  | "network"
  | "server";

export interface PhonePeerProbeResult {
  online: boolean;
  deviceName?: string;
  workCount?: number;
  failureKind?: PhonePeerFailureKind;
  error?: string;
}

const sourceListeners = new Set<() => void>();
let lastPhoneOnlineState: boolean | null = null;
const phoneReachabilityListeners = new Set<(online: boolean) => void>();

export function subscribeLibrarySource(listener: () => void): () => void {
  sourceListeners.add(listener);
  return () => {
    sourceListeners.delete(listener);
  };
}

export function subscribePhoneReachability(
  listener: (online: boolean) => void,
): () => void {
  phoneReachabilityListeners.add(listener);
  return () => {
    phoneReachabilityListeners.delete(listener);
  };
}

export function getLastKnownPhoneOnline(): boolean {
  return Boolean(lastPhoneOnlineState) && isPhonePeerConfigured();
}

export function setPhoneOnlineState(online: boolean) {
  const effective = online && isPhonePeerConfigured();
  if (lastPhoneOnlineState === effective) return;
  lastPhoneOnlineState = effective;
  phoneReachabilityListeners.forEach((fn) => {
    try {
      fn(effective);
    } catch {
      // ignore
    }
  });
}

function notifyLibrarySourceChanged() {
  sourceListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore
    }
  });
}

export function hasKnownCompanionApp(): boolean {
  try {
    if (localStorage.getItem(COMPANION_KNOWN_KEY) === "1") {
      return true;
    }
  } catch {
    // ignore
  }
  return isPhonePeerConfigured();
}

export function markCompanionAppKnown() {
  try {
    localStorage.setItem(COMPANION_KNOWN_KEY, "1");
  } catch {
    // ignore
  }
}

export function loadPhonePeerConfig(): PhonePeerConfig {
  try {
    const raw = localStorage.getItem(PHONE_PEER_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<PhonePeerConfig>;
      return {
        baseUrl: (parsed.baseUrl ?? "").trim().replace(/\/+$/, ""),
        token: (parsed.token ?? "").trim(),
        deviceName: (parsed.deviceName ?? "").trim(),
      };
    }
  } catch {
    // ignore
  }
  return { baseUrl: "", token: "", deviceName: "" };
}

export function savePhonePeerConfig(cfg: PhonePeerConfig) {
  const clean: PhonePeerConfig = {
    baseUrl: cfg.baseUrl.trim().replace(/\/+$/, ""),
    token: cfg.token.trim(),
    deviceName: cfg.deviceName.trim(),
  };
  try {
    localStorage.setItem(PHONE_PEER_KEY, JSON.stringify(clean));
  } catch {
    // ignore
  }
  if (!clean.baseUrl || !clean.token) {
    setPhoneOnlineState(false);
    setLibrarySourceMode("local");
  } else {
    markCompanionAppKnown();
    notifyLibrarySourceChanged();
  }
}

export function clearPhonePeerConfig() {
  if (isPhonePeerConfigured()) {
    markCompanionAppKnown();
  }
  try {
    localStorage.removeItem(PHONE_PEER_KEY);
  } catch {
    // ignore
  }
  setPhoneOnlineState(false);
  setLibrarySourceMode("local");
}

export function isPhonePeerConfigured(): boolean {
  const cfg = loadPhonePeerConfig();
  return Boolean(cfg.baseUrl && cfg.token);
}

export function getLibrarySourceMode(): LibrarySourceMode {
  try {
    const mode = localStorage.getItem(SOURCE_MODE_KEY);
    if (mode === "remote" && isPhonePeerConfigured()) {
      return "remote";
    }
  } catch {
    // ignore
  }
  return "local";
}

export function setLibrarySourceMode(mode: LibrarySourceMode) {
  const effective: LibrarySourceMode =
    mode === "remote" && isPhonePeerConfigured() ? "remote" : "local";
  try {
    localStorage.setItem(SOURCE_MODE_KEY, effective);
  } catch {
    // ignore
  }
  notifyLibrarySourceChanged();
}

export function parsePhonePairUri(raw: string): PhonePeerConfig | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const normalized = trimmed.replace(/^mienna-phone:\/\//i, "http://");
    const u = new URL(normalized);
    if (u.hostname.toLowerCase() !== "pair") return null;
    const host = u.searchParams.get("host")?.trim();
    const token = u.searchParams.get("token")?.trim();
    if (!host || !token) return null;
    const port = u.searchParams.get("port")?.trim() || "14281";
    const name = u.searchParams.get("name")?.trim() || "Mihon Vienna";
    return {
      baseUrl: `http://${host}:${port}`,
      token,
      deviceName: name,
    };
  } catch {
    return null;
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

class PhonePeerError extends Error {
  readonly failureKind: PhonePeerFailureKind;

  constructor(failureKind: PhonePeerFailureKind, message: string) {
    super(message);
    this.name = "PhonePeerError";
    this.failureKind = failureKind;
  }
}

export async function verifyPhonePeer(
  baseUrl: string,
  token: string,
  timeoutMs = 4000,
): Promise<{ deviceName: string; workCount: number }> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const cleanToken = token.trim();
  if (!cleanBase || !cleanToken) {
    throw new PhonePeerError("network", "请填写手机共享地址与配对密钥");
  }
  let healthRes: Response;
  try {
    healthRes = await fetchWithTimeout(
      `${cleanBase}/api/v1/health`,
      undefined,
      timeoutMs,
    );
  } catch (err) {
    setPhoneOnlineState(false);
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new PhonePeerError(
        "timeout",
        "连接超时，请确认手机已开启局域网共享且处于同一 Wi-Fi",
      );
    }
    throw new PhonePeerError("network", "无法连接手机，请确认手机已开启局域网共享且在同一 Wi-Fi");
  }
  if (!healthRes.ok) {
    setPhoneOnlineState(false);
    if (healthRes.status === 403) {
      throw new PhonePeerError("forbidden", "手机拒绝了该网络来源，请确认在同一局域网且未走代理");
    }
    throw new PhonePeerError("server", `连接手机失败（HTTP ${healthRes.status}）`);
  }
  const healthJson = (await healthRes.json()) as { device_name?: string };
  let rootsRes: Response;
  try {
    rootsRes = await fetchWithTimeout(
      `${cleanBase}/api/v1/roots`,
      { headers: { Authorization: `Bearer ${cleanToken}` } },
      timeoutMs,
    );
  } catch (err) {
    setPhoneOnlineState(false);
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new PhonePeerError("timeout", "读取手机书库超时，请确认网络稳定后重试");
    }
    throw new PhonePeerError("network", "读取手机书库失败，请确认手机共享未关闭");
  }
  if (rootsRes.status === 401) {
    setPhoneOnlineState(false);
    throw new PhonePeerError("unauthorized", "手机配对密钥已失效，请重新复制手机配对码连接");
  }
  if (rootsRes.status === 403) {
    setPhoneOnlineState(false);
    throw new PhonePeerError("forbidden", "手机拒绝了该网络来源，请确认在同一局域网且未走代理");
  }
  if (!rootsRes.ok) {
    setPhoneOnlineState(false);
    throw new PhonePeerError("server", `手机共享接口异常（HTTP ${rootsRes.status}）`);
  }
  const rootsJson = (await rootsRes.json()) as Array<{ work_count?: number }>;
  const deviceName = healthJson.device_name || "Mihon Vienna";
  const workCount = rootsJson[0]?.work_count ?? 0;
  markCompanionAppKnown();
  setPhoneOnlineState(true);
  return { deviceName, workCount };
}

/** 轻量静默探活当前已配对手机（2.5 秒超时，不抛异常）。 */
export async function probePhonePeer(
  baseUrl?: string,
  token?: string,
  timeoutMs = 2500,
): Promise<PhonePeerProbeResult> {
  const cfg = loadPhonePeerConfig();
  const targetUrl = (baseUrl ?? cfg.baseUrl).trim().replace(/\/+$/, "");
  const targetToken = (token ?? cfg.token).trim();
  if (!targetUrl || !targetToken) {
    setPhoneOnlineState(false);
    return { online: false };
  }
  try {
    const res = await verifyPhonePeer(targetUrl, targetToken, timeoutMs);
    return {
      online: true,
      deviceName: res.deviceName,
      workCount: res.workCount,
    };
  } catch (err) {
    setPhoneOnlineState(false);
    return {
      online: false,
      failureKind: err instanceof PhonePeerError ? err.failureKind : "network",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isLocalOnlyApiPath(path: string, method?: string): boolean {
  if (
    path.startsWith("/api/v1/lan/") ||
    path.startsWith("/api/v1/backup/") ||
    path.startsWith("/api/v1/sync/") ||
    path.startsWith("/api/v1/transfer/") ||
    path.startsWith("/api/v1/ops/") ||
    path.startsWith("/api/v1/roots/scan") ||
    path.startsWith("/api/v1/translations/") ||
    path.startsWith("/api/v1/updater/")
  ) {
    return true;
  }
  if (path.startsWith("/api/v1/roots") && method && method !== "GET") {
    return true;
  }
  return false;
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const useRemote =
    getLibrarySourceMode() === "remote" &&
    !isLocalOnlyApiPath(path, init?.method);
  const peer = useRemote ? loadPhonePeerConfig() : null;
  const baseUrl = useRemote && peer?.baseUrl
    ? peer.baseUrl
    : (await resolveApiEndpoint()).baseUrl;

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(useRemote && peer?.token
          ? { Authorization: `Bearer ${peer.token}` }
          : {}),
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    // 主动取消请求时原样放行，不伪造网络报错
    if (init?.signal?.aborted) {
      throw err;
    }
    if (useRemote) {
      setPhoneOnlineState(false);
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error("连接手机超时，请确认手机端已开启共享且处于同一 Wi-Fi");
      }
      throw new Error("与手机连接已断开，请确认手机端已开启共享且处于同一 Wi-Fi");
    }
    throw err;
  }

  if (!response.ok) {
    if (useRemote && response.status === 401) {
      setPhoneOnlineState(false);
      throw new Error("手机配对密钥已失效，请在「多端同步」重新连接");
    }
    if (useRemote && response.status === 403) {
      setPhoneOnlineState(false);
      throw new Error("手机拒绝了该网络来源，请确认在同一局域网且未走代理");
    }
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
  if (params.mark_mode && params.mark_mode !== "none") {
    qs.set("mark_mode", params.mark_mode);
  }
  if (params.favorite_only) qs.set("favorite_only", "true");
  if (params.root_id !== undefined) qs.set("root_id", String(params.root_id));
  if (params.artist) qs.set("artist", params.artist);
  if (params.tag_id !== undefined) qs.set("tag_id", String(params.tag_id));
  if (params.collection_id !== undefined) {
    qs.set("collection_id", String(params.collection_id));
  }
  if (params.personal_list_id !== undefined) {
    qs.set("personal_list_id", String(params.personal_list_id));
  }
  if (params.min_rating !== undefined) {
    qs.set("min_rating", String(params.min_rating));
  }
  if (params.sort) qs.set("sort", params.sort);
  if (params.sort_dir) qs.set("sort_dir", params.sort_dir);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.offset !== undefined) qs.set("offset", String(params.offset));
  const str = qs.toString();
  return str ? `?${str}` : "";
}

// ============================================================
// Health & Roots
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
// Library Views & Organization (P1 + P2)
// ============================================================

export function fetchWorks(
  params: WorksQueryParams = {},
): Promise<WorksListResponse> {
  return apiRequest(`/api/v1/works${buildWorksQueryString(params)}`);
}

export function fetchWorkDetail(workId: number): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}`);
}

export function fetchHiddenWorks(): Promise<HiddenWorkItem[]> {
  return apiRequest("/api/v1/works/hidden");
}

export function setWorkHidden(
  workId: number,
  hidden: boolean,
): Promise<{ work_id: number; hidden: boolean }> {
  return apiRequest(`/api/v1/works/${workId}/hide`, {
    method: "POST",
    body: JSON.stringify({ hidden }),
  });
}

export function setWorkReadState(
  workId: number,
  isRead: boolean,
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/read-state`, {
    method: "POST",
    body: JSON.stringify({ is_read: isRead }),
  });
}

export function setWorkGoodDoujin(
  workId: number,
  active: boolean,
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/good-doujin`, {
    method: "POST",
    body: JSON.stringify({ active }),
  });
}

export function setWorkFlag(
  workId: number,
  active: boolean,
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/flag`, {
    method: "POST",
    body: JSON.stringify({ active }),
  });
}

export function setChapterGoodDoujin(
  chapterId: number,
  active: boolean,
): Promise<ChapterItem> {
  return apiRequest(`/api/v1/chapters/${chapterId}/good-doujin`, {
    method: "POST",
    body: JSON.stringify({ active }),
  });
}

export function setChapterFlag(
  chapterId: number,
  active: boolean,
): Promise<ChapterItem> {
  return apiRequest(`/api/v1/chapters/${chapterId}/flag`, {
    method: "POST",
    body: JSON.stringify({ active }),
  });
}

export function trashWork(workId: number): Promise<TrashResponse> {
  return apiRequest(`/api/v1/ops/works/${workId}/trash`, {
    method: "POST",
  });
}

export function trashChapter(chapterId: number): Promise<TrashResponse> {
  return apiRequest(`/api/v1/ops/chapters/${chapterId}/trash`, {
    method: "POST",
  });
}

export function trashFolder(folderId: number): Promise<TrashResponse> {
  return apiRequest(`/api/v1/ops/folders/${folderId}/trash`, {
    method: "POST",
  });
}

export interface FolderDragOpResponse {
  journal_id: number;
  moved_count: number;
  folder_id: number | null;
  folder_rel_path: string | null;
  folder_emptied: boolean;
  undo_token: string | null;
  detail: WorkDetailResponse;
}

export function createFolderFromChapters(
  workId: number,
  chapterIds: number[],
  folderName: string,
  targetCustomOrder?: number,
): Promise<FolderDragOpResponse> {
  return apiRequest(`/api/v1/works/${workId}/folders/create-from-chapters`, {
    method: "POST",
    body: JSON.stringify({
      chapter_ids: chapterIds,
      folder_name: folderName,
      target_custom_order: targetCustomOrder,
    }),
  });
}

export function absorbChaptersIntoFolder(
  folderId: number,
  chapterIds: number[],
): Promise<FolderDragOpResponse> {
  return apiRequest(`/api/v1/folders/${folderId}/absorb-chapters`, {
    method: "POST",
    body: JSON.stringify({ chapter_ids: chapterIds }),
  });
}

export function ejectChaptersFromFolder(
  folderId: number,
  chapterIds: number[],
): Promise<FolderDragOpResponse> {
  return apiRequest(`/api/v1/folders/${folderId}/eject-chapters`, {
    method: "POST",
    body: JSON.stringify({ chapter_ids: chapterIds }),
  });
}

export function undoFolderMove(
  undoToken: string,
): Promise<FolderDragOpResponse> {
  return apiRequest(`/api/v1/ops/folder-move/undo`, {
    method: "POST",
    body: JSON.stringify({ undo_token: undoToken }),
  });
}

export function patchWork(
  workId: number,
  patch: {
    favorite?: boolean;
    reading_mode?: ReadingMode;
    spread_offset?: number;
    translated_title?: string;
    rating?: number;
    clear_rating?: boolean;
    artist?: string;
    circle?: string;
    chapter_sort_mode?: ChapterSortMode;
    chapter_sort_dir?: SortDirection;
    chapter_display_mode?: ChapterDisplayMode;
    apply_chapter_prefs_to_all?: boolean;
  },
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function reorderWorkChapters(
  workId: number,
  chapterIds: number[],
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/chapters/reorder`, {
    method: "PUT",
    body: JSON.stringify({ chapter_ids: chapterIds }),
  });
}

export function reorderWorkTopEntries(
  workId: number,
  entries: ReorderWorkEntry[],
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/chapters/reorder`, {
    method: "PUT",
    body: JSON.stringify({ entries }),
  });
}

export function reorderFolderChapters(
  folderId: number,
  chapterIds: number[],
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/folders/${folderId}/chapters/reorder`, {
    method: "PUT",
    body: JSON.stringify({ chapter_ids: chapterIds }),
  });
}

export function patchFolder(
  folderId: number,
  patch: { translated_title?: string },
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/folders/${folderId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function batchFolder(
  folderId: number,
  payload: {
    action: "set_read_state" | "set_good_doujin" | "add_to_personal_lists";
    is_read?: boolean;
    active?: boolean;
    list_ids?: number[];
    note?: string;
  },
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/folders/${folderId}/batch`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function resetWorkChapterOrder(
  workId: number,
): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/chapters/reorder`, {
    method: "DELETE",
  });
}

export interface BatchMutationResponse {
  affected: number;
}

export function batchWorks(payload: {
  work_ids: number[];
  action:
    | "set_read_state"
    | "set_collections"
    | "add_to_collections"
    | "add_to_personal_lists"
    | "set_hidden"
    | "trash";
  is_read?: boolean;
  hidden?: boolean;
  collection_ids?: number[];
  list_ids?: number[];
}): Promise<BatchMutationResponse> {
  return apiRequest("/api/v1/works/batch", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export interface ChapterSnapshotEntry {
  chapter_id: number;
  restore_read_state?: boolean;
  is_read?: boolean;
  read_page?: number;
  marked_read_at?: number | null;
  last_read_at?: number | null;
  is_good_doujin?: boolean;
}

export function restoreChaptersSnapshot(
  items: ChapterSnapshotEntry[],
): Promise<BatchMutationResponse> {
  return apiRequest("/api/v1/chapters/restore-snapshot", {
    method: "POST",
    body: JSON.stringify({ items }),
  });
}

export function batchChapters(payload: {
  chapter_ids: number[];
  action: "set_read_state" | "set_good_doujin" | "add_to_personal_lists" | "trash";
  is_read?: boolean;
  active?: boolean;
  list_ids?: number[];
}): Promise<BatchMutationResponse> {
  return apiRequest("/api/v1/chapters/batch", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function patchChapter(
  chapterId: number,
  patch: { translated_title?: string },
): Promise<ChapterItem> {
  return apiRequest(`/api/v1/chapters/${chapterId}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function reparseWorkMetadata(workId: number): Promise<WorkDetailResponse> {
  return apiRequest(`/api/v1/works/${workId}/reparse-metadata`, {
    method: "POST",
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

export function fetchTags(
  q?: string,
  namespace?: TagNamespace,
): Promise<TagItem[]> {
  const qs = new URLSearchParams();
  if (q && q.trim()) qs.set("q", q.trim());
  if (namespace) qs.set("namespace", namespace);
  const str = qs.toString();
  return apiRequest(`/api/v1/tags${str ? `?${str}` : ""}`);
}

export function addWorkTag(
  workId: number,
  namespace: TagNamespace,
  name: string,
): Promise<TagItem> {
  return apiRequest(`/api/v1/works/${workId}/tags`, {
    method: "POST",
    body: JSON.stringify({ namespace, name }),
  });
}

export function removeWorkTag(
  workId: number,
  tagId: number,
): Promise<{ removed: boolean }> {
  return apiRequest(`/api/v1/works/${workId}/tags/${tagId}`, {
    method: "DELETE",
  });
}

export function fetchCollections(): Promise<CollectionItem[]> {
  return apiRequest("/api/v1/collections");
}

export function createCollection(name: string): Promise<CollectionItem> {
  return apiRequest("/api/v1/collections", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export function updateCollection(
  id: number,
  payload: { name?: string; sort_order?: number },
): Promise<CollectionItem> {
  return apiRequest(`/api/v1/collections/${id}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function deleteCollection(id: number): Promise<{ deleted: boolean }> {
  return apiRequest(`/api/v1/collections/${id}`, {
    method: "DELETE",
  });
}

export function addWorkToCollection(
  collectionId: number,
  workId: number,
): Promise<{ added: boolean }> {
  return apiRequest(`/api/v1/collections/${collectionId}/items`, {
    method: "POST",
    body: JSON.stringify({ work_id: workId }),
  });
}

export function removeWorkFromCollection(
  collectionId: number,
  workId: number,
): Promise<{ removed: boolean }> {
  return apiRequest(`/api/v1/collections/${collectionId}/items/${workId}`, {
    method: "DELETE",
  });
}

export function setWorkCollections(
  workId: number,
  collectionIds: number[],
): Promise<{ collection_ids: number[] }> {
  return apiRequest(`/api/v1/works/${workId}/collections`, {
    method: "POST",
    body: JSON.stringify({ collection_ids: collectionIds }),
  });
}

// ============================================================
// Translations Export / Import (Mihon 互通)
// ============================================================

export async function exportTranslationsText(params: {
  format: "json" | "csv";
  work_id?: number;
  only_untranslated?: boolean;
}): Promise<string> {
  const { baseUrl } = await resolveApiEndpoint();
  const qs = new URLSearchParams({ format: params.format });
  if (params.work_id !== undefined) qs.set("work_id", String(params.work_id));
  if (params.only_untranslated) qs.set("only_untranslated", "true");
  const resp = await fetch(`${baseUrl}/api/v1/translations/export?${qs.toString()}`);
  if (!resp.ok) {
    throw new Error(`导出译名失败 (HTTP ${resp.status})`);
  }
  return resp.text();
}

export interface GlobalChapterDisplayModeResponse {
  default_mode: string;
  effective_mode: string;
  total_works: number;
  original_only_works: number;
}

export function fetchGlobalChapterDisplayMode(): Promise<GlobalChapterDisplayModeResponse> {
  return apiRequest("/api/v1/translations/display-mode");
}

export function updateGlobalChapterDisplayMode(
  mode: ChapterDisplayMode,
): Promise<GlobalChapterDisplayModeResponse> {
  return apiRequest("/api/v1/translations/display-mode", {
    method: "PUT",
    body: JSON.stringify({ mode }),
  });
}

export function importTranslationsText(
  content: string,
  format: "auto" | "json" | "csv" = "auto",
): Promise<TranslationImportReport> {
  return apiRequest("/api/v1/translations/import", {
    method: "POST",
    body: JSON.stringify({ format, content }),
  });
}

// ============================================================
// Transactional Local Library Ops (P2)
// ============================================================

export function importLocalPaths(payload: {
  root_id: number;
  source_paths: string[];
  target_subdir?: string;
  folder_strategy?: FolderImportStrategy;
  delete_source?: boolean;
}): Promise<ImportPathsResponse> {
  return apiRequest("/api/v1/ops/import", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function packChapterCbz(chapterId: number): Promise<{
  journal_id: number;
  chapter_id: number;
  new_rel_path: string;
  file_size: number;
}> {
  return apiRequest(`/api/v1/ops/chapters/${chapterId}/pack-cbz`, {
    method: "POST",
  });
}

export function moveChaptersToWork(
  chapterIds: number[],
  targetWorkId: number,
): Promise<{ journal_id: number; moved_count: number; target_work_id: number }> {
  return apiRequest("/api/v1/ops/chapters/move", {
    method: "POST",
    body: JSON.stringify({
      chapter_ids: chapterIds,
      target_work_id: targetWorkId,
    }),
  });
}

export function renameWorkOnDisk(
  workId: number,
  newName: string,
): Promise<{ journal_id: number; new_rel_path: string; new_original_title: string }> {
  return apiRequest(`/api/v1/ops/works/${workId}/rename`, {
    method: "POST",
    body: JSON.stringify({ new_name: newName }),
  });
}

export function renameChapterOnDisk(
  chapterId: number,
  newName: string,
): Promise<{ journal_id: number; new_rel_path: string; new_original_title: string }> {
  return apiRequest(`/api/v1/ops/chapters/${chapterId}/rename`, {
    method: "POST",
    body: JSON.stringify({ new_name: newName }),
  });
}

export function renameFolderOnDisk(
  folderId: number,
  newName: string,
): Promise<{ journal_id: number; new_rel_path: string; new_original_title: string }> {
  return apiRequest(`/api/v1/ops/folders/${folderId}/rename`, {
    method: "POST",
    body: JSON.stringify({ new_name: newName }),
  });
}

export function moveFolderToWork(
  folderId: number,
  targetWorkId: number,
): Promise<{ journal_id: number; moved_count: number; target_work_id: number }> {
  return apiRequest(`/api/v1/ops/folders/${folderId}/move`, {
    method: "POST",
    body: JSON.stringify({ target_work_id: targetWorkId }),
  });
}

export function fetchDuplicates(): Promise<DuplicateGroup[]> {
  return apiRequest("/api/v1/ops/duplicates");
}

export function mergeDuplicates(
  keepChapterId: number,
  removeChapterIds: number[],
): Promise<{
  journal_id: number;
  keep_chapter_id: number;
  removed_count: number;
  trashed_count: number;
}> {
  return apiRequest("/api/v1/ops/duplicates/merge", {
    method: "POST",
    body: JSON.stringify({
      keep_chapter_id: keepChapterId,
      remove_chapter_ids: removeChapterIds,
    }),
  });
}

export function fetchOpJournal(limit = 50): Promise<OpJournalEntry[]> {
  return apiRequest(`/api/v1/ops/journal?limit=${limit}`);
}

// ============================================================
// LAN Access & Sync Clients (P3)
// ============================================================

export function fetchLanStatus(): Promise<LanStatusResponse> {
  return apiRequest("/api/v1/lan/settings");
}

export async function updateLanSettings(payload: {
  enabled?: boolean;
  port?: number;
  device_name?: string;
  rotate_token?: boolean;
}): Promise<LanStatusResponse> {
  const res = await apiRequest<LanStatusResponse>("/api/v1/lan/settings", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
  notifyRelaySyncListeners();
  return res;
}

export async function fetchLanFirewallStatus(): Promise<LanFirewallStatus> {
  return apiRequest<LanFirewallStatus>("/api/v1/lan/firewall");
}

export async function allowLanFirewall(): Promise<LanFirewallAllowResult> {
  return apiRequest<LanFirewallAllowResult>("/api/v1/lan/firewall/allow", {
    method: "POST",
  });
}

export function fetchSyncClients(): Promise<SyncClientItem[]> {
  return apiRequest("/api/v1/lan/clients");
}

// ============================================================
// Reader, Covers & Random
// ============================================================

export function fetchChapter(chapterId: number): Promise<ChapterItem> {
  return apiRequest(`/api/v1/chapters/${chapterId}`);
}

export function fetchChapterPages(
  chapterId: number,
): Promise<ChapterPagesResponse> {
  return apiRequest(`/api/v1/chapters/${chapterId}/pages`);
}

export function deleteChapterPages(
  chapterId: number,
  entryNames: string[],
): Promise<DeleteChapterPagesResponse> {
  return apiRequest(`/api/v1/chapters/${chapterId}/pages/delete`, {
    method: "POST",
    body: JSON.stringify({ entry_names: entryNames }),
  });
}

export function openChapter(chapterId: number): Promise<ChapterItem> {
  return apiRequest(`/api/v1/chapters/${chapterId}/open`, {
    method: "POST",
  });
}

export type ChapterProgressResponse = ChapterItem & {
  stale_rejected?: boolean;
};

export function updateChapterProgress(
  chapterId: number,
  readPage: number,
  options?: {
    isRead?: boolean;
    completed?: boolean;
    sessionDurationMs?: number;
    durationOnly?: boolean;
    expectedReadPage?: number;
    expectedIsRead?: boolean;
  },
): Promise<ChapterProgressResponse> {
  return apiRequest(`/api/v1/chapters/${chapterId}/progress`, {
    method: "POST",
    body: JSON.stringify({
      read_page: readPage,
      ...(options?.isRead !== undefined ? { is_read: options.isRead } : {}),
      ...(options?.completed !== undefined
        ? { completed: options.completed }
        : {}),
      ...(options?.sessionDurationMs !== undefined &&
      options.sessionDurationMs > 0
        ? { session_duration_ms: Math.round(options.sessionDurationMs) }
        : {}),
      ...(options?.durationOnly ? { duration_only: true } : {}),
      ...(options?.expectedReadPage !== undefined
        ? { expected_read_page: options.expectedReadPage }
        : {}),
      ...(options?.expectedIsRead !== undefined
        ? { expected_is_read: options.expectedIsRead }
        : {}),
    }),
  });
}

export function setChapterPageAsCover(
  chapterId: number,
  pageIndex: number,
  target: "work" | "folder" | "chapter",
): Promise<{ target: string; updated_at: number }> {
  return apiRequest(`/api/v1/chapters/${chapterId}/cover`, {
    method: "POST",
    body: JSON.stringify({ page_index: pageIndex, target }),
  });
}

async function uploadBinaryCover(
  path: string,
  fileOrBytes: File | Blob | ArrayBuffer,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  const { baseUrl } = await resolveApiEndpoint();
  const body =
    fileOrBytes instanceof ArrayBuffer
      ? fileOrBytes
      : await fileOrBytes.arrayBuffer();
  const resp = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/octet-stream",
    },
    body,
  });
  if (!resp.ok) {
    let msg = `上传封面失败 (HTTP ${resp.status})`;
    try {
      const errJson = (await resp.json()) as { message?: string };
      if (errJson.message) msg = errJson.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await resp.json()) as {
    target: string;
    cover_hash: string;
    updated_at: number;
  };
}

export function uploadWorkCover(
  workId: number,
  file: File | Blob | ArrayBuffer,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  return uploadBinaryCover(`/api/v1/works/${workId}/cover/upload`, file);
}

export function uploadWorkCoverFromPath(
  workId: number,
  filePath: string,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  return apiRequest(`/api/v1/works/${workId}/cover/upload`, {
    method: "POST",
    body: JSON.stringify({ file_path: filePath }),
  });
}

export function resetWorkCover(
  workId: number,
): Promise<{ target: string; reset: boolean; undo_token?: string | null; updated_at: number }> {
  return apiRequest(`/api/v1/works/${workId}/cover`, {
    method: "DELETE",
  });
}

export function setWorkCoverFromChapter(
  workId: number,
  chapterId: number,
): Promise<{
  target: string;
  work_id: number;
  chapter_id: number;
  cover_hash: string;
  undo_token?: string;
  updated_at: number;
}> {
  return apiRequest(`/api/v1/works/${workId}/cover/from-chapter`, {
    method: "POST",
    body: JSON.stringify({ chapter_id: chapterId }),
  });
}

export function restoreWorkCover(
  workId: number,
  undoToken: string,
): Promise<{ target: string; work_id: number; restored: boolean; updated_at: number }> {
  return apiRequest(`/api/v1/works/${workId}/cover/restore`, {
    method: "POST",
    body: JSON.stringify({ undo_token: undoToken }),
  });
}

export function uploadChapterCover(
  chapterId: number,
  file: File | Blob | ArrayBuffer,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  return uploadBinaryCover(`/api/v1/chapters/${chapterId}/cover/upload`, file);
}

export function uploadChapterCoverFromPath(
  chapterId: number,
  filePath: string,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  return apiRequest(`/api/v1/chapters/${chapterId}/cover/upload`, {
    method: "POST",
    body: JSON.stringify({ file_path: filePath }),
  });
}

export function resetChapterCover(
  chapterId: number,
): Promise<{ target: string; reset: boolean; updated_at: number }> {
  return apiRequest(`/api/v1/chapters/${chapterId}/cover`, {
    method: "DELETE",
  });
}

export function uploadFolderCover(
  folderId: number,
  file: File | Blob | ArrayBuffer,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  return uploadBinaryCover(`/api/v1/folders/${folderId}/cover/upload`, file);
}

export function uploadFolderCoverFromPath(
  folderId: number,
  filePath: string,
): Promise<{ target: string; cover_hash: string; updated_at: number }> {
  return apiRequest(`/api/v1/folders/${folderId}/cover/upload`, {
    method: "POST",
    body: JSON.stringify({ file_path: filePath }),
  });
}

export function setFolderCoverFromChapter(
  folderId: number,
  chapterId: number,
): Promise<{
  target: string;
  folder_id: number;
  chapter_id: number;
  cover_hash: string;
  undo_token?: string;
  updated_at: number;
}> {
  return apiRequest(`/api/v1/folders/${folderId}/cover/from-chapter`, {
    method: "POST",
    body: JSON.stringify({ chapter_id: chapterId }),
  });
}

export function restoreFolderCover(
  folderId: number,
  undoToken: string,
): Promise<{ target: string; folder_id: number; restored: boolean; updated_at: number }> {
  return apiRequest(`/api/v1/folders/${folderId}/cover/restore`, {
    method: "POST",
    body: JSON.stringify({ undo_token: undoToken }),
  });
}

export function resetFolderCover(
  folderId: number,
): Promise<{ target: string; reset: boolean; undo_token?: string | null; updated_at: number }> {
  return apiRequest(`/api/v1/folders/${folderId}/cover`, {
    method: "DELETE",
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

function activeMediaBaseAndToken(): { base: string; token: string } {
  if (getLibrarySourceMode() === "remote") {
    const peer = loadPhonePeerConfig();
    if (peer.baseUrl && peer.token) {
      return { base: peer.baseUrl, token: peer.token };
    }
  }
  return { base: getCachedBaseUrl(), token: "" };
}

function withOptionalQueryToken(url: string, token: string): string {
  if (!token) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

export function workCoverUrl(workId: number, version?: number): string {
  const { base, token } = activeMediaBaseAndToken();
  return withOptionalQueryToken(
    `${base}/api/v1/covers/works/${workId}${version ? `?v=${version}` : ""}`,
    token,
  );
}

export function chapterCoverUrl(chapterId: number, version?: number): string {
  const { base, token } = activeMediaBaseAndToken();
  return withOptionalQueryToken(
    `${base}/api/v1/covers/chapters/${chapterId}${version ? `?v=${version}` : ""}`,
    token,
  );
}

export function folderCoverUrl(folderId: number, version?: number): string {
  const { base, token } = activeMediaBaseAndToken();
  return withOptionalQueryToken(
    `${base}/api/v1/covers/folders/${folderId}${version ? `?v=${version}` : ""}`,
    token,
  );
}

export function chapterPageUrl(
  chapterId: number,
  pageIndex: number,
  thumb = false,
  version?: number,
): string {
  const { base, token } = activeMediaBaseAndToken();
  const params: string[] = [];
  if (thumb) params.push("thumb=1");
  if (version) params.push(`v=${version}`);
  const qs = params.length > 0 ? `?${params.join("&")}` : "";
  return withOptionalQueryToken(
    `${base}/api/v1/chapters/${chapterId}/pages/${pageIndex}${qs}`,
    token,
  );
}

// ============================================================
// Tauri 原生桌面操作
// ============================================================

export async function pickFolderDialog(title = "选择藏库目录"): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory: true,
    multiple: false,
    title,
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickImportSourcesDialog(
  directory: boolean,
): Promise<string[]> {
  if (!isTauri()) return [];
  const { open } = await import("@tauri-apps/plugin-dialog");
  const selected = await open({
    directory,
    multiple: true,
    title: directory ? "选择待导入的漫画文件夹" : "选择待导入的归档 / PDF / EPUB",
    filters: directory
      ? undefined
      : [
          {
            name: "漫画归档与文档",
            extensions: [
              "cbz",
              "zip",
              "cbr",
              "rar",
              "cb7",
              "7z",
              "cbt",
              "tar",
              "pdf",
              "epub",
            ],
          },
        ],
  });
  if (!selected) return [];
  return Array.isArray(selected) ? selected : [selected];
}

export async function saveTextWithDialog(
  suggestedName: string,
  content: string,
): Promise<boolean> {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const dest = await save({
      defaultPath: suggestedName,
      title: "保存文件",
    });
    if (!dest) return false;
    await invoke("save_text_file", { destPath: dest, content });
    return true;
  }

  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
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

export async function readTextFileByPath(filePath: string): Promise<string> {
  if (!isTauri()) {
    throw new Error("当前运行环境不支持直接读取本地文件路径");
  }
  return invoke<string>("read_text_file", { path: filePath });
}

export async function openTextFileWithDialog(): Promise<string | null> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const chosen = await open({
      multiple: false,
      title: "选择译名 JSON 或 CSV 文件",
      filters: [{ name: "译名文件", extensions: ["json", "csv", "txt"] }],
    });
    if (typeof chosen !== "string") return null;
    return invoke<string>("read_text_file", { path: chosen });
  }

  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,.csv,.txt";
    input.onchange = async () => {
      const file = input.files?.[0];
      resolve(file ? await file.text() : null);
    };
    input.click();
  });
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
  await apiRequest<{ revealed: boolean; path: string }>("/api/v1/ops/reveal", {
    method: "POST",
    body: JSON.stringify({ path }),
  });
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    await invoke("open_external_url", { url });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export async function isAppFullscreen(): Promise<boolean> {
  if (isTauri()) {
    return invoke<boolean>("get_fullscreen");
  }
  return Boolean(document.fullscreenElement);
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

export async function hideAppToTray(): Promise<void> {
  if (isTauri()) {
    await invoke("hide_to_tray");
  }
}

export async function exitApp(): Promise<void> {
  if (isTauri()) {
    await invoke("exit_app");
  }
}

// ============================================================
// 对称同步阶段 A：Mihon .tachibk 通用备份与离线错峰中转
// ============================================================

export interface TachibkUnmatchedItem {
  kind: string;
  rel_path: string;
  title: string;
  reason: string;
}

export interface TachibkImportReport {
  local_works_in_backup: number;
  skipped_online_works: number;
  matched_works: number;
  updated_folders?: number;
  updated_chapters: number;
  updated_translations: number;
  imported_marks: number;
  imported_categories: number;
  imported_durations: number;
  imported_covers: number;
  imported_ledger_records: number;
  unmatched: TachibkUnmatchedItem[];
}

export const COMPANION_LINKS = {
  githubRepo: "https://github.com/Kurashift/Mienna-pc",
  mihonViennaRepo: "https://github.com/Kurashift/mihon-vienna",
  mihonViennaReleases: "https://github.com/Kurashift/mihon-vienna/releases",
  miennaReleases: "https://github.com/Kurashift/Mienna-pc/releases",
  miennaIssues: "https://github.com/Kurashift/Mienna-pc/issues",
  relayDeployGuide: "https://github.com/Kurashift/Mienna-pc/tree/main/deploy/relay",
} as const;

export type RelayMode = "off" | "cloud" | "folder" | "webdav";

export interface RelayConfig {
  mode: RelayMode;
  cloud_url: string;
  cloud_passphrase: string;
  folder_path: string;
  webdav_url: string;
  webdav_username: string;
  webdav_password: string;
  client_id: string;
  device_name: string;
  last_sync_at: number;
  last_uploaded_sha256?: string;
  local_dirty?: boolean;
  last_error_code?: string | null;
  last_error_message?: string | null;
  last_error_at?: number | null;
}

export interface SkippedPeerError {
  filename: string;
  reason: string;
}

export interface UnmatchedSyncItem {
  kind: string;
  rel_path: string | null;
  sync_uid: string | null;
  reason: string;
}

export interface RelaySyncReport {
  mode: RelayMode;
  synced_at: number;
  peers_merged: number;
  skipped_unchanged_peers?: number;
  skipped_upload?: boolean;
  partial_failure?: boolean;
  skipped_peers?: SkippedPeerError[];
  clock_skew_ms?: number | null;
  safety_snapshot_path?: string | null;
  applied_works: number;
  applied_folders?: number;
  applied_chapters: number;
  applied_marks: number;
  applied_collections: number;
  applied_durations: number;
  applied_personal_lists?: number;
  applied_ledger_records?: number;
  applied_cooldowns?: number;
  uploaded_covers: number;
  downloaded_covers: number;
  unmatched_details: UnmatchedSyncItem[];
}

export interface SyncStatusSnapshot {
  mode: RelayMode;
  configured: boolean;
  syncing: boolean;
  dirty: boolean;
  last_sync_at: number;
  last_error_code: string | null;
  last_error_message: string | null;
  last_error_at: number | null;
  next_retry_at: number | null;
  applied_revision: number;
}

export interface CloudRoomDeviceInfo {
  filename: string;
  size: number;
  updated_at: number;
  sha256: string;
  is_self: boolean;
  device_name: string | null;
  last_consumed_at: number | null;
}

export interface SafetySnapshotItem {
  filename: string;
  size_bytes: number;
  created_at: number;
}

export async function importTachibkFile(
  file: File,
): Promise<TachibkImportReport> {
  const endpoint = await resolveApiEndpoint();
  const buf = await file.arrayBuffer();
  const res = await fetch(`${endpoint.baseUrl}/api/v1/backup/tachibk/import`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: buf,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { message?: string };
      if (err.message) msg = err.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await res.json()) as TachibkImportReport;
}

export async function importTachibkFromPath(
  filePath: string,
): Promise<TachibkImportReport> {
  return apiRequest<TachibkImportReport>("/api/v1/backup/tachibk/import", {
    method: "POST",
    body: JSON.stringify({ file_path: filePath }),
  });
}

export async function exportTachibkDownload(): Promise<void> {
  const endpoint = await resolveApiEndpoint();
  const res = await fetch(`${endpoint.baseUrl}/api/v1/backup/tachibk/export`, {
    method: "GET",
  });
  if (!res.ok) {
    throw new Error(`导出 .tachibk 失败 (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  const ts = new Date().toISOString().slice(0, 10);
  const a = document.createElement("a");
  a.href = objUrl;
  a.download = `mienna-${ts}.tachibk`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objUrl);
}

export function fetchRelayConfig(): Promise<RelayConfig> {
  return apiRequest<RelayConfig>("/api/v1/sync/relay/config");
}

export async function updateRelayConfig(payload: {
  mode?: RelayMode;
  cloud_url?: string;
  cloud_passphrase?: string;
  folder_path?: string;
  webdav_url?: string;
  webdav_username?: string;
  webdav_password?: string;
  device_name?: string;
}): Promise<RelayConfig> {
  const res = await apiRequest<RelayConfig>("/api/v1/sync/relay/config", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
  notifyRelaySyncListeners();
  return res;
}

let manualRelaySyncCount = 0;

export function fetchRelayStatus(): Promise<SyncStatusSnapshot> {
  return apiRequest<SyncStatusSnapshot>("/api/v1/sync/relay/status");
}

export function fetchCloudRoomDevices(): Promise<CloudRoomDeviceInfo[]> {
  return apiRequest<CloudRoomDeviceInfo[]>("/api/v1/sync/relay/devices");
}

export function deleteCloudRoomDevice(
  filename: string,
): Promise<{ ok: boolean; deleted: boolean }> {
  return apiRequest<{ ok: boolean; deleted: boolean }>(
    `/api/v1/sync/relay/devices/${encodeURIComponent(filename)}`,
    { method: "DELETE" },
  );
}

export function fetchSafetySnapshots(): Promise<SafetySnapshotItem[]> {
  return apiRequest<SafetySnapshotItem[]>("/api/v1/sync/snapshots");
}

export function restoreSafetySnapshot(
  filename: string,
): Promise<TachibkImportReport> {
  return apiRequest<TachibkImportReport>(
    `/api/v1/sync/snapshots/${encodeURIComponent(filename)}/restore`,
    { method: "POST" },
  );
}

export async function runRelaySync(): Promise<RelaySyncReport> {
  manualRelaySyncCount += 1;
  notifyRelaySyncListeners();
  try {
    return await apiRequest<RelaySyncReport>("/api/v1/sync/relay/run", {
      method: "POST",
    });
  } finally {
    manualRelaySyncCount = Math.max(0, manualRelaySyncCount - 1);
    notifyRelaySyncListeners();
  }
}

export async function cancelRelaySync(): Promise<{ cancelled: boolean }> {
  return apiRequest<{ cancelled: boolean }>("/api/v1/sync/relay/cancel", {
    method: "POST",
  });
}

export function relayReportAppliedTotal(report: RelaySyncReport): number {
  return (
    report.applied_works +
    (report.applied_folders ?? 0) +
    report.applied_chapters +
    report.applied_marks +
    report.applied_collections +
    report.applied_durations +
    (report.applied_personal_lists ?? 0) +
    (report.applied_ledger_records ?? 0) +
    (report.applied_cooldowns ?? 0)
  );
}

export function localQrSvgUrl(text: string): string {
  return `${getCachedBaseUrl()}/api/v1/lan/qr?text=${encodeURIComponent(text)}`;
}

export function buildCloudSyncShareUri(url: string, passphrase: string): string {
  const params = new URLSearchParams();
  params.set("url", url.trim().replace(/\/+$/, ""));
  params.set("pass", passphrase.trim());
  return `mienna-cloud://sync?${params.toString()}`;
}

let silentRelaySyncInFlight = false;
let lastSilentRelaySyncAt = 0;
const relaySyncListeners = new Set<() => void>();

function notifyRelaySyncListeners() {
  for (const fn of relaySyncListeners) {
    fn();
  }
}

export function isRelaySyncRunning(): boolean {
  return silentRelaySyncInFlight || manualRelaySyncCount > 0;
}

export function subscribeRelaySyncState(listener: () => void): () => void {
  relaySyncListeners.add(listener);
  return () => {
    relaySyncListeners.delete(listener);
  };
}

/**
 * 关键时机（启动 / 退出阅读器 / 前台心跳）静默触发一次云同步或离线中转同步；
 * 服务端支持 SHA-256 指纹短路（无变化时流量 < 500B），仅在确实合并入远端新变更时返回 true。
 */
export async function triggerSilentRelaySync(minIntervalMs = 10_000): Promise<boolean> {
  const now = Date.now();
  if (silentRelaySyncInFlight || now - lastSilentRelaySyncAt < minIntervalMs) {
    return false;
  }
  silentRelaySyncInFlight = true;
  notifyRelaySyncListeners();
  try {
    const status = await fetchRelayStatus();
    if (!status.configured || status.mode === "off") return false;
    const report = await apiRequest<RelaySyncReport>("/api/v1/sync/relay/check", {
      method: "POST",
    });
    lastSilentRelaySyncAt = Date.now();
    return relayReportAppliedTotal(report) > 0;
  } catch {
    return false;
  } finally {
    silentRelaySyncInFlight = false;
    notifyRelaySyncListeners();
  }
}

// ============================================================
// 对称同步阶段 C：精选单篇双向文件推拉
// ============================================================

export interface TransferResultResponse {
  rel_path: string;
  size_bytes: number;
  scanned: boolean;
}

export function pullChapterFromPhone(
  chapterId: number,
  targetRootId?: number,
): Promise<TransferResultResponse> {
  const peer = loadPhonePeerConfig();
  if (!peer.baseUrl || !peer.token) {
    return Promise.reject(new Error("请先在设置页配置手机共享连接"));
  }
  return apiRequest<TransferResultResponse>("/api/v1/transfer/pull-from-peer", {
    method: "POST",
    body: JSON.stringify({
      peer_base_url: peer.baseUrl,
      peer_token: peer.token,
      chapter_id: chapterId,
      ...(targetRootId !== undefined ? { target_root_id: targetRootId } : {}),
    }),
  });
}

export function pushChapterToPhone(
  chapterId: number,
): Promise<TransferResultResponse> {
  const peer = loadPhonePeerConfig();
  if (!peer.baseUrl || !peer.token) {
    return Promise.reject(new Error("请先在设置页配置手机共享连接"));
  }
  return apiRequest<TransferResultResponse>("/api/v1/transfer/push-to-peer", {
    method: "POST",
    body: JSON.stringify({
      peer_base_url: peer.baseUrl,
      peer_token: peer.token,
      chapter_id: chapterId,
    }),
  });
}

// ============================================================
// 自定义个人清单、统一历史与阅读统计概览（对齐 Mihon Vienna）
// ============================================================

export type PersonalListColorKey =
  | "amber"
  | "coral"
  | "teal"
  | "blue"
  | "purple"
  | "green"
  | "rose"
  | "slate";

export type PersonalListIconKey =
  | "flag"
  | "block"
  | "person"
  | "bookmark"
  | "star"
  | "folder"
  | "schedule"
  | "label";

export interface PersonalListSummary {
  id: number;
  sync_uid: string;
  slug: string | null;
  name: string;
  color_key: PersonalListColorKey;
  icon_key: PersonalListIconKey;
  sort_order: number;
  created_at: number;
  updated_at: number;
  item_count: number;
}

export interface PersonalListEntry {
  id: number;
  list_id: number;
  list_name: string;
  list_color_key: PersonalListColorKey;
  list_icon_key: PersonalListIconKey;
  work_id: number;
  work_title: string;
  work_cover_version: number;
  work_rel_path: string;
  chapter_id: number | null;
  chapter_title: string | null;
  chapter_read_page: number | null;
  chapter_page_count: number | null;
  chapter_is_read: boolean | null;
  chapter_updated_at: number | null;
  folder_id?: number | null;
  folder_rel_path?: string | null;
  folder_display_title?: string | null;
  folder_episode_total?: number | null;
  note: string;
  added_at: number;
}

export interface ReadingOverview {
  read_work_count: number;
  completed_work_count: number;
  read_chapter_count: number;
  total_read_duration_ms: number;
}

export interface UnifiedHistoryEntry {
  entry_key: string;
  source_kind: "local" | "remote_ledger";
  chapter: ChapterItem | null;
  record_key: string | null;
  work_title: string;
  chapter_title: string;
  source_id: number;
  read_at: number;
  read_duration_ms: number;
  is_read: boolean;
  work_id?: number;
  work_history_count?: number;
}

export type HistoryGroupMode = "work" | "chapter";

export interface UnifiedHistoryResponse {
  items: UnifiedHistoryEntry[];
  overview: ReadingOverview;
}

export function fetchPersonalLists(): Promise<PersonalListSummary[]> {
  return apiRequest("/api/v1/personal-lists");
}

export function createPersonalList(payload: {
  name: string;
  color_key?: PersonalListColorKey;
  icon_key?: PersonalListIconKey;
}): Promise<PersonalListSummary> {
  return apiRequest("/api/v1/personal-lists", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function updatePersonalList(
  listId: number,
  payload: {
    name?: string;
    color_key?: PersonalListColorKey;
    icon_key?: PersonalListIconKey;
  },
): Promise<PersonalListSummary> {
  return apiRequest(`/api/v1/personal-lists/${listId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function reorderPersonalLists(
  orderedIds: number[],
): Promise<{ reordered: boolean }> {
  return apiRequest("/api/v1/personal-lists/reorder", {
    method: "POST",
    body: JSON.stringify({ ordered_ids: orderedIds }),
  });
}

export function deletePersonalList(
  listId: number,
): Promise<{ deleted: boolean }> {
  return apiRequest(`/api/v1/personal-lists/${listId}`, {
    method: "DELETE",
  });
}

export function fetchPersonalListItems(params?: {
  list_id?: number;
  q?: string;
  granularity?: "all" | "work" | "chapter";
}): Promise<PersonalListEntry[]> {
  const qs = new URLSearchParams();
  if (params?.list_id !== undefined) qs.set("list_id", String(params.list_id));
  if (params?.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params?.granularity && params.granularity !== "all") {
    qs.set("granularity", params.granularity);
  }
  const str = qs.toString();
  return apiRequest(`/api/v1/personal-lists/items${str ? `?${str}` : ""}`);
}

export function fetchWorkPersonalLists(
  workId: number,
): Promise<{ list_ids: number[]; note: string }> {
  return apiRequest(`/api/v1/works/${workId}/personal-lists`);
}

export function setWorkPersonalLists(
  workId: number,
  listIds: number[],
  note?: string,
): Promise<{ list_ids: number[] }> {
  return apiRequest(`/api/v1/works/${workId}/personal-lists`, {
    method: "POST",
    body: JSON.stringify({
      list_ids: listIds,
      ...(note !== undefined ? { note } : {}),
    }),
  });
}

export function fetchChapterPersonalLists(
  chapterId: number,
): Promise<{ list_ids: number[]; note: string }> {
  return apiRequest(`/api/v1/chapters/${chapterId}/personal-lists`);
}

export function setChapterPersonalLists(
  chapterId: number,
  listIds: number[],
  note?: string,
): Promise<{ list_ids: number[] }> {
  return apiRequest(`/api/v1/chapters/${chapterId}/personal-lists`, {
    method: "POST",
    body: JSON.stringify({
      list_ids: listIds,
      ...(note !== undefined ? { note } : {}),
    }),
  });
}

export function updatePersonalListItemNote(
  itemId: number,
  note: string,
): Promise<{ updated: boolean }> {
  return apiRequest(`/api/v1/personal-lists/items/${itemId}`, {
    method: "PATCH",
    body: JSON.stringify({ note }),
  });
}

export function deletePersonalListItem(
  itemId: number,
): Promise<{ removed: number }> {
  return apiRequest(`/api/v1/personal-lists/items/${itemId}`, {
    method: "DELETE",
  });
}

export function removePersonalListItems(
  itemIds: number[],
): Promise<{ removed: number }> {
  return apiRequest("/api/v1/personal-lists/items/remove", {
    method: "POST",
    body: JSON.stringify({ item_ids: itemIds }),
  });
}

export function restorePersonalListItems(
  itemIds: number[],
): Promise<{ restored: number }> {
  return apiRequest("/api/v1/personal-lists/items/restore", {
    method: "POST",
    body: JSON.stringify({ item_ids: itemIds }),
  });
}

export function movePersonalListItems(
  itemIds: number[],
  targetListId: number,
): Promise<{ moved: number }> {
  return apiRequest("/api/v1/personal-lists/items/move", {
    method: "POST",
    body: JSON.stringify({
      item_ids: itemIds,
      target_list_id: targetListId,
    }),
  });
}

export function fetchGoodDoujins(q?: string): Promise<ChapterItem[]> {
  const qs = new URLSearchParams();
  if (q && q.trim()) qs.set("q", q.trim());
  const str = qs.toString();
  return apiRequest(`/api/v1/good-doujins${str ? `?${str}` : ""}`);
}

export function fetchReadReview(
  q?: string,
  limit = 200,
): Promise<ChapterItem[]> {
  const qs = new URLSearchParams();
  if (q && q.trim()) qs.set("q", q.trim());
  qs.set("limit", String(limit));
  return apiRequest(`/api/v1/read-review?${qs.toString()}`);
}

export function fetchUnifiedHistory(params?: {
  q?: string;
  limit?: number;
  groupBy?: HistoryGroupMode;
}): Promise<UnifiedHistoryResponse> {
  const qs = new URLSearchParams();
  if (params?.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  if (params?.groupBy) qs.set("group_by", params.groupBy);
  const str = qs.toString();
  return apiRequest(`/api/v1/history/unified${str ? `?${str}` : ""}`);
}

export function fetchReadingOverview(): Promise<ReadingOverview> {
  return apiRequest("/api/v1/history/overview");
}

export function hideHistoryEntries(payload: {
  chapter_ids?: number[];
  work_ids?: number[];
  ledger_keys?: string[];
}): Promise<{ hidden: number; chapter_ids?: number[] }> {
  return apiRequest("/api/v1/history/hide", {
    method: "POST",
    body: JSON.stringify({
      chapter_ids: payload.chapter_ids ?? [],
      work_ids: payload.work_ids ?? [],
      ledger_keys: payload.ledger_keys ?? [],
    }),
  });
}

export function unhideHistoryEntries(payload: {
  chapter_ids?: number[];
  ledger_keys?: string[];
}): Promise<{ restored: number }> {
  return apiRequest("/api/v1/history/unhide", {
    method: "POST",
    body: JSON.stringify({
      chapter_ids: payload.chapter_ids ?? [],
      ledger_keys: payload.ledger_keys ?? [],
    }),
  });
}

export function clearAllHistory(): Promise<{ cleared: number }> {
  return apiRequest("/api/v1/history/clear", {
    method: "POST",
  });
}

// ============================================================
// 应用更新（检查、端内流式下载、跳过/忽略、启动安装）
// ============================================================

export interface ReleaseInfo {
  version: string;
  tag_name: string;
  name: string;
  body: string;
  html_url: string;
  published_at: string | null;
  asset_name: string | null;
  asset_url: string | null;
  asset_size: number | null;
  sha256_url: string | null;
}

export type UpdateDownloadState =
  | { status: "idle" }
  | {
      status: "downloading";
      version: string;
      asset_name: string;
      downloaded_bytes: number;
      total_bytes: number | null;
      speed_bps: number;
    }
  | {
      status: "verifying";
      version: string;
      asset_name: string;
    }
  | {
      status: "ready";
      version: string;
      asset_name: string;
      file_path: string;
      file_size: number;
      verified_sha256: boolean;
    }
  | {
      status: "error";
      version: string;
      message: string;
    };

export interface UpdaterSnapshot {
  current_version: string;
  repo_url: string;
  releases_url: string;
  auto_check: boolean;
  ignored_version: string | null;
  last_checked_at: number | null;
  update_available: boolean;
  is_ignored: boolean;
  latest_release: ReleaseInfo | null;
  download: UpdateDownloadState;
}

export function fetchUpdaterState(): Promise<UpdaterSnapshot> {
  return apiRequest<UpdaterSnapshot>("/api/v1/updater/state");
}

export function checkForUpdates(): Promise<UpdaterSnapshot> {
  return apiRequest<UpdaterSnapshot>("/api/v1/updater/check", {
    method: "POST",
  });
}

export function updateUpdaterPrefs(payload: {
  auto_check?: boolean;
  ignored_version?: string;
}): Promise<UpdaterSnapshot> {
  return apiRequest<UpdaterSnapshot>("/api/v1/updater/prefs", {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export function startUpdateDownload(): Promise<UpdaterSnapshot> {
  return apiRequest<UpdaterSnapshot>("/api/v1/updater/download", {
    method: "POST",
  });
}

export function cancelUpdateDownload(): Promise<UpdaterSnapshot> {
  return apiRequest<UpdaterSnapshot>("/api/v1/updater/download/cancel", {
    method: "POST",
  });
}

export async function installDownloadedUpdate(): Promise<void> {
  if (!isTauri()) {
    throw new Error("请在桌面端应用内启动安装程序");
  }
  await invoke("install_downloaded_update");
}
