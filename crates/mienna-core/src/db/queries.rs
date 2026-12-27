use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
};

use rand::seq::IndexedRandom;
use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    archive::{natural_cmp, PageMeta, SourceType},
    error::{CoreError, CoreResult},
    metadata::{apply_auto_metadata_to_work, extract_metadata_for_source},
    new_sync_uid, now_unix_ms,
};

const RANDOM_COOLDOWN_WINDOW_MS: i64 = 60 * 60 * 1000; // 1 小时
const RANDOM_COOLDOWN_MAX_ENTRIES: i64 = 50; // 对齐 Mihon Vienna：作品级 50 部冷却上限
pub const DEFAULT_CHAPTER_DISPLAY_MODE_SETTING_KEY: &str = "default_chapter_display_mode";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GlobalChapterDisplayModeResponse {
    pub default_mode: String,
    pub effective_mode: String,
    pub total_works: i64,
    pub original_only_works: i64,
}

const CHAPTER_SELECT_COLUMNS: &str = "
    c.id, c.sync_uid, c.work_id, w.root_id,
    COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
    c.rel_path,
    cfld.id AS folder_id,
    c.folder_rel_path,
    CASE WHEN cfld.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(cfld.translated_title), ''), cfld.original_title) ELSE NULL END AS folder_display_title,
    c.source_type, c.original_title, c.translated_title,
    COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
    c.page_count, c.read_page, c.is_read, c.last_read_at,
    c.marked_read_at, c.last_opened_at,
    CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END AS is_good_doujin,
    gd.marked_at AS good_doujin_at,
    CASE WHEN cf.chapter_id IS NOT NULL THEN 1 ELSE 0 END AS is_flagged,
    cf.marked_at AS flagged_at,
    c.file_size, c.file_mtime, c.updated_at,
    MAX(c.updated_at, COALESCE(c.custom_cover_updated_at, 0)) AS cover_version,
    c.custom_order";

#[derive(Debug, Clone, Serialize)]
pub struct LibraryRootItem {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub watch_enabled: bool,
    pub last_scan_at: Option<i64>,
    pub work_count: i64,
    pub chapter_count: i64,
    pub nested_under_root_id: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadStatusFilter {
    #[default]
    All,
    #[serde(alias = "unread")]
    Remaining,
    #[serde(alias = "reading")]
    InProgress,
    #[serde(alias = "read")]
    Finished,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MarkFilterMode {
    #[default]
    None,
    GoodDoujin,
    Flagged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkSort {
    #[default]
    #[serde(alias = "updated_desc")]
    Updated,
    LastOpened,
    #[serde(alias = "recent_read_desc")]
    LastRead,
    FinishedAt,
    GoodDoujinAt,
    FlaggedAt,
    #[serde(alias = "title_asc")]
    Title,
    #[serde(alias = "chapters_desc")]
    Chapters,
    #[serde(alias = "rating_desc")]
    Rating,
}

impl WorkSort {
    pub fn default_direction(self) -> SortDirection {
        match self {
            WorkSort::Title => SortDirection::Asc,
            _ => SortDirection::Desc,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WorksQuery {
    pub q: Option<String>,
    #[serde(default)]
    pub status: ReadStatusFilter,
    #[serde(default)]
    pub mark_mode: MarkFilterMode,
    #[serde(default)]
    pub favorite_only: bool,
    pub root_id: Option<i64>,
    pub artist: Option<String>,
    pub tag_id: Option<i64>,
    pub collection_id: Option<i64>,
    pub personal_list_id: Option<i64>,
    pub min_rating: Option<f64>,
    #[serde(default)]
    pub sort: WorkSort,
    pub sort_dir: Option<SortDirection>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TagItem {
    pub id: i64,
    pub namespace: String,
    pub name: String,
    pub work_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CollectionItem {
    pub id: i64,
    pub sync_uid: String,
    pub name: String,
    pub sort_order: i64,
    pub work_count: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct FilterCounts {
    pub all: i64,
    pub remaining: i64,
    pub in_progress: i64,
    pub finished: i64,
    pub good_doujin: i64,
    pub flagged: i64,
    pub favorite: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkSummary {
    pub id: i64,
    pub sync_uid: String,
    pub root_id: i64,
    pub rel_path: String,
    pub is_single_chapter: bool,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub display_title: String,
    pub artist: Option<String>,
    pub circle: Option<String>,
    pub rating: Option<f64>,
    pub favorite: bool,
    pub reading_mode: String,
    pub spread_offset: i64,
    pub chapter_sort_mode: String,
    pub chapter_sort_dir: String,
    pub chapter_display_mode: String,
    pub chapter_count: i64,
    pub read_chapter_count: i64,
    pub unread_count: i64,
    pub good_doujin_count: i64,
    pub flagged_count: i64,
    pub read_status: String,
    pub last_read_at: Option<i64>,
    pub last_opened_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub good_doujin_at: Option<i64>,
    pub flagged_at: Option<i64>,
    pub hidden_at: Option<i64>,
    pub first_chapter_id: i64,
    pub resume_chapter_id: i64,
    pub cover_version: i64,
    pub date_added: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_chapter_title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChapterPersonalListBadge {
    pub id: i64,
    pub name: String,
    pub color_key: String,
    pub icon_key: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorksListResponse {
    pub items: Vec<WorkSummary>,
    pub total: i64,
    pub counts: FilterCounts,
    pub latest_opened_work_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChapterItem {
    pub id: i64,
    pub sync_uid: String,
    pub work_id: i64,
    pub root_id: i64,
    pub work_title: String,
    pub rel_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_rel_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_display_title: Option<String>,
    pub source_type: String,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub display_title: String,
    pub page_count: i64,
    pub read_page: i64,
    pub is_read: bool,
    pub last_read_at: Option<i64>,
    pub marked_read_at: Option<i64>,
    pub last_opened_at: Option<i64>,
    pub is_good_doujin: bool,
    pub good_doujin_at: Option<i64>,
    pub is_flagged: bool,
    pub flagged_at: Option<i64>,
    pub file_size: i64,
    pub file_mtime: i64,
    pub updated_at: i64,
    pub cover_version: i64,
    pub custom_order: i64,
    pub personal_lists: Vec<ChapterPersonalListBadge>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChapterFolderItem {
    pub id: i64,
    pub sync_uid: String,
    pub work_id: i64,
    pub rel_path: String,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub display_title: String,
    pub episode_count: i64,
    pub read_episode_count: i64,
    pub unread_episode_count: i64,
    pub in_progress_episode_count: i64,
    pub good_doujin_count: i64,
    pub flagged_count: i64,
    pub latest_file_mtime: i64,
    pub last_read_at: Option<i64>,
    pub last_opened_at: Option<i64>,
    pub cover_version: i64,
    pub custom_order: i64,
    pub first_chapter_id: i64,
    pub resume_chapter_id: i64,
    pub personal_lists: Vec<ChapterPersonalListBadge>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkDetailResponse {
    pub work: WorkSummary,
    pub root_path: String,
    pub chapters: Vec<ChapterItem>,
    pub folders: Vec<ChapterFolderItem>,
    pub tags: Vec<TagItem>,
    pub collection_ids: Vec<i64>,
    pub work_personal_lists: Vec<ChapterPersonalListBadge>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChaptersListResponse {
    pub items: Vec<ChapterItem>,
    pub total: i64,
    pub counts: FilterCounts,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthorGroupItem {
    pub name: String,
    pub work_count: i64,
    pub chapter_count: i64,
    pub unread_count: i64,
    pub cover_work_id: i64,
    pub cover_version: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TreeFolderNode {
    pub name: String,
    pub rel_path: String,
    pub chapter_count: i64,
    pub work_id: Option<i64>,
    pub cover_chapter_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DirectoryTreeResponse {
    pub root_id: i64,
    pub root_name: String,
    pub prefix: String,
    pub folders: Vec<TreeFolderNode>,
    pub chapters: Vec<ChapterItem>,
}

#[derive(Debug, Clone)]
pub struct ChapterDiskLocation {
    pub chapter_id: i64,
    pub work_id: i64,
    pub root_path: PathBuf,
    pub rel_path: String,
    pub abs_path: PathBuf,
    pub source_type: SourceType,
    pub file_mtime: i64,
    pub content_hash: Option<String>,
    pub page_count: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WorkPatchRequest {
    pub favorite: Option<bool>,
    pub reading_mode: Option<String>,
    pub spread_offset: Option<i64>,
    pub translated_title: Option<String>,
    pub rating: Option<f64>,
    #[serde(default)]
    pub clear_rating: bool,
    pub artist: Option<String>,
    pub circle: Option<String>,
    pub chapter_sort_mode: Option<String>,
    pub chapter_sort_dir: Option<String>,
    pub chapter_display_mode: Option<String>,
    #[serde(default)]
    pub apply_chapter_prefs_to_all: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReorderWorkEntry {
    /// `"chapter"` | `"folder"`
    pub kind: String,
    pub id: i64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ReorderWorkChaptersRequest {
    #[serde(default)]
    pub chapter_ids: Vec<i64>,
    #[serde(default)]
    pub entries: Vec<ReorderWorkEntry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct FolderPatchRequest {
    pub translated_title: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BatchFolderRequest {
    /// `"set_read_state"` | `"set_good_doujin"` | `"set_flag"` | `"add_to_personal_lists"` | `"set_personal_lists"`
    pub action: String,
    pub is_read: Option<bool>,
    pub active: Option<bool>,
    #[serde(default)]
    pub list_ids: Vec<i64>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BatchWorksRequest {
    pub work_ids: Vec<i64>,
    /// `"set_read_state"` | `"add_to_collections"` | `"set_collections"` | `"add_to_personal_lists"` | `"set_hidden"` | `"trash"`
    pub action: String,
    pub is_read: Option<bool>,
    pub hidden: Option<bool>,
    #[serde(default)]
    pub collection_ids: Vec<i64>,
    #[serde(default)]
    pub list_ids: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BatchChaptersRequest {
    pub chapter_ids: Vec<i64>,
    /// `"set_read_state"` | `"set_good_doujin"` | `"add_to_personal_lists"` | `"trash"`
    pub action: String,
    pub is_read: Option<bool>,
    pub active: Option<bool>,
    #[serde(default)]
    pub list_ids: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChapterSnapshotEntry {
    pub chapter_id: i64,
    #[serde(default)]
    pub restore_read_state: bool,
    pub is_read: Option<bool>,
    pub read_page: Option<i64>,
    pub marked_read_at: Option<i64>,
    pub last_read_at: Option<i64>,
    pub is_good_doujin: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RestoreChaptersSnapshotRequest {
    pub items: Vec<ChapterSnapshotEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BatchMutationResponse {
    pub affected: usize,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ChapterPatchRequest {
    pub translated_title: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RandomPoolKind {
    #[default]
    Filtered,
    GoodDoujin,
    InWork,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RandomPickRequest {
    #[serde(default)]
    pub pool: RandomPoolKind,
    pub q: Option<String>,
    #[serde(default)]
    pub status: ReadStatusFilter,
    #[serde(default)]
    pub mark_mode: MarkFilterMode,
    #[serde(default)]
    pub favorite_only: bool,
    pub root_id: Option<i64>,
    pub artist: Option<String>,
    pub tag_id: Option<i64>,
    pub collection_id: Option<i64>,
    pub personal_list_id: Option<i64>,
    pub min_rating: Option<f64>,
    pub work_id: Option<i64>,
    /// 当未显式传入 `collection_id` 时，按 Mihon `LocalRandomScope` 锚定此作品所属分类书架。
    pub anchor_work_id: Option<i64>,
    pub exclude_work_id: Option<i64>,
    pub exclude_chapter_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RandomPickResponse {
    pub pool: RandomPoolKind,
    pub work_id: i64,
    pub chapter_id: i64,
    pub work_title: String,
    pub chapter_title: String,
    pub read_page: i64,
    pub page_count: i64,
    pub is_read: bool,
    pub cooldown_reset: bool,
    pub candidate_works: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct HiddenWorkItem {
    pub id: i64,
    pub root_id: i64,
    pub root_name: String,
    pub rel_path: String,
    pub display_title: String,
    pub chapter_count: i64,
    pub hidden_at: i64,
}

// ============================================================
// Library Roots
// ============================================================

fn normalize_path_for_compare(p: &str) -> String {
    let clean = strip_windows_verbatim_prefix(p)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    #[cfg(target_os = "windows")]
    {
        clean.to_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        clean
    }
}

fn is_strict_subpath(child: &str, parent: &str) -> bool {
    let c = normalize_path_for_compare(child);
    let p = normalize_path_for_compare(parent);
    if c.len() <= p.len() {
        return false;
    }
    c.starts_with(&p) && c.as_bytes().get(p.len()) == Some(&b'/')
}

pub fn list_roots(conn: &Connection) -> CoreResult<Vec<LibraryRootItem>> {
    let mut stmt = conn.prepare(
        "SELECT r.id, r.path, r.name, r.watch_enabled, r.last_scan_at,
                (SELECT COUNT(1) FROM works w WHERE w.root_id = r.id AND w.deleted_at IS NULL AND w.hidden_at IS NULL) AS work_count,
                (SELECT COUNT(1) FROM chapters c JOIN works w ON w.id = c.work_id
                 WHERE w.root_id = r.id AND w.deleted_at IS NULL AND w.hidden_at IS NULL AND c.deleted_at IS NULL) AS chapter_count
         FROM library_roots r
         ORDER BY r.id ASC",
    )?;
    let mut rows = stmt
        .query_map([], |row| {
            Ok(LibraryRootItem {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                watch_enabled: row.get::<_, i64>(3)? != 0,
                last_scan_at: row.get(4)?,
                work_count: row.get(5)?,
                chapter_count: row.get(6)?,
                nested_under_root_id: None,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let snapshot: Vec<(i64, String)> = rows.iter().map(|r| (r.id, r.path.clone())).collect();
    for item in &mut rows {
        item.nested_under_root_id = snapshot
            .iter()
            .find(|(oid, opath)| *oid != item.id && is_strict_subpath(&item.path, opath))
            .map(|(oid, _)| *oid);
    }

    Ok(rows)
}

pub fn create_root(
    conn: &Connection,
    path: &str,
    name: Option<&str>,
    watch_enabled: bool,
) -> CoreResult<LibraryRootItem> {
    let canonical = std::fs::canonicalize(path)
        .unwrap_or_else(|_| PathBuf::from(path.trim()));
    if !canonical.exists() || !canonical.is_dir() {
        return Err(CoreError::InvalidInput(format!(
            "目录不存在或不可访问: {path}"
        )));
    }
    // Windows 下 canonicalize 会附带 `\\?\` 前缀，去掉以便界面展示和路径一致
    let clean_path = strip_windows_verbatim_prefix(&canonical.display().to_string());
    let display_name = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            PathBuf::from(&clean_path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&clean_path)
                .to_string()
        });

    let existing_roots = list_roots(conn)?;
    let new_norm = normalize_path_for_compare(&clean_path);
    for ex in &existing_roots {
        let ex_norm = normalize_path_for_compare(&ex.path);
        if ex_norm == new_norm {
            return Err(CoreError::Conflict("该书库根目录已存在".to_string()));
        }
        if is_strict_subpath(&clean_path, &ex.path) {
            return Err(CoreError::Conflict(format!(
                "该目录已包含在现有书库根目录「{}」内，无需重复添加子目录",
                ex.name
            )));
        }
        if is_strict_subpath(&ex.path, &clean_path) {
            return Err(CoreError::Conflict(format!(
                "该目录包含已有子根目录「{}」，请先移除重叠子目录后再添加父目录",
                ex.name
            )));
        }
    }

    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)",
        params![clean_path, display_name, i64::from(watch_enabled), now],
    )?;
    let id = conn.last_insert_rowid();

    Ok(LibraryRootItem {
        id,
        path: clean_path,
        name: display_name,
        watch_enabled,
        last_scan_at: None,
        work_count: 0,
        chapter_count: 0,
        nested_under_root_id: None,
    })
}

pub fn update_root(
    conn: &Connection,
    root_id: i64,
    name: Option<&str>,
    watch_enabled: Option<bool>,
) -> CoreResult<LibraryRootItem> {
    let exists: Option<i64> = conn
        .query_row("SELECT id FROM library_roots WHERE id = ?1", [root_id], |r| r.get(0))
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到根目录 id={root_id}")));
    }

    let now = now_unix_ms();
    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        conn.execute(
            "UPDATE library_roots SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![n, now, root_id],
        )?;
    }
    if let Some(w) = watch_enabled {
        conn.execute(
            "UPDATE library_roots SET watch_enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![i64::from(w), now, root_id],
        )?;
    }

    list_roots(conn)?
        .into_iter()
        .find(|r| r.id == root_id)
        .ok_or_else(|| CoreError::NotFound(format!("未找到根目录 id={root_id}")))
}

pub fn delete_root(conn: &Connection, root_id: i64) -> CoreResult<()> {
    let affected = conn.execute("DELETE FROM library_roots WHERE id = ?1", [root_id])?;
    if affected == 0 {
        return Err(CoreError::NotFound(format!("未找到根目录 id={root_id}")));
    }
    Ok(())
}

fn strip_windows_verbatim_prefix(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = p.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        p.to_string()
    }
}

// ============================================================
// Works & Chapters 同源查询
// ============================================================

fn work_scope_cte_and_params(
    query: &WorksQuery,
    include_mark_and_favorite: bool,
) -> (String, Vec<Value>) {
    let mut clauses = vec![
        "w.deleted_at IS NULL".to_string(),
        "w.hidden_at IS NULL".to_string(),
    ];
    let mut bind_values: Vec<Value> = Vec::new();

    if let Some(root_id) = query.root_id {
        clauses.push("w.root_id = ?".to_string());
        bind_values.push(Value::Integer(root_id));
    }
    if include_mark_and_favorite {
        if query.favorite_only {
            clauses.push("w.favorite = 1".to_string());
        }
        match query.mark_mode {
            MarkFilterMode::None => {}
            MarkFilterMode::GoodDoujin => {
                clauses.push(
                    "EXISTS (SELECT 1 FROM good_doujins gd JOIN chapters c_gd ON c_gd.id = gd.chapter_id WHERE gd.work_id = w.id AND gd.deleted_at IS NULL AND c_gd.deleted_at IS NULL)"
                        .to_string(),
                );
            }
            MarkFilterMode::Flagged => {
                clauses.push(
                    "EXISTS (SELECT 1 FROM chapter_flags cf JOIN chapters c_cf ON c_cf.id = cf.chapter_id WHERE cf.work_id = w.id AND cf.deleted_at IS NULL AND c_cf.deleted_at IS NULL)"
                        .to_string(),
                );
            }
        }
    }
    if let Some(artist) = query.artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if artist == "未分类" {
            clauses.push("(w.artist IS NULL OR TRIM(w.artist) = '')".to_string());
        } else {
            clauses.push("w.artist = ?".to_string());
            bind_values.push(Value::Text(artist.to_string()));
        }
    }
    if let Some(tag_id) = query.tag_id {
        clauses.push(
            "EXISTS (SELECT 1 FROM work_tags wt WHERE wt.work_id = w.id AND wt.tag_id = ?)"
                .to_string(),
        );
        bind_values.push(Value::Integer(tag_id));
    }
    if let Some(collection_id) = query.collection_id {
        clauses.push(
            "EXISTS (SELECT 1 FROM collection_items ci JOIN collections col ON col.id = ci.collection_id WHERE ci.work_id = w.id AND ci.collection_id = ? AND ci.deleted_at IS NULL AND col.deleted_at IS NULL)"
                .to_string(),
        );
        bind_values.push(Value::Integer(collection_id));
    }
    if include_mark_and_favorite {
        if let Some(personal_list_id) = query.personal_list_id {
            clauses.push(
                "EXISTS (SELECT 1 FROM personal_list_items pli JOIN personal_lists pl ON pl.id = pli.list_id LEFT JOIN chapters c_pli ON c_pli.id = pli.chapter_id WHERE pli.work_id = w.id AND pli.list_id = ? AND pli.deleted_at IS NULL AND pl.deleted_at IS NULL AND (pli.chapter_id IS NULL OR (c_pli.id IS NOT NULL AND c_pli.deleted_at IS NULL)))"
                    .to_string(),
            );
            bind_values.push(Value::Integer(personal_list_id));
        }
    }
    if let Some(min_rating) = query.min_rating {
        clauses.push("COALESCE(w.rating, 0) >= ?".to_string());
        bind_values.push(Value::Real(min_rating));
    }
    if let Some(q) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let pattern = format!("%{}%", q.to_lowercase());
        clauses.push(
            "(LOWER(w.original_title) LIKE ? \
             OR LOWER(COALESCE(w.translated_title, '')) LIKE ? \
             OR LOWER(COALESCE(w.artist, '')) LIKE ? \
             OR LOWER(COALESCE(w.circle, '')) LIKE ? \
             OR LOWER(w.rel_path) LIKE ? \
             OR EXISTS (SELECT 1 FROM chapters c_q WHERE c_q.work_id = w.id AND c_q.deleted_at IS NULL AND (LOWER(c_q.original_title) LIKE ? OR LOWER(COALESCE(c_q.translated_title, '')) LIKE ?)) \
             OR EXISTS (SELECT 1 FROM chapter_folders f_q WHERE f_q.work_id = w.id AND f_q.deleted_at IS NULL AND (LOWER(f_q.original_title) LIKE ? OR LOWER(COALESCE(f_q.translated_title, '')) LIKE ?)) \
             OR EXISTS (SELECT 1 FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE wt.work_id = w.id AND LOWER(t.name) LIKE ?))"
                .to_string(),
        );
        for _ in 0..10 {
            bind_values.push(Value::Text(pattern.clone()));
        }
    }

    let flagged_at_expr = if let Some(lid) = query.personal_list_id {
        format!(
            "(SELECT MAX(pli_ts.added_at)
              FROM personal_list_items pli_ts
              LEFT JOIN chapters c_ts ON c_ts.id = pli_ts.chapter_id
              WHERE pli_ts.work_id = w.id
                AND pli_ts.list_id = {lid}
                AND pli_ts.deleted_at IS NULL
                AND (pli_ts.chapter_id IS NULL OR (c_ts.id IS NOT NULL AND c_ts.deleted_at IS NULL)))"
        )
    } else {
        "MAX(cf.marked_at)".to_string()
    };

    let where_sql = clauses.join(" AND ");
    let cte = format!(
        "WITH scoped_works AS (
            SELECT
                w.id,
                w.sync_uid,
                w.root_id,
                w.rel_path,
                w.is_single_chapter,
                w.original_title,
                w.translated_title,
                CASE
                    WHEN w.is_single_chapter = 1 THEN COALESCE(NULLIF(TRIM(MAX(c.translated_title)), ''), NULLIF(TRIM(w.translated_title), ''), w.original_title)
                    ELSE COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title)
                END AS display_title,
                w.artist,
                w.circle,
                w.rating,
                w.favorite,
                w.reading_mode,
                w.spread_offset,
                w.chapter_sort_mode,
                w.chapter_sort_dir,
                w.chapter_display_mode,
                w.hidden_at,
                COALESCE(NULLIF(w.date_added, 0), w.created_at) AS date_added,
                MAX(w.updated_at, COALESCE(w.custom_cover_updated_at, 0)) AS cover_version,
                w.updated_at,
                COUNT(c.id) AS chapter_count,
                SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) AS read_chapter_count,
                SUM(CASE WHEN c.is_read = 1 OR c.read_page >= 2 THEN 1 ELSE 0 END) AS started_chapter_count,
                SUM(CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END) AS good_doujin_count,
                SUM(CASE WHEN cf.chapter_id IS NOT NULL THEN 1 ELSE 0 END) AS flagged_count,
                MAX(CASE WHEN c.is_read = 1 OR c.read_page >= 2 THEN c.last_read_at ELSE NULL END) AS last_read_at,
                MAX(CASE WHEN c.last_opened_at IS NULL AND c.last_read_at IS NULL THEN NULL ELSE MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) END) AS last_opened_at,
                CASE
                    WHEN COUNT(c.id) > 0 AND SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) = COUNT(c.id)
                    THEN MAX(COALESCE(c.marked_read_at, c.last_read_at, c.updated_at))
                    ELSE NULL
                END AS finished_at,
                MAX(gd.marked_at) AS good_doujin_at,
                {flagged_at_expr} AS flagged_at,
                0 AS first_chapter_id,
                0 AS resume_chapter_id
            FROM chapters c
            JOIN works w ON w.id = c.work_id
            LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
            LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
            WHERE {where_sql} AND c.deleted_at IS NULL
            GROUP BY w.id
        ),
        classified AS (
            SELECT
                sw.*,
                (sw.chapter_count - sw.read_chapter_count) AS unread_count,
                CASE
                    WHEN sw.chapter_count > 0 AND sw.read_chapter_count = sw.chapter_count THEN 'finished'
                    WHEN sw.started_chapter_count > 0 THEN 'in_progress'
                    ELSE 'unread'
                END AS read_status
            FROM scoped_works sw
        )"
    );

    (cte, bind_values)
}

fn map_work_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkSummary> {
    let updated_at: i64 = row.get("updated_at")?;
    Ok(WorkSummary {
        id: row.get("id")?,
        sync_uid: row.get("sync_uid")?,
        root_id: row.get("root_id")?,
        rel_path: row.get("rel_path")?,
        is_single_chapter: row.get::<_, i64>("is_single_chapter")? != 0,
        original_title: row.get("original_title")?,
        translated_title: row.get("translated_title")?,
        display_title: row.get("display_title")?,
        artist: row.get("artist")?,
        circle: row.get("circle")?,
        rating: row.get("rating")?,
        favorite: row.get::<_, i64>("favorite")? != 0,
        reading_mode: row.get("reading_mode")?,
        spread_offset: row.get("spread_offset")?,
        chapter_sort_mode: row.get("chapter_sort_mode")?,
        chapter_sort_dir: row.get("chapter_sort_dir")?,
        chapter_display_mode: row.get("chapter_display_mode")?,
        chapter_count: row.get("chapter_count")?,
        read_chapter_count: row.get("read_chapter_count")?,
        unread_count: row.get("unread_count")?,
        good_doujin_count: row.get("good_doujin_count")?,
        flagged_count: row.get("flagged_count")?,
        read_status: row.get("read_status")?,
        last_read_at: row.get("last_read_at")?,
        last_opened_at: row.get("last_opened_at")?,
        finished_at: row.get("finished_at")?,
        good_doujin_at: row.get("good_doujin_at")?,
        flagged_at: row.get("flagged_at")?,
        hidden_at: row.get("hidden_at")?,
        first_chapter_id: row.get("first_chapter_id")?,
        resume_chapter_id: row.get("resume_chapter_id")?,
        cover_version: row.get("cover_version")?,
        date_added: row.get("date_added")?,
        updated_at,
        matched_chapter_title: None,
    })
}

pub fn list_works(conn: &Connection, query: &WorksQuery) -> CoreResult<WorksListResponse> {
    // 1) 单次拉取同源作用域下的全部作品聚合行，直接内存计算状态计数并筛选，避免 4 次重复执行 CTE 与 2500+ 相关子查询
    let (cte_counts, params_counts) = work_scope_cte_and_params(query, true);
    let list_sql = format!(
        "{cte_counts}
         SELECT * FROM classified"
    );
    let mut stmt = conn.prepare(&list_sql)?;
    let scoped_all = stmt
        .query_map(params_from_iter(params_counts.iter()), map_work_row)?
        .collect::<Result<Vec<_>, _>>()?;

    let mut all_cnt = 0_i64;
    let mut remaining_cnt = 0_i64;
    let mut in_progress_cnt = 0_i64;
    let mut finished_cnt = 0_i64;
    for w in &scoped_all {
        all_cnt += 1;
        if w.read_status == "finished" {
            finished_cnt += 1;
        } else if w.chapter_count > 0 {
            remaining_cnt += 1;
            if w.read_status == "in_progress" {
                in_progress_cnt += 1;
            }
        }
    }

    // 2) 好本子 / 标记 / 收藏计数与最近打开作品 ID：无标记筛选时直接复用 scoped_all 零额外查询；
    //    有标记筛选时仅补一次轻量化不含篇目子查询的统计查询。
    let has_mark_scope = query.favorite_only
        || !matches!(query.mark_mode, MarkFilterMode::None)
        || query.personal_list_id.is_some();

    let (gd_cnt, flag_cnt, fav_cnt, latest_opened_work_id) = if !has_mark_scope {
        let mut gd = 0_i64;
        let mut flg = 0_i64;
        let mut fav = 0_i64;
        let mut latest_pair: Option<(i64, i64)> = None;
        for w in &scoped_all {
            if w.good_doujin_count > 0 {
                gd += 1;
            }
            if w.flagged_count > 0 {
                flg += 1;
            }
            if w.favorite {
                fav += 1;
            }
            if let Some(ts) = w.last_opened_at {
                if latest_pair.is_none_or(|(best_ts, best_id)| ts > best_ts || (ts == best_ts && w.id > best_id)) {
                    latest_pair = Some((ts, w.id));
                }
            }
        }
        (gd, flg, fav, latest_pair.map(|(_, id)| id))
    } else {
        let (cte_marks, params_marks) = work_scope_cte_and_params(query, false);
        let marks_sql = format!(
            "{cte_marks}
             SELECT
                COALESCE(SUM(CASE WHEN good_doujin_count > 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN flagged_count > 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END), 0),
                (SELECT id FROM classified
                 WHERE last_opened_at IS NOT NULL
                 ORDER BY last_opened_at DESC, id DESC
                 LIMIT 1)
             FROM classified"
        );
        conn.query_row(
            &marks_sql,
            params_from_iter(params_marks.iter()),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?
    };

    let counts = FilterCounts {
        all: all_cnt,
        remaining: remaining_cnt,
        in_progress: in_progress_cnt,
        finished: finished_cnt,
        good_doujin: gd_cnt,
        flagged: flag_cnt,
        favorite: fav_cnt,
    };

    let total = match query.status {
        ReadStatusFilter::All => counts.all,
        ReadStatusFilter::Remaining => counts.remaining,
        ReadStatusFilter::InProgress => counts.in_progress,
        ReadStatusFilter::Finished => counts.finished,
    };

    let mut all_items: Vec<WorkSummary> = match query.status {
        ReadStatusFilter::All => scoped_all,
        ReadStatusFilter::Remaining => scoped_all
            .into_iter()
            .filter(|w| w.chapter_count > 0 && w.read_status != "finished")
            .collect(),
        ReadStatusFilter::InProgress => scoped_all
            .into_iter()
            .filter(|w| w.read_status == "in_progress")
            .collect(),
        ReadStatusFilter::Finished => scoped_all
            .into_iter()
            .filter(|w| w.read_status == "finished")
            .collect(),
    };

    let dir = query.sort_dir.unwrap_or_else(|| query.sort.default_direction());

    let cmp_title = |a: &WorkSummary, b: &WorkSummary| -> std::cmp::Ordering {
        let base = crate::sort::compare_title_natural(&a.original_title, &b.original_title)
            .then_with(|| a.id.cmp(&b.id));
        match dir {
            SortDirection::Asc => base,
            SortDirection::Desc => base.reverse(),
        }
    };
    let cmp_opt_ts = |a: &WorkSummary,
                      b: &WorkSummary,
                      av: Option<i64>,
                      bv: Option<i64>|
     -> std::cmp::Ordering {
        let a_valid = av.filter(|&v| v > 0);
        let b_valid = bv.filter(|&v| v > 0);
        match (a_valid, b_valid) {
            (Some(ta), Some(tb)) => {
                let ord = match dir {
                    SortDirection::Asc => ta.cmp(&tb),
                    SortDirection::Desc => tb.cmp(&ta),
                };
                ord.then_with(|| cmp_title(a, b))
            }
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => cmp_title(a, b),
        }
    };

    all_items.sort_by(|a, b| match query.sort {
        WorkSort::Title => cmp_title(a, b),
        WorkSort::Chapters => {
            let ord = match dir {
                SortDirection::Asc => a.chapter_count.cmp(&b.chapter_count),
                SortDirection::Desc => b.chapter_count.cmp(&a.chapter_count),
            };
            ord.then_with(|| cmp_title(a, b))
        }
        WorkSort::Updated => cmp_opt_ts(a, b, Some(a.date_added), Some(b.date_added)),
        WorkSort::LastOpened => cmp_opt_ts(a, b, a.last_opened_at, b.last_opened_at),
        WorkSort::LastRead => cmp_opt_ts(a, b, a.last_read_at, b.last_read_at),
        WorkSort::FinishedAt => cmp_opt_ts(a, b, a.finished_at, b.finished_at),
        WorkSort::GoodDoujinAt => cmp_opt_ts(a, b, a.good_doujin_at, b.good_doujin_at),
        WorkSort::FlaggedAt => cmp_opt_ts(a, b, a.flagged_at, b.flagged_at),
        WorkSort::Rating => match (a.rating, b.rating) {
            (Some(ra), Some(rb)) => {
                let ord = match dir {
                    SortDirection::Asc => ra.total_cmp(&rb),
                    SortDirection::Desc => rb.total_cmp(&ra),
                };
                ord.then_with(|| cmp_title(a, b))
            }
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => cmp_title(a, b),
        },
    });

    let offset = query.offset.unwrap_or(0);
    let limit = query.limit.unwrap_or(1000).min(5000);
    let mut items: Vec<WorkSummary> = all_items.into_iter().skip(offset).take(limit).collect();

    // 单次扫描 chapters 批量回填本页作品的 first_chapter_id 与 resume_chapter_id（替代每作品 5 次相关子查询）
    if !items.is_empty() {
        #[derive(Default)]
        struct ChapterPick {
            first_rel: Option<String>,
            first_id: i64,
            unread_ts_best: i64,
            unread_ts_id: i64,
            unread_rel: Option<String>,
            unread_rel_id: i64,
            any_ts_best: i64,
            any_ts_id: i64,
        }

        let needed_ids: std::collections::HashSet<i64> = items.iter().map(|w| w.id).collect();
        let mut picks: HashMap<i64, ChapterPick> = HashMap::with_capacity(needed_ids.len());
        let mut cstmt = conn.prepare(
            "SELECT work_id, id, rel_path, is_read,
                    MAX(COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0)) AS touch_ts
             FROM chapters
             WHERE deleted_at IS NULL",
        )?;
        let rows = cstmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)? != 0,
                r.get::<_, i64>(4)?,
            ))
        })?;
        for row in rows.flatten() {
            let (wid, cid, rel, is_read, ts) = row;
            if !needed_ids.contains(&wid) {
                continue;
            }
            let entry = picks.entry(wid).or_default();
            if entry.first_rel.as_deref().is_none_or(|cur| rel.as_str() < cur) {
                entry.first_id = cid;
                entry.first_rel = Some(rel.clone());
            }
            if !is_read {
                if ts > 0 && ts > entry.unread_ts_best {
                    entry.unread_ts_best = ts;
                    entry.unread_ts_id = cid;
                }
                if entry.unread_rel.as_deref().is_none_or(|cur| rel.as_str() < cur) {
                    entry.unread_rel_id = cid;
                    entry.unread_rel = Some(rel);
                }
            }
            if ts > 0 && ts > entry.any_ts_best {
                entry.any_ts_best = ts;
                entry.any_ts_id = cid;
            }
        }
        for w in &mut items {
            if let Some(p) = picks.get(&w.id) {
                w.first_chapter_id = p.first_id;
                w.resume_chapter_id = if p.unread_ts_id != 0 {
                    p.unread_ts_id
                } else if p.unread_rel_id != 0 {
                    p.unread_rel_id
                } else if p.any_ts_id != 0 {
                    p.any_ts_id
                } else {
                    p.first_id
                };
            }
        }
    }

    // 若携带搜索词且某作品主标题未直接命中，则批量反查其首个命中的篇目标题（对齐 Mihon 搜索命中角标）
    if let Some(q_raw) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let q_lower = q_raw.to_lowercase();
        let need_chapter_hint: Vec<i64> = items
            .iter()
            .filter(|w| {
                !w.display_title.to_lowercase().contains(&q_lower)
                    && !w.original_title.to_lowercase().contains(&q_lower)
            })
            .map(|w| w.id)
            .collect();
        if !need_chapter_hint.is_empty() {
            let placeholders = vec!["?"; need_chapter_hint.len()].join(", ");
            let pattern = format!("%{q_lower}%");
            let mut first_hit: HashMap<i64, String> = HashMap::new();

            // 1) 优先命中子文件夹标题/译名
            let folder_hint_sql = format!(
                "SELECT f.work_id, COALESCE(NULLIF(TRIM(f.translated_title), ''), f.original_title) AS f_title
                 FROM chapter_folders f
                 WHERE f.deleted_at IS NULL
                   AND f.work_id IN ({placeholders})
                   AND (LOWER(f.original_title) LIKE ? OR LOWER(COALESCE(f.translated_title, '')) LIKE ?)
                 ORDER BY f.work_id ASC, f.id ASC"
            );
            let mut fbind: Vec<Value> = need_chapter_hint.iter().copied().map(Value::Integer).collect();
            fbind.push(Value::Text(pattern.clone()));
            fbind.push(Value::Text(pattern.clone()));
            let mut fstmt = conn.prepare(&folder_hint_sql)?;
            let frows = fstmt.query_map(params_from_iter(fbind.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?;
            for pair in frows.flatten() {
                first_hit.entry(pair.0).or_insert(pair.1);
            }

            // 2) 回退命中篇目标题/译名
            let hint_sql = format!(
                "SELECT c.work_id, COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS ch_title
                 FROM chapters c
                 WHERE c.deleted_at IS NULL
                   AND c.work_id IN ({placeholders})
                   AND (LOWER(c.original_title) LIKE ? OR LOWER(COALESCE(c.translated_title, '')) LIKE ?)
                 ORDER BY c.work_id ASC, c.id ASC"
            );
            let mut bind: Vec<Value> = need_chapter_hint.into_iter().map(Value::Integer).collect();
            bind.push(Value::Text(pattern.clone()));
            bind.push(Value::Text(pattern));
            let mut hstmt = conn.prepare(&hint_sql)?;
            let rows = hstmt.query_map(params_from_iter(bind.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })?;
            for pair in rows.flatten() {
                first_hit.entry(pair.0).or_insert(pair.1);
            }
            for w in &mut items {
                if let Some(title) = first_hit.remove(&w.id) {
                    w.matched_chapter_title = Some(title);
                }
            }
        }
    }

    Ok(WorksListResponse {
        items,
        total,
        counts,
        latest_opened_work_id,
    })
}

pub fn get_work_detail(conn: &Connection, work_id: i64) -> CoreResult<WorkDetailResponse> {
    let sql = "WITH scoped_works AS (
        SELECT
            w.id,
            w.sync_uid,
            w.root_id,
            w.rel_path,
            w.is_single_chapter,
            w.original_title,
            w.translated_title,
            CASE
                WHEN w.is_single_chapter = 1 THEN COALESCE(NULLIF(TRIM(MAX(c.translated_title)), ''), NULLIF(TRIM(w.translated_title), ''), w.original_title)
                ELSE COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title)
            END AS display_title,
            w.artist,
            w.circle,
            w.rating,
            w.favorite,
            w.reading_mode,
            w.spread_offset,
            w.chapter_sort_mode,
            w.chapter_sort_dir,
            w.chapter_display_mode,
            w.hidden_at,
            COALESCE(NULLIF(w.date_added, 0), w.created_at) AS date_added,
            MAX(w.updated_at, COALESCE(w.custom_cover_updated_at, 0)) AS cover_version,
            w.updated_at,
            COUNT(c.id) AS chapter_count,
            SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) AS read_chapter_count,
            SUM(CASE WHEN c.is_read = 1 OR c.read_page >= 2 THEN 1 ELSE 0 END) AS started_chapter_count,
            SUM(CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END) AS good_doujin_count,
            SUM(CASE WHEN cf.chapter_id IS NOT NULL THEN 1 ELSE 0 END) AS flagged_count,
            MAX(CASE WHEN c.is_read = 1 OR c.read_page >= 2 THEN c.last_read_at ELSE NULL END) AS last_read_at,
            MAX(CASE WHEN c.last_opened_at IS NULL AND c.last_read_at IS NULL THEN NULL ELSE MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) END) AS last_opened_at,
            CASE
                WHEN COUNT(c.id) > 0 AND SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) = COUNT(c.id)
                THEN MAX(COALESCE(c.marked_read_at, c.last_read_at, c.updated_at))
                ELSE NULL
            END AS finished_at,
            MAX(gd.marked_at) AS good_doujin_at,
            MAX(cf.marked_at) AS flagged_at,
            (SELECT c1.id FROM chapters c1
             WHERE c1.work_id = w.id AND c1.deleted_at IS NULL
             ORDER BY c1.rel_path ASC LIMIT 1) AS first_chapter_id,
            COALESCE(
                (SELECT c2.id FROM chapters c2
                 WHERE c2.work_id = w.id AND c2.deleted_at IS NULL AND c2.is_read = 0
                   AND MAX(COALESCE(c2.last_opened_at, 0), COALESCE(c2.last_read_at, 0)) > 0
                 ORDER BY MAX(COALESCE(c2.last_opened_at, 0), COALESCE(c2.last_read_at, 0)) DESC LIMIT 1),
                (SELECT c3.id FROM chapters c3
                 WHERE c3.work_id = w.id AND c3.deleted_at IS NULL AND c3.is_read = 0
                 ORDER BY c3.rel_path ASC LIMIT 1),
                (SELECT c4.id FROM chapters c4
                 WHERE c4.work_id = w.id AND c4.deleted_at IS NULL
                   AND MAX(COALESCE(c4.last_opened_at, 0), COALESCE(c4.last_read_at, 0)) > 0
                 ORDER BY MAX(COALESCE(c4.last_opened_at, 0), COALESCE(c4.last_read_at, 0)) DESC LIMIT 1),
                (SELECT c5.id FROM chapters c5
                 WHERE c5.work_id = w.id AND c5.deleted_at IS NULL
                 ORDER BY c5.rel_path ASC LIMIT 1)
            ) AS resume_chapter_id
        FROM works w
        JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
        LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
        LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
        WHERE w.id = ?1 AND w.deleted_at IS NULL
        GROUP BY w.id
    )
    SELECT
        sw.*,
        (sw.chapter_count - sw.read_chapter_count) AS unread_count,
        CASE
            WHEN sw.chapter_count > 0 AND sw.read_chapter_count = sw.chapter_count THEN 'finished'
            WHEN sw.started_chapter_count > 0 THEN 'in_progress'
            ELSE 'unread'
        END AS read_status
    FROM scoped_works sw";

    let mut work = conn
        .query_row(sql, [work_id], map_work_row)
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到作品 id={work_id}")))?;

    let root_path: String = conn.query_row(
        "SELECT path FROM library_roots WHERE id = ?1",
        [work.root_id],
        |row| row.get(0),
    )?;

    let (chapters, folders) = list_chapters_and_folders_for_work(conn, work_id)?;
    // 用已按作品自然序/自定义序排好的 chapters 修正首篇与无记录回退续读篇，
    // 消除 SQL `ORDER BY rel_path ASC LIMIT 1` 把 `10.cbz` 排在 `2.cbz` 前面导致点「开始阅读」跳错话的隐患。
    if let Some(first_ch) = chapters.first() {
        work.first_chapter_id = first_ch.id;
        let latest_unread = chapters
            .iter()
            .filter(|c| !c.is_read)
            .filter_map(|c| {
                let ts = c.last_opened_at.unwrap_or(0).max(c.last_read_at.unwrap_or(0));
                (ts > 0).then_some((ts, c.id))
            })
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, id)| id);
        let first_unread = chapters.iter().find(|c| !c.is_read).map(|c| c.id);
        let latest_any = chapters
            .iter()
            .filter_map(|c| {
                let ts = c.last_opened_at.unwrap_or(0).max(c.last_read_at.unwrap_or(0));
                (ts > 0).then_some((ts, c.id))
            })
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, id)| id);
        work.resume_chapter_id = latest_unread
            .or(first_unread)
            .or(latest_any)
            .unwrap_or(first_ch.id);
    }
    let tags = list_tags_for_work(conn, work_id)?;
    let collection_ids = list_collection_ids_for_work(conn, work_id)?;
    let work_personal_lists = list_work_personal_list_badges(conn, work_id)?;
    Ok(WorkDetailResponse {
        work,
        root_path,
        chapters,
        folders,
        tags,
        collection_ids,
        work_personal_lists,
    })
}

fn list_work_personal_list_badges(
    conn: &Connection,
    work_id: i64,
) -> CoreResult<Vec<ChapterPersonalListBadge>> {
    let mut stmt = conn.prepare(
        "SELECT pl.id, pl.name, pl.color_key, pl.icon_key
         FROM personal_list_items pli
         JOIN personal_lists pl ON pl.id = pli.list_id
         WHERE pli.work_id = ?1
           AND pli.chapter_key = 0
           AND pli.deleted_at IS NULL
           AND pl.deleted_at IS NULL
         ORDER BY pl.sort_order ASC, pl.id ASC",
    )?;
    let rows = stmt
        .query_map([work_id], |r| {
            Ok(ChapterPersonalListBadge {
                id: r.get(0)?,
                name: r.get(1)?,
                color_key: r.get(2)?,
                icon_key: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn list_chapters_for_work(conn: &Connection, work_id: i64) -> CoreResult<Vec<ChapterItem>> {
    Ok(list_chapters_and_folders_for_work(conn, work_id)?.0)
}

/// 单次加载作品内全部篇目与子文件夹聚合信息，并产出统一有序的连读篇目序列：
/// - 顶层单元（直属单篇 + 子文件夹）按作品 `chapter_sort_mode` / `chapter_sort_dir` 统一混排；
/// - 每个子文件夹内各话永远聚集在一起，默认按自然名称升序（若该文件夹内有手动 `custom_order > 0` 则尊重自定义序）。
pub fn list_chapters_and_folders_for_work(
    conn: &Connection,
    work_id: i64,
) -> CoreResult<(Vec<ChapterItem>, Vec<ChapterFolderItem>)> {
    let sql = format!(
        "SELECT {CHAPTER_SELECT_COLUMNS}
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
         WHERE c.work_id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut chapters = stmt
        .query_map([work_id], map_chapter_row)?
        .collect::<Result<Vec<_>, _>>()?;

    // 批量查出该作品所有篇目所属的个人清单角标（单次 SQL，无 N+1）
    let mut badge_stmt = conn.prepare(
        "SELECT pli.chapter_id, pl.id, pl.name, pl.color_key, pl.icon_key
         FROM personal_list_items pli
         JOIN personal_lists pl ON pl.id = pli.list_id
         WHERE pli.work_id = ?1
           AND pli.chapter_id IS NOT NULL
           AND pli.deleted_at IS NULL
           AND pl.deleted_at IS NULL
         ORDER BY pl.sort_order ASC, pl.id ASC",
    )?;
    let mut badges_by_ch: HashMap<i64, Vec<ChapterPersonalListBadge>> = HashMap::new();
    let badge_rows = badge_stmt.query_map([work_id], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            ChapterPersonalListBadge {
                id: r.get(1)?,
                name: r.get(2)?,
                color_key: r.get(3)?,
                icon_key: r.get(4)?,
            },
        ))
    })?;
    for pair in badge_rows.flatten() {
        badges_by_ch.entry(pair.0).or_default().push(pair.1);
    }
    for ch in &mut chapters {
        if let Some(list) = badges_by_ch.remove(&ch.id) {
            ch.personal_lists = list;
        }
    }

    // 批量查出该作品所有活跃子文件夹元数据
    struct RawFolderRow {
        id: i64,
        sync_uid: String,
        rel_path: String,
        original_title: String,
        translated_title: Option<String>,
        cover_version: i64,
        custom_order: i64,
    }
    let mut raw_folders_by_rel: HashMap<String, RawFolderRow> = HashMap::new();
    {
        let mut fstmt = conn.prepare(
            "SELECT id, sync_uid, rel_path, original_title, translated_title,
                    MAX(updated_at, COALESCE(custom_cover_updated_at, 0)) AS cover_version,
                    custom_order
             FROM chapter_folders
             WHERE work_id = ?1 AND deleted_at IS NULL",
        )?;
        let rows = fstmt.query_map([work_id], |r| {
            Ok(RawFolderRow {
                id: r.get(0)?,
                sync_uid: r.get(1)?,
                rel_path: r.get(2)?,
                original_title: r.get(3)?,
                translated_title: r.get(4)?,
                cover_version: r.get(5)?,
                custom_order: r.get(6)?,
            })
        })?;
        for f in rows.flatten() {
            raw_folders_by_rel.insert(f.rel_path.clone(), f);
        }
    }

    let (sort_mode, sort_dir, display_mode): (String, String, String) = conn
        .query_row(
            "SELECT chapter_sort_mode, chapter_sort_dir, chapter_display_mode
             FROM works WHERE id = ?1",
            [work_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .unwrap_or_else(|| {
            (
                "alphabet".to_string(),
                "asc".to_string(),
                "translated_only".to_string(),
            )
        });

    let use_original = display_mode == "original_only";
    let cmp_ch_natural = |a: &ChapterItem, b: &ChapterItem| -> std::cmp::Ordering {
        let ta = if use_original {
            a.original_title.as_str()
        } else {
            a.display_title.as_str()
        };
        let tb = if use_original {
            b.original_title.as_str()
        } else {
            b.display_title.as_str()
        };
        let ka = crate::sort::chapter_title_sort_key(ta);
        let kb = crate::sort::chapter_title_sort_key(tb);
        crate::sort::compare_title_natural(&ka, &kb)
            .then_with(|| crate::sort::compare_title_natural(ta, tb))
            .then_with(|| natural_cmp(&a.rel_path, &b.rel_path))
            .then_with(|| a.id.cmp(&b.id))
    };

    // 按直属单篇与子文件夹分桶
    let mut direct_chapters: Vec<ChapterItem> = Vec::new();
    let mut folder_buckets: HashMap<String, Vec<ChapterItem>> = HashMap::new();
    for ch in chapters {
        if let Some(ref frel) = ch.folder_rel_path {
            folder_buckets.entry(frel.clone()).or_default().push(ch);
        } else {
            direct_chapters.push(ch);
        }
    }

    // 构造每个子文件夹的聚合统计，并对其内部各话按自然序/文件夹内手动序排好
    let mut folder_items: Vec<ChapterFolderItem> = Vec::with_capacity(folder_buckets.len());
    for (frel, eps) in &mut folder_buckets {
        let has_manual = eps.iter().any(|c| c.custom_order > 0);
        eps.sort_by(|a, b| {
            if has_manual {
                let a_pos = a.custom_order > 0;
                let b_pos = b.custom_order > 0;
                match (a_pos, b_pos) {
                    (true, true) => a
                        .custom_order
                        .cmp(&b.custom_order)
                        .then_with(|| cmp_ch_natural(a, b)),
                    (true, false) => std::cmp::Ordering::Less,
                    (false, true) => std::cmp::Ordering::Greater,
                    (false, false) => cmp_ch_natural(a, b),
                }
            } else {
                cmp_ch_natural(a, b)
            }
        });

        let raw_f = raw_folders_by_rel.get(frel);
        let orig_title = raw_f
            .map(|f| f.original_title.clone())
            .unwrap_or_else(|| frel.rsplit('/').next().unwrap_or(frel).to_string());
        let trans_title = raw_f.and_then(|f| f.translated_title.clone());
        let disp_title = trans_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| orig_title.clone());

        let episode_count = eps.len() as i64;
        let read_episode_count = eps.iter().filter(|c| c.is_read).count() as i64;
        let unread_episode_count = episode_count - read_episode_count;
        let in_progress_episode_count = eps
            .iter()
            .filter(|c| !c.is_read && c.read_page >= 2)
            .count() as i64;
        let good_doujin_count = eps.iter().filter(|c| c.is_good_doujin).count() as i64;
        let flagged_count = eps.iter().filter(|c| c.is_flagged).count() as i64;
        let latest_file_mtime = eps.iter().map(|c| c.file_mtime).max().unwrap_or(0);
        let last_read_at = eps.iter().filter_map(|c| c.last_read_at).max();
        let last_opened_at = eps
            .iter()
            .filter_map(|c| match (c.last_opened_at, c.last_read_at) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            })
            .max();
        let first_chapter_id = eps.first().map(|c| c.id).unwrap_or(0);
        // 续读目标：优先最近打开/读过的未读话，其次最早未读话，其次最近读过的话，最后第 1 话
        let resume_chapter_id = eps
            .iter()
            .filter(|c| !c.is_read)
            .filter_map(|c| {
                let ts = c.last_opened_at.unwrap_or(0).max(c.last_read_at.unwrap_or(0));
                (ts > 0).then_some((ts, c.id))
            })
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, id)| id)
            .or_else(|| eps.iter().find(|c| !c.is_read).map(|c| c.id))
            .or_else(|| {
                eps.iter()
                    .filter_map(|c| {
                        let ts = c.last_opened_at.unwrap_or(0).max(c.last_read_at.unwrap_or(0));
                        (ts > 0).then_some((ts, c.id))
                    })
                    .max_by_key(|(ts, _)| *ts)
                    .map(|(_, id)| id)
            })
            .unwrap_or(first_chapter_id);

        let mut list_seen: HashSet<i64> = HashSet::new();
        let mut personal_lists: Vec<ChapterPersonalListBadge> = Vec::new();
        for c in eps.iter() {
            for b in &c.personal_lists {
                if list_seen.insert(b.id) {
                    personal_lists.push(b.clone());
                }
            }
        }

        let ep_cover_ver = eps.first().map(|c| c.cover_version).unwrap_or(0);
        let cover_version = raw_f
            .map(|f| f.cover_version.max(ep_cover_ver))
            .unwrap_or(ep_cover_ver);

        folder_items.push(ChapterFolderItem {
            id: raw_f.map(|f| f.id).unwrap_or(0),
            sync_uid: raw_f.map(|f| f.sync_uid.clone()).unwrap_or_default(),
            work_id,
            rel_path: frel.clone(),
            original_title: orig_title,
            translated_title: trans_title,
            display_title: disp_title,
            episode_count,
            read_episode_count,
            unread_episode_count,
            in_progress_episode_count,
            good_doujin_count,
            flagged_count,
            latest_file_mtime,
            last_read_at,
            last_opened_at,
            cover_version,
            custom_order: raw_f.map(|f| f.custom_order).unwrap_or(0),
            first_chapter_id,
            resume_chapter_id,
            personal_lists,
        });
    }

    // 顶层统一混排（直属单篇 + 子文件夹），确保详情页顶层与阅读器连续队列顺序完全一致
    enum TopEntry {
        Direct(ChapterItem),
        Folder(ChapterFolderItem, Vec<ChapterItem>),
    }
    impl TopEntry {
        fn sort_title(&self, use_original: bool) -> &str {
            match self {
                TopEntry::Direct(c) => {
                    if use_original {
                        &c.original_title
                    } else {
                        &c.display_title
                    }
                }
                TopEntry::Folder(f, _) => {
                    if use_original {
                        &f.original_title
                    } else {
                        &f.display_title
                    }
                }
            }
        }
        fn rel_path(&self) -> &str {
            match self {
                TopEntry::Direct(c) => &c.rel_path,
                TopEntry::Folder(f, _) => &f.rel_path,
            }
        }
        fn custom_order(&self) -> i64 {
            match self {
                TopEntry::Direct(c) => c.custom_order,
                TopEntry::Folder(f, _) => f.custom_order,
            }
        }
        fn mtime(&self) -> i64 {
            match self {
                TopEntry::Direct(c) => c.file_mtime,
                TopEntry::Folder(f, _) => f.latest_file_mtime,
            }
        }
        fn tie_id(&self) -> i64 {
            match self {
                TopEntry::Direct(c) => c.id,
                TopEntry::Folder(f, _) => f.first_chapter_id,
            }
        }
    }

    let mut top_entries: Vec<TopEntry> =
        Vec::with_capacity(direct_chapters.len() + folder_items.len());
    for c in direct_chapters {
        top_entries.push(TopEntry::Direct(c));
    }
    for f in folder_items {
        let eps = folder_buckets.remove(&f.rel_path).unwrap_or_default();
        top_entries.push(TopEntry::Folder(f, eps));
    }

    let cmp_top_title = |a: &TopEntry, b: &TopEntry| -> std::cmp::Ordering {
        let ta = a.sort_title(use_original);
        let tb = b.sort_title(use_original);
        let ka = crate::sort::chapter_title_sort_key(ta);
        let kb = crate::sort::chapter_title_sort_key(tb);
        crate::sort::compare_title_natural(&ka, &kb)
            .then_with(|| crate::sort::compare_title_natural(ta, tb))
            .then_with(|| natural_cmp(a.rel_path(), b.rel_path()))
            .then_with(|| a.tie_id().cmp(&b.tie_id()))
    };

    top_entries.sort_by(|a, b| match sort_mode.as_str() {
        "custom" => {
            let a_pos = a.custom_order() > 0;
            let b_pos = b.custom_order() > 0;
            match (a_pos, b_pos) {
                (true, true) => a
                    .custom_order()
                    .cmp(&b.custom_order())
                    .then_with(|| cmp_top_title(a, b)),
                (true, false) => std::cmp::Ordering::Less,
                (false, true) => std::cmp::Ordering::Greater,
                (false, false) => cmp_top_title(a, b),
            }
        }
        "import_date" => {
            let base = a.mtime().cmp(&b.mtime()).then_with(|| cmp_top_title(a, b));
            if sort_dir == "desc" {
                base.reverse()
            } else {
                base
            }
        }
        _ => {
            let base = cmp_top_title(a, b);
            if sort_dir == "desc" {
                base.reverse()
            } else {
                base
            }
        }
    });

    let mut ordered_chapters: Vec<ChapterItem> = Vec::new();
    let mut ordered_folders: Vec<ChapterFolderItem> = Vec::new();
    for entry in top_entries {
        match entry {
            TopEntry::Direct(c) => ordered_chapters.push(c),
            TopEntry::Folder(f, eps) => {
                ordered_folders.push(f);
                ordered_chapters.extend(eps);
            }
        }
    }

    Ok((ordered_chapters, ordered_folders))
}

fn map_chapter_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChapterItem> {
    Ok(ChapterItem {
        id: row.get("id")?,
        sync_uid: row.get("sync_uid")?,
        work_id: row.get("work_id")?,
        root_id: row.get("root_id")?,
        work_title: row.get("work_title")?,
        rel_path: row.get("rel_path")?,
        folder_id: row.get("folder_id")?,
        folder_rel_path: row.get("folder_rel_path")?,
        folder_display_title: row.get("folder_display_title")?,
        source_type: row.get("source_type")?,
        original_title: row.get("original_title")?,
        translated_title: row.get("translated_title")?,
        display_title: row.get("display_title")?,
        page_count: row.get("page_count")?,
        read_page: row.get("read_page")?,
        is_read: row.get::<_, i64>("is_read")? != 0,
        last_read_at: row.get("last_read_at")?,
        marked_read_at: row.get("marked_read_at")?,
        last_opened_at: row.get("last_opened_at")?,
        is_good_doujin: row.get::<_, i64>("is_good_doujin")? != 0,
        good_doujin_at: row.get("good_doujin_at")?,
        is_flagged: row.get::<_, i64>("is_flagged")? != 0,
        flagged_at: row.get("flagged_at")?,
        file_size: row.get("file_size")?,
        file_mtime: row.get("file_mtime")?,
        updated_at: row.get("updated_at")?,
        cover_version: row.get("cover_version")?,
        custom_order: row.get("custom_order")?,
        personal_lists: Vec::new(),
    })
}

pub fn get_chapter_item(conn: &Connection, chapter_id: i64) -> CoreResult<ChapterItem> {
    let sql = format!(
        "SELECT {CHAPTER_SELECT_COLUMNS}
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
         WHERE c.id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL"
    );
    conn.query_row(&sql, [chapter_id], map_chapter_row)
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))
}

pub fn list_chapters_flat(conn: &Connection, query: &WorksQuery) -> CoreResult<ChaptersListResponse> {
    let mut clauses = vec![
        "c.deleted_at IS NULL".to_string(),
        "w.deleted_at IS NULL".to_string(),
        "w.hidden_at IS NULL".to_string(),
    ];
    let mut params_vec: Vec<Value> = Vec::new();

    if let Some(root_id) = query.root_id {
        clauses.push("w.root_id = ?".to_string());
        params_vec.push(Value::Integer(root_id));
    }
    if query.favorite_only {
        clauses.push("w.favorite = 1".to_string());
    }
    match query.mark_mode {
        MarkFilterMode::None => {}
        MarkFilterMode::GoodDoujin => clauses.push("gd.chapter_id IS NOT NULL".to_string()),
        MarkFilterMode::Flagged => clauses.push("cf.chapter_id IS NOT NULL".to_string()),
    }
    if let Some(artist) = query.artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if artist == "未分类" {
            clauses.push("(w.artist IS NULL OR TRIM(w.artist) = '')".to_string());
        } else {
            clauses.push("w.artist = ?".to_string());
            params_vec.push(Value::Text(artist.to_string()));
        }
    }
    if let Some(tag_id) = query.tag_id {
        clauses.push(
            "EXISTS (SELECT 1 FROM work_tags wt WHERE wt.work_id = w.id AND wt.tag_id = ?)"
                .to_string(),
        );
        params_vec.push(Value::Integer(tag_id));
    }
    if let Some(collection_id) = query.collection_id {
        clauses.push(
            "EXISTS (SELECT 1 FROM collection_items ci JOIN collections col ON col.id = ci.collection_id WHERE ci.work_id = w.id AND ci.collection_id = ? AND ci.deleted_at IS NULL AND col.deleted_at IS NULL)"
                .to_string(),
        );
        params_vec.push(Value::Integer(collection_id));
    }
    if let Some(min_rating) = query.min_rating {
        clauses.push("COALESCE(w.rating, 0) >= ?".to_string());
        params_vec.push(Value::Real(min_rating));
    }
    if let Some(q) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let pattern = format!("%{}%", q.to_lowercase());
        clauses.push(
            "(LOWER(c.original_title) LIKE ? \
             OR LOWER(COALESCE(c.translated_title, '')) LIKE ? \
             OR LOWER(COALESCE(cfld.original_title, '')) LIKE ? \
             OR LOWER(COALESCE(cfld.translated_title, '')) LIKE ? \
             OR LOWER(w.original_title) LIKE ? \
             OR LOWER(COALESCE(w.translated_title, '')) LIKE ? \
             OR LOWER(c.rel_path) LIKE ?)"
                .to_string(),
        );
        for _ in 0..7 {
            params_vec.push(Value::Text(pattern.clone()));
        }
    }

    let where_sql = clauses.join(" AND ");
    let base_cte = format!(
        "WITH scoped_chapters AS (
            SELECT {CHAPTER_SELECT_COLUMNS}, w.favorite,
                   CASE
                       WHEN c.is_read = 1 THEN 'finished'
                       WHEN c.read_page >= 2 THEN 'in_progress'
                       ELSE 'unread'
                   END AS read_status
            FROM chapters c
            JOIN works w ON w.id = c.work_id
            LEFT JOIN chapter_folders cfld
              ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
            LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
            LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
            WHERE {where_sql}
        )"
    );

    let counts_sql = format!(
        "{base_cte}
         SELECT
            COUNT(1),
            COALESCE(SUM(CASE WHEN read_status != 'finished' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN read_status = 'in_progress' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN read_status = 'finished' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN is_good_doujin = 1 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN is_flagged = 1 THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END), 0)
         FROM scoped_chapters"
    );
    let (all_c, rem_c, prog_c, fin_c, gd_c, flag_c, fav_c): (i64, i64, i64, i64, i64, i64, i64) =
        conn.query_row(&counts_sql, params_from_iter(params_vec.iter()), |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
            ))
        })?;

    let counts = FilterCounts {
        all: all_c,
        remaining: rem_c,
        in_progress: prog_c,
        finished: fin_c,
        good_doujin: gd_c,
        flagged: flag_c,
        favorite: fav_c,
    };

    let status_clause = match query.status {
        ReadStatusFilter::All => "",
        ReadStatusFilter::Remaining => "WHERE read_status != 'finished'",
        ReadStatusFilter::InProgress => "WHERE read_status = 'in_progress'",
        ReadStatusFilter::Finished => "WHERE read_status = 'finished'",
    };
    let total = match query.status {
        ReadStatusFilter::All => counts.all,
        ReadStatusFilter::Remaining => counts.remaining,
        ReadStatusFilter::InProgress => counts.in_progress,
        ReadStatusFilter::Finished => counts.finished,
    };

    let limit = query.limit.unwrap_or(500).min(2000);
    let offset = query.offset.unwrap_or(0);

    // 标题排序走统一自然序 + 篇目序号键（chapter_title_sort_key），并尊重 sort_dir（asc/desc），
    // 不再退回 SQL `ORDER BY LOWER(display_title) ASC` 导致 `10 < 2` 或忽略降序。
    if query.sort == WorkSort::Title {
        let sql = format!(
            "{base_cte}
             SELECT * FROM scoped_chapters
             {status_clause}"
        );
        let mut stmt = conn.prepare(&sql)?;
        let mut all_items = stmt
            .query_map(params_from_iter(params_vec.iter()), map_chapter_row)?
            .collect::<Result<Vec<_>, _>>()?;
        let desc = matches!(query.sort_dir, Some(SortDirection::Desc));
        all_items.sort_by(|a, b| {
            let ka = crate::sort::chapter_title_sort_key(&a.display_title);
            let kb = crate::sort::chapter_title_sort_key(&b.display_title);
            let base = crate::sort::compare_title_natural(&ka, &kb)
                .then_with(|| crate::sort::compare_title_natural(&a.display_title, &b.display_title))
                .then_with(|| a.id.cmp(&b.id));
            if desc { base.reverse() } else { base }
        });
        let items = all_items.into_iter().skip(offset).take(limit).collect();
        return Ok(ChaptersListResponse {
            items,
            total,
            counts,
        });
    }

    let order_clause = match query.sort {
        WorkSort::Updated => "ORDER BY updated_at DESC, id DESC",
        WorkSort::LastOpened => {
            "ORDER BY CASE WHEN last_opened_at IS NULL THEN 1 ELSE 0 END, last_opened_at DESC, updated_at DESC"
        }
        WorkSort::LastRead => {
            "ORDER BY CASE WHEN last_read_at IS NULL THEN 1 ELSE 0 END, last_read_at DESC, updated_at DESC"
        }
        WorkSort::FinishedAt => {
            "ORDER BY CASE WHEN marked_read_at IS NULL THEN 1 ELSE 0 END, marked_read_at DESC, updated_at DESC"
        }
        WorkSort::GoodDoujinAt => {
            "ORDER BY CASE WHEN good_doujin_at IS NULL THEN 1 ELSE 0 END, good_doujin_at DESC, updated_at DESC"
        }
        WorkSort::FlaggedAt => {
            "ORDER BY CASE WHEN flagged_at IS NULL THEN 1 ELSE 0 END, flagged_at DESC, updated_at DESC"
        }
        WorkSort::Title => "ORDER BY LOWER(display_title) ASC, id ASC",
        WorkSort::Chapters => "ORDER BY page_count DESC, updated_at DESC",
        WorkSort::Rating => "ORDER BY updated_at DESC, id DESC",
    };

    params_vec.push(Value::Integer(limit as i64));
    params_vec.push(Value::Integer(offset as i64));

    let sql = format!(
        "{base_cte}
         SELECT * FROM scoped_chapters
         {status_clause}
         {order_clause}
         LIMIT ? OFFSET ?"
    );

    let mut stmt = conn.prepare(&sql)?;
    let items = stmt
        .query_map(params_from_iter(params_vec.iter()), map_chapter_row)?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(ChaptersListResponse {
        items,
        total,
        counts,
    })
}

pub fn list_authors(conn: &Connection) -> CoreResult<Vec<AuthorGroupItem>> {
    let mut stmt = conn.prepare(
        "SELECT
            COALESCE(NULLIF(TRIM(w.artist), ''), '未分类') AS author_name,
            COUNT(DISTINCT w.id) AS work_count,
            COUNT(c.id) AS chapter_count,
            SUM(CASE WHEN c.is_read = 0 THEN 1 ELSE 0 END) AS unread_count,
            MIN(w.id) AS cover_work_id,
            MAX(MAX(w.updated_at, COALESCE(w.custom_cover_updated_at, 0))) AS cover_version
         FROM works w
         JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
         WHERE w.deleted_at IS NULL AND w.hidden_at IS NULL
         GROUP BY author_name
         ORDER BY chapter_count DESC, LOWER(author_name) ASC",
    )?;

    let rows = stmt
        .query_map([], |row| {
            Ok(AuthorGroupItem {
                name: row.get(0)?,
                work_count: row.get(1)?,
                chapter_count: row.get(2)?,
                unread_count: row.get(3)?,
                cover_work_id: row.get(4)?,
                cover_version: row.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn list_history(conn: &Connection, limit: usize) -> CoreResult<Vec<ChapterItem>> {
    let sql = format!(
        "SELECT {CHAPTER_SELECT_COLUMNS}
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
         WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL AND w.hidden_at IS NULL
           AND MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) > 0
           AND (c.history_hidden_at IS NULL
                OR MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) > c.history_hidden_at)
         ORDER BY MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) DESC
         LIMIT ?1"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map([limit.min(500) as i64], map_chapter_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn browse_directory_tree(
    conn: &Connection,
    root_id: i64,
    prefix: &str,
) -> CoreResult<DirectoryTreeResponse> {
    let root_name: String = conn
        .query_row(
            "SELECT name FROM library_roots WHERE id = ?1",
            [root_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到根目录 id={root_id}")))?;

    let clean_prefix = prefix.trim().trim_matches('/').replace('\\', "/");

    let sql = format!(
        "SELECT {CHAPTER_SELECT_COLUMNS}
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
         WHERE w.root_id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL AND w.hidden_at IS NULL"
    );
    let mut stmt = conn.prepare(&sql)?;
    let all_chapters = stmt
        .query_map([root_id], map_chapter_row)?
        .collect::<Result<Vec<_>, _>>()?;

    let mut work_path_to_id: HashMap<String, i64> = HashMap::new();
    {
        let mut wstmt = conn.prepare(
            "SELECT rel_path, id FROM works WHERE root_id = ?1 AND deleted_at IS NULL AND hidden_at IS NULL",
        )?;
        let rows = wstmt.query_map([root_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
        for pair in rows.flatten() {
            work_path_to_id.insert(pair.0, pair.1);
        }
    }

    let mut folder_map: BTreeMap<String, TreeFolderNode> = BTreeMap::new();
    let mut direct_chapters = Vec::new();

    for ch in all_chapters {
        let rest = if clean_prefix.is_empty() {
            Some(ch.rel_path.as_str())
        } else {
            ch.rel_path
                .strip_prefix(&clean_prefix)
                .and_then(|s| s.strip_prefix('/'))
        };

        let Some(rest) = rest else {
            continue;
        };

        if let Some((first_seg, _)) = rest.split_once('/') {
            let folder_rel = if clean_prefix.is_empty() {
                first_seg.to_string()
            } else {
                format!("{clean_prefix}/{first_seg}")
            };
            let entry = folder_map
                .entry(folder_rel.clone())
                .or_insert_with(|| TreeFolderNode {
                    name: first_seg.to_string(),
                    rel_path: folder_rel.clone(),
                    chapter_count: 0,
                    work_id: work_path_to_id.get(&folder_rel).copied(),
                    cover_chapter_id: Some(ch.id),
                });
            entry.chapter_count += 1;
        } else {
            direct_chapters.push(ch);
        }
    }

    let mut folders: Vec<TreeFolderNode> = folder_map.into_values().collect();
    folders.sort_by(|a, b| natural_cmp(&a.name, &b.name));
    direct_chapters.sort_by(|a, b| natural_cmp(&a.rel_path, &b.rel_path));

    Ok(DirectoryTreeResponse {
        root_id,
        root_name,
        prefix: clean_prefix,
        folders,
        chapters: direct_chapters,
    })
}

pub fn patch_work(conn: &Connection, work_id: i64, patch: &WorkPatchRequest) -> CoreResult<()> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }

    let now = now_unix_ms();
    if let Some(fav) = patch.favorite {
        conn.execute(
            "UPDATE works SET favorite = ?1, favorite_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![i64::from(fav), now, work_id],
        )?;
    }
    if let Some(mode) = patch.reading_mode.as_deref() {
        if !matches!(mode, "smart_spread" | "single" | "webtoon") {
            return Err(CoreError::InvalidInput(format!("不支持的阅读模式: {mode}")));
        }
        conn.execute(
            "UPDATE works SET reading_mode = ?1, reader_prefs_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![mode, now, work_id],
        )?;
    }
    if let Some(offset) = patch.spread_offset {
        let clamped = if offset <= 0 { 0 } else { 1 };
        conn.execute(
            "UPDATE works SET spread_offset = ?1, reader_prefs_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![clamped, now, work_id],
        )?;
    }
    if let Some(title) = &patch.translated_title {
        let normalized = title.trim();
        let val = if normalized.is_empty() {
            None
        } else {
            Some(normalized)
        };
        conn.execute(
            "UPDATE works SET translated_title = ?1, title_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![val, now, work_id],
        )?;
    }
    if patch.clear_rating {
        conn.execute(
            "UPDATE works SET rating = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, work_id],
        )?;
    } else if let Some(rating) = patch.rating {
        if !(0.5..=5.0).contains(&rating) {
            return Err(CoreError::InvalidInput("评分需在 0.5 至 5.0 之间".to_string()));
        }
        let snapped = (rating * 2.0).round() / 2.0;
        conn.execute(
            "UPDATE works SET rating = ?1, updated_at = ?2 WHERE id = ?3",
            params![snapped, now, work_id],
        )?;
    }
    if let Some(artist) = &patch.artist {
        let trimmed = artist.trim();
        let val = (!trimmed.is_empty()).then_some(trimmed);
        conn.execute(
            "UPDATE works SET artist = ?1, updated_at = ?2 WHERE id = ?3",
            params![val, now, work_id],
        )?;
    }
    if let Some(circle) = &patch.circle {
        let trimmed = circle.trim();
        let val = (!trimmed.is_empty()).then_some(trimmed);
        conn.execute(
            "UPDATE works SET circle = ?1, updated_at = ?2 WHERE id = ?3",
            params![val, now, work_id],
        )?;
    }

    let mut chapter_prefs_changed = false;
    if let Some(sort_mode) = patch.chapter_sort_mode.as_deref() {
        if !matches!(sort_mode, "alphabet" | "import_date" | "custom") {
            return Err(CoreError::InvalidInput(format!(
                "不支持的篇目排序方式: {sort_mode}"
            )));
        }
        conn.execute(
            "UPDATE works SET chapter_sort_mode = ?1, chapter_prefs_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![sort_mode, now, work_id],
        )?;
        chapter_prefs_changed = true;
    }
    if let Some(sort_dir) = patch.chapter_sort_dir.as_deref() {
        if !matches!(sort_dir, "asc" | "desc") {
            return Err(CoreError::InvalidInput(format!(
                "不支持的排序方向: {sort_dir}"
            )));
        }
        conn.execute(
            "UPDATE works SET chapter_sort_dir = ?1, chapter_prefs_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![sort_dir, now, work_id],
        )?;
        chapter_prefs_changed = true;
    }
    if let Some(display_mode) = patch.chapter_display_mode.as_deref() {
        if !matches!(
            display_mode,
            "original_only" | "translated_only" | "translated_and_original" | "chapter_number"
        ) {
            return Err(CoreError::InvalidInput(format!(
                "不支持的篇目显示模式: {display_mode}"
            )));
        }
        conn.execute(
            "UPDATE works SET chapter_display_mode = ?1, chapter_prefs_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
            params![display_mode, now, work_id],
        )?;
        chapter_prefs_changed = true;
    }
    if patch.apply_chapter_prefs_to_all {
        let (eff_sort, eff_dir, eff_display): (String, String, String) = conn.query_row(
            "SELECT chapter_sort_mode, chapter_sort_dir, chapter_display_mode FROM works WHERE id = ?1",
            [work_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        // 全局应用时若当前为 custom 手动排序，避免误把其他未排序作品切到无序 custom，统一回落 alphabet
        let global_sort = if eff_sort == "custom" {
            "alphabet"
        } else {
            eff_sort.as_str()
        };
        conn.execute(
            "UPDATE works
             SET chapter_sort_mode = ?1,
                 chapter_sort_dir = ?2,
                 chapter_display_mode = ?3,
                 chapter_prefs_updated_at = ?4,
                 updated_at = ?4
             WHERE deleted_at IS NULL",
            params![global_sort, eff_dir, eff_display, now],
        )?;
        let _ = chapter_prefs_changed;
    }

    Ok(())
}

fn is_valid_global_chapter_display_mode(mode: &str) -> bool {
    matches!(
        mode,
        "translated_only" | "translated_and_original" | "original_only"
    )
}

pub fn get_default_chapter_display_mode(conn: &Connection) -> String {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            [DEFAULT_CHAPTER_DISPLAY_MODE_SETTING_KEY],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if let Some(raw_json) = raw {
        if let Ok(parsed) = serde_json::from_str::<String>(&raw_json) {
            let trimmed = parsed.trim();
            if is_valid_global_chapter_display_mode(trimmed) {
                return trimmed.to_string();
            }
        }
    }
    "translated_only".to_string()
}

pub fn get_global_chapter_display_mode(
    conn: &Connection,
) -> CoreResult<GlobalChapterDisplayModeResponse> {
    let default_mode = get_default_chapter_display_mode(conn);
    let (total_works, original_only_works, distinct_count, min_mode): (
        i64,
        i64,
        i64,
        Option<String>,
    ) = conn.query_row(
        "SELECT
             COUNT(*),
             COALESCE(SUM(CASE WHEN chapter_display_mode = 'original_only' THEN 1 ELSE 0 END), 0),
             COUNT(DISTINCT chapter_display_mode),
             MIN(chapter_display_mode)
         FROM works
         WHERE deleted_at IS NULL",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let effective_mode = if total_works == 0 {
        default_mode.clone()
    } else if distinct_count == 1 {
        min_mode.unwrap_or_else(|| default_mode.clone())
    } else {
        "mixed".to_string()
    };
    Ok(GlobalChapterDisplayModeResponse {
        default_mode,
        effective_mode,
        total_works,
        original_only_works,
    })
}

pub fn set_global_chapter_display_mode(
    conn: &Connection,
    mode: &str,
) -> CoreResult<GlobalChapterDisplayModeResponse> {
    let trimmed = mode.trim();
    if !is_valid_global_chapter_display_mode(trimmed) {
        return Err(CoreError::InvalidInput(format!(
            "不支持的全局篇目显示模式: {trimmed}"
        )));
    }
    let now = now_unix_ms();
    let value_json = serde_json::to_string(trimmed)
        .map_err(|e| CoreError::InvalidInput(format!("序列化显示模式失败: {e}")))?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at",
        params![DEFAULT_CHAPTER_DISPLAY_MODE_SETTING_KEY, value_json, now],
    )?;
    conn.execute(
        "UPDATE works
         SET chapter_display_mode = ?1,
             chapter_prefs_updated_at = ?2,
             updated_at = ?2
         WHERE deleted_at IS NULL",
        params![trimmed, now],
    )?;
    get_global_chapter_display_mode(conn)
}

/// 持久化作品内顶层条目（直属篇目 + 子文件夹）的手动拖拽排序（写入 `custom_order = 1..=N` 并自动切换作品为 `custom` 正序）。
/// 若仅传入旧版 `chapter_ids`，自动兼容纯篇目排序。
pub fn reorder_work_chapters(
    conn: &mut Connection,
    work_id: i64,
    ordered_chapter_ids: &[i64],
) -> CoreResult<WorkDetailResponse> {
    let entries: Vec<ReorderWorkEntry> = ordered_chapter_ids
        .iter()
        .map(|&id| ReorderWorkEntry {
            kind: "chapter".to_string(),
            id,
        })
        .collect();
    reorder_work_top_entries(conn, work_id, &entries)
}

pub fn reorder_work_top_entries(
    conn: &mut Connection,
    work_id: i64,
    ordered_entries: &[ReorderWorkEntry],
) -> CoreResult<WorkDetailResponse> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }

    let (current_chapters, current_folders) = list_chapters_and_folders_for_work(conn, work_id)?;
    let valid_direct_ch: HashSet<i64> = current_chapters
        .iter()
        .filter(|c| c.folder_rel_path.is_none())
        .map(|c| c.id)
        .collect();
    let valid_any_ch: HashSet<i64> = current_chapters.iter().map(|c| c.id).collect();
    let valid_folders: HashSet<i64> = current_folders.iter().map(|f| f.id).collect();

    // 统一按 (is_folder, id) 去重排位
    let mut final_order: Vec<(bool, i64)> =
        Vec::with_capacity(valid_direct_ch.len() + valid_folders.len());
    let mut seen: HashSet<(bool, i64)> = HashSet::new();

    for entry in ordered_entries {
        if entry.kind == "folder" {
            if valid_folders.contains(&entry.id) && seen.insert((true, entry.id)) {
                final_order.push((true, entry.id));
            }
        } else if valid_direct_ch.contains(&entry.id) {
            if seen.insert((false, entry.id)) {
                final_order.push((false, entry.id));
            }
        } else if valid_any_ch.contains(&entry.id) && valid_folders.is_empty() {
            // 兼容纯 2 层调用
            if seen.insert((false, entry.id)) {
                final_order.push((false, entry.id));
            }
        }
    }
    // 未在提交列表中的顶层条目保持原相对顺序附在末尾
    for ch in &current_chapters {
        if ch.folder_rel_path.is_none() && seen.insert((false, ch.id)) {
            final_order.push((false, ch.id));
        }
    }
    for f in &current_folders {
        if seen.insert((true, f.id)) {
            final_order.push((true, f.id));
        }
    }

    let now = now_unix_ms();
    let tx = conn.transaction()?;
    for (idx, (is_folder, item_id)) in final_order.into_iter().enumerate() {
        let pos = (idx + 1) as i64;
        if is_folder {
            tx.execute(
                "UPDATE chapter_folders
                 SET custom_order = ?1, custom_order_updated_at = ?2, updated_at = ?2
                 WHERE id = ?3 AND work_id = ?4",
                params![pos, now, item_id, work_id],
            )?;
        } else {
            tx.execute(
                "UPDATE chapters
                 SET custom_order = ?1, custom_order_updated_at = ?2, updated_at = ?2
                 WHERE id = ?3 AND work_id = ?4",
                params![pos, now, item_id, work_id],
            )?;
        }
    }
    tx.execute(
        "UPDATE works
         SET chapter_sort_mode = 'custom',
             chapter_sort_dir = 'asc',
             chapter_prefs_updated_at = ?1,
             updated_at = ?1
         WHERE id = ?2",
        params![now, work_id],
    )?;
    tx.commit()?;
    get_work_detail(conn, work_id)
}

/// 持久化子文件夹内部各话的手动排序（仅更新该文件夹下分话的 `custom_order`，不影响作者顶层排序）。
pub fn reorder_folder_chapters(
    conn: &mut Connection,
    folder_id: i64,
    ordered_chapter_ids: &[i64],
) -> CoreResult<WorkDetailResponse> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT work_id, rel_path FROM chapter_folders WHERE id = ?1 AND deleted_at IS NULL",
            [folder_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((work_id, folder_rel)) = row else {
        return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
    };

    let (all_chapters, _) = list_chapters_and_folders_for_work(conn, work_id)?;
    let folder_chapters: Vec<i64> = all_chapters
        .iter()
        .filter(|c| c.folder_rel_path.as_deref() == Some(folder_rel.as_str()))
        .map(|c| c.id)
        .collect();
    let valid_set: HashSet<i64> = folder_chapters.iter().copied().collect();
    let mut final_order: Vec<i64> = Vec::with_capacity(folder_chapters.len());
    let mut seen: HashSet<i64> = HashSet::new();
    for &cid in ordered_chapter_ids {
        if valid_set.contains(&cid) && seen.insert(cid) {
            final_order.push(cid);
        }
    }
    for cid in folder_chapters {
        if seen.insert(cid) {
            final_order.push(cid);
        }
    }

    let now = now_unix_ms();
    let tx = conn.transaction()?;
    for (idx, cid) in final_order.into_iter().enumerate() {
        tx.execute(
            "UPDATE chapters
             SET custom_order = ?1, custom_order_updated_at = ?2, updated_at = ?2
             WHERE id = ?3 AND work_id = ?4",
            params![(idx + 1) as i64, now, cid, work_id],
        )?;
    }
    tx.commit()?;
    get_work_detail(conn, work_id)
}

/// 清空作品的手动拖拽排序（含子文件夹排序）并恢复按名称自然升序。
pub fn reset_work_chapter_order(
    conn: &mut Connection,
    work_id: i64,
) -> CoreResult<WorkDetailResponse> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE chapters
         SET custom_order = 0, custom_order_updated_at = ?1, updated_at = ?1
         WHERE work_id = ?2 AND deleted_at IS NULL",
        params![now, work_id],
    )?;
    tx.execute(
        "UPDATE chapter_folders
         SET custom_order = 0, custom_order_updated_at = ?1, updated_at = ?1
         WHERE work_id = ?2 AND deleted_at IS NULL",
        params![now, work_id],
    )?;
    tx.execute(
        "UPDATE works
         SET chapter_sort_mode = 'alphabet',
             chapter_sort_dir = 'asc',
             chapter_prefs_updated_at = ?1,
             updated_at = ?1
         WHERE id = ?2",
        params![now, work_id],
    )?;
    tx.commit()?;
    get_work_detail(conn, work_id)
}

/// 修改子文件夹中文译名（空串视为清除译名回退原目录名）。
pub fn patch_folder(
    conn: &Connection,
    folder_id: i64,
    patch: &FolderPatchRequest,
) -> CoreResult<WorkDetailResponse> {
    let work_id: i64 = conn
        .query_row(
            "SELECT work_id FROM chapter_folders WHERE id = ?1 AND deleted_at IS NULL",
            [folder_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到文件夹 id={folder_id}")))?;
    let now = now_unix_ms();
    if let Some(title) = &patch.translated_title {
        let trimmed = title.trim();
        let val = (!trimmed.is_empty()).then_some(trimmed);
        conn.execute(
            "UPDATE chapter_folders
             SET translated_title = ?1, title_updated_at = ?2, updated_at = ?2
             WHERE id = ?3",
            params![val, now, folder_id],
        )?;
    }
    get_work_detail(conn, work_id)
}

/// 对子文件夹内全部篇目执行批量动作（已读/未读、珍藏、标记、加入/设置个人清单）。
pub fn batch_folder_action(
    conn: &mut Connection,
    folder_id: i64,
    req: &BatchFolderRequest,
) -> CoreResult<WorkDetailResponse> {
    let row: Option<(i64, String)> = conn
        .query_row(
            "SELECT work_id, rel_path FROM chapter_folders WHERE id = ?1 AND deleted_at IS NULL",
            [folder_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((work_id, folder_rel)) = row else {
        return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
    };

    let chapter_ids: Vec<i64> = {
        let mut stmt = conn.prepare(
            "SELECT id FROM chapters
             WHERE work_id = ?1 AND folder_rel_path = ?2 AND deleted_at IS NULL",
        )?;
        let rows = stmt
            .query_map(params![work_id, &folder_rel], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    match req.action.as_str() {
        "set_read_state" | "set_good_doujin" | "add_to_personal_lists" => {
            let batch_req = BatchChaptersRequest {
                chapter_ids,
                action: req.action.clone(),
                is_read: req.is_read,
                active: req.active,
                list_ids: req.list_ids.clone(),
            };
            batch_update_chapters(conn, &batch_req)?;
        }
        "set_flag" => {
            let active = req.active.unwrap_or(true);
            for cid in chapter_ids {
                set_chapter_flag(conn, cid, active)?;
            }
        }
        "set_personal_lists" => {
            for cid in chapter_ids {
                crate::db::personal_lists::set_chapter_personal_lists(
                    conn,
                    cid,
                    &req.list_ids,
                    req.note.as_deref(),
                )?;
            }
        }
        other => {
            return Err(CoreError::InvalidInput(format!(
                "不支持的文件夹批量操作: {other}"
            )));
        }
    }

    get_work_detail(conn, work_id)
}

/// 批量修改多个作品的状态（已读/未读、分类书架、加入清单、隐藏），单事务原子提交。
pub fn batch_update_works(
    conn: &mut Connection,
    req: &BatchWorksRequest,
) -> CoreResult<BatchMutationResponse> {
    if req.work_ids.is_empty() {
        return Ok(BatchMutationResponse { affected: 0 });
    }
    let unique_ids: Vec<i64> = {
        let mut seen = HashSet::new();
        req.work_ids
            .iter()
            .copied()
            .filter(|id| seen.insert(*id))
            .collect()
    };
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut affected = 0usize;

    match req.action.as_str() {
        "set_read_state" => {
            let is_read = req.is_read.unwrap_or(true);
            for wid in unique_ids {
                let n = if is_read {
                    // 手动标已读绝不伪造 last_read_at / last_opened_at，防止未读本冲入双端历史顶部
                    tx.execute(
                        "UPDATE chapters
                         SET is_read = 1,
                             read_page = CASE WHEN page_count > 0 THEN page_count - 1 ELSE read_page END,
                             marked_read_at = COALESCE(marked_read_at, ?1),
                             updated_at = ?1
                         WHERE work_id = ?2 AND deleted_at IS NULL",
                        params![now, wid],
                    )?
                } else {
                    tx.execute(
                        "UPDATE chapters
                         SET is_read = 0,
                             read_page = 0,
                             marked_read_at = NULL,
                             last_read_at = NULL,
                             updated_at = ?1
                         WHERE work_id = ?2 AND deleted_at IS NULL",
                        params![now, wid],
                    )?
                };
                if n > 0 {
                    crate::db::personal_lists::sync_work_chapters_read_to_ledger(
                        &tx, wid, is_read, now,
                    )?;
                    affected += 1;
                }
            }
        }
        "set_collections" => {
            for wid in unique_ids {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
                        [wid],
                        |r| r.get(0),
                    )
                    .optional()?;
                if exists.is_none() {
                    continue;
                }
                tx.execute(
                    "UPDATE collection_items SET deleted_at = ?2, updated_at = ?2 WHERE work_id = ?1 AND deleted_at IS NULL",
                    params![wid, now],
                )?;
                for &cid in &req.collection_ids {
                    tx.execute(
                        "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at, deleted_at)
                         SELECT id, ?2, 0, ?3, ?3, NULL FROM collections WHERE id = ?1 AND deleted_at IS NULL
                         ON CONFLICT(collection_id, work_id) DO UPDATE SET
                            deleted_at = NULL,
                            updated_at = excluded.updated_at",
                        params![cid, wid, now],
                    )?;
                }
                affected += 1;
            }
        }
        "add_to_collections" => {
            for wid in unique_ids {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
                        [wid],
                        |r| r.get(0),
                    )
                    .optional()?;
                if exists.is_none() {
                    continue;
                }
                for &cid in &req.collection_ids {
                    tx.execute(
                        "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at, deleted_at)
                         SELECT id, ?2, 0, ?3, ?3, NULL FROM collections WHERE id = ?1 AND deleted_at IS NULL
                         ON CONFLICT(collection_id, work_id) DO UPDATE SET
                            deleted_at = NULL,
                            updated_at = excluded.updated_at",
                        params![cid, wid, now],
                    )?;
                }
                affected += 1;
            }
        }
        "add_to_personal_lists" => {
            for wid in unique_ids {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
                        [wid],
                        |r| r.get(0),
                    )
                    .optional()?;
                if exists.is_none() {
                    continue;
                }
                for &lid in &req.list_ids {
                    tx.execute(
                        "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
                         SELECT id, ?2, NULL, 0, '', ?3, ?3, NULL FROM personal_lists WHERE id = ?1 AND deleted_at IS NULL
                         ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                            deleted_at = NULL,
                            updated_at = excluded.updated_at",
                        params![lid, wid, now],
                    )?;
                }
                affected += 1;
            }
        }
        "set_hidden" => {
            let hidden_val = if req.hidden.unwrap_or(true) {
                Some(now)
            } else {
                None
            };
            for wid in unique_ids {
                affected += tx.execute(
                    "UPDATE works SET hidden_at = ?1, hidden_updated_at = ?2, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
                    params![hidden_val, now, wid],
                )?;
            }
        }
        other => {
            return Err(CoreError::InvalidInput(format!(
                "不支持的作品批量操作: {other}"
            )));
        }
    }

    tx.commit()?;
    Ok(BatchMutationResponse { affected })
}

/// 批量修改多个篇目的状态（已读/未读、好本子、加入清单），单事务原子提交。
pub fn batch_update_chapters(
    conn: &mut Connection,
    req: &BatchChaptersRequest,
) -> CoreResult<BatchMutationResponse> {
    if req.chapter_ids.is_empty() {
        return Ok(BatchMutationResponse { affected: 0 });
    }
    let unique_ids: Vec<i64> = {
        let mut seen = HashSet::new();
        req.chapter_ids
            .iter()
            .copied()
            .filter(|id| seen.insert(*id))
            .collect()
    };
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut affected = 0usize;

    match req.action.as_str() {
        "set_read_state" => {
            let is_read = req.is_read.unwrap_or(true);
            for cid in unique_ids {
                let n = if is_read {
                    // 手动批量标已读绝不伪造阅读历史时间
                    tx.execute(
                        "UPDATE chapters
                         SET is_read = 1,
                             read_page = CASE WHEN page_count > 0 THEN page_count - 1 ELSE read_page END,
                             marked_read_at = COALESCE(marked_read_at, ?1),
                             updated_at = ?1
                         WHERE id = ?2 AND deleted_at IS NULL",
                        params![now, cid],
                    )?
                } else {
                    tx.execute(
                        "UPDATE chapters
                         SET is_read = 0,
                             read_page = 0,
                             marked_read_at = NULL,
                             last_read_at = NULL,
                             updated_at = ?1
                         WHERE id = ?2 AND deleted_at IS NULL",
                        params![now, cid],
                    )?
                };
                if n > 0 {
                    let event = if is_read {
                        crate::db::personal_lists::LocalLedgerEvent::Completed {
                            at: now,
                            from_reader: false,
                        }
                    } else {
                        crate::db::personal_lists::LocalLedgerEvent::MarkedUnread { at: now }
                    };
                    crate::db::personal_lists::sync_local_chapter_to_ledger(&tx, cid, event)?;
                }
                affected += n;
            }
        }
        "set_good_doujin" => {
            let active = req.active.unwrap_or(true);
            for cid in unique_ids {
                let work_id: Option<i64> = tx
                    .query_row(
                        "SELECT work_id FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
                        [cid],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(wid) = work_id else { continue };
                if active {
                    tx.execute(
                        "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at, deleted_at)
                         VALUES (?1, ?2, ?3, ?3, NULL)
                         ON CONFLICT(chapter_id) DO UPDATE SET
                            work_id = excluded.work_id,
                            marked_at = excluded.marked_at,
                            updated_at = excluded.updated_at,
                            deleted_at = NULL",
                        params![cid, wid, now],
                    )?;
                } else {
                    tx.execute(
                        "UPDATE good_doujins SET deleted_at = ?2, updated_at = ?2 WHERE chapter_id = ?1 AND deleted_at IS NULL",
                        params![cid, now],
                    )?;
                }
                affected += 1;
            }
        }
        "add_to_personal_lists" => {
            for cid in unique_ids {
                let work_id: Option<i64> = tx
                    .query_row(
                        "SELECT work_id FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
                        [cid],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(wid) = work_id else { continue };
                for &lid in &req.list_ids {
                    tx.execute(
                        "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
                         SELECT id, ?2, ?3, ?3, '', ?4, ?4, NULL FROM personal_lists WHERE id = ?1 AND deleted_at IS NULL
                         ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                            chapter_id = excluded.chapter_id,
                            deleted_at = NULL,
                            updated_at = excluded.updated_at",
                        params![lid, wid, cid, now],
                    )?;
                    crate::db::personal_lists::sync_default_marks_to_chapter_flag(
                        &tx, lid, cid, wid, true, now,
                    )?;
                }
                affected += 1;
            }
        }
        other => {
            return Err(CoreError::InvalidInput(format!(
                "不支持的篇目批量操作: {other}"
            )));
        }
    }

    tx.commit()?;
    Ok(BatchMutationResponse { affected })
}

/// 单事务精准还原一批篇目的原始阅读状态（含原页码与时间戳）或珍藏标记，用于 5 秒全局撤销窗口。
pub fn restore_chapters_snapshot(
    conn: &mut Connection,
    req: &RestoreChaptersSnapshotRequest,
) -> CoreResult<BatchMutationResponse> {
    if req.items.is_empty() {
        return Ok(BatchMutationResponse { affected: 0 });
    }
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut affected = 0usize;

    for item in &req.items {
        let meta: Option<(i64, i64)> = tx
            .query_row(
                "SELECT work_id, page_count FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
                [item.chapter_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((wid, page_count)) = meta else {
            continue;
        };

        let mut touched = false;
        if item.restore_read_state {
            let is_read_int = if item.is_read.unwrap_or(false) { 1i64 } else { 0i64 };
            let raw_page = item.read_page.unwrap_or(0).max(0);
            let clamped_page = if page_count > 0 {
                raw_page.min(page_count - 1)
            } else {
                raw_page
            };
            tx.execute(
                "UPDATE chapters
                 SET is_read = ?1,
                     read_page = ?2,
                     marked_read_at = ?3,
                     last_read_at = ?4,
                     updated_at = ?5
                 WHERE id = ?6 AND deleted_at IS NULL",
                params![
                    is_read_int,
                    clamped_page,
                    item.marked_read_at,
                    item.last_read_at,
                    now,
                    item.chapter_id
                ],
            )?;
            let ledger_ev = if is_read_int != 0 {
                crate::db::personal_lists::LocalLedgerEvent::Completed {
                    at: now,
                    from_reader: false,
                }
            } else {
                crate::db::personal_lists::LocalLedgerEvent::MarkedUnread { at: now }
            };
            crate::db::personal_lists::sync_local_chapter_to_ledger(&tx, item.chapter_id, ledger_ev)?;
            touched = true;
        }

        if let Some(active) = item.is_good_doujin {
            if active {
                tx.execute(
                    "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at, deleted_at)
                     VALUES (?1, ?2, ?3, ?3, NULL)
                     ON CONFLICT(chapter_id) DO UPDATE SET
                        work_id = excluded.work_id,
                        marked_at = COALESCE(good_doujins.marked_at, excluded.marked_at),
                        updated_at = excluded.updated_at,
                        deleted_at = NULL",
                    params![item.chapter_id, wid, now],
                )?;
            } else {
                tx.execute(
                    "UPDATE good_doujins SET deleted_at = ?2, updated_at = ?2 WHERE chapter_id = ?1 AND deleted_at IS NULL",
                    params![item.chapter_id, now],
                )?;
            }
            touched = true;
        }

        if touched {
            affected += 1;
        }
    }

    tx.commit()?;
    Ok(BatchMutationResponse { affected })
}

pub fn patch_chapter(
    conn: &Connection,
    chapter_id: i64,
    patch: &ChapterPatchRequest,
) -> CoreResult<ChapterItem> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到篇目 id={chapter_id}")));
    }

    let now = now_unix_ms();
    if let Some(title) = &patch.translated_title {
        let normalized = title.trim();
        let val = (!normalized.is_empty()).then_some(normalized);
        conn.execute(
            "UPDATE chapters SET translated_title = ?1, updated_at = ?2 WHERE id = ?3",
            params![val, now, chapter_id],
        )?;
    }

    get_chapter_item(conn, chapter_id)
}

// ============================================================
// 命名空间标签 & 自定义虚拟合集
// ============================================================

pub fn list_tags(
    conn: &Connection,
    q: Option<&str>,
    namespace: Option<&str>,
) -> CoreResult<Vec<TagItem>> {
    let mut clauses = vec!["1 = 1".to_string()];
    let mut values: Vec<Value> = Vec::new();

    if let Some(ns) = namespace.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push("t.namespace = ?".to_string());
        values.push(Value::Text(ns.to_string()));
    }
    if let Some(keyword) = q.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push("LOWER(t.name) LIKE ?".to_string());
        values.push(Value::Text(format!("%{}%", keyword.to_lowercase())));
    }

    let sql = format!(
        "SELECT t.id, t.namespace, t.name,
                COUNT(DISTINCT w.id) AS work_count
         FROM tags t
         LEFT JOIN work_tags wt ON wt.tag_id = t.id
         LEFT JOIN works w ON w.id = wt.work_id AND w.deleted_at IS NULL AND w.hidden_at IS NULL
         WHERE {}
         GROUP BY t.id
         HAVING work_count > 0
         ORDER BY work_count DESC, t.namespace ASC, LOWER(t.name) ASC
         LIMIT 300",
        clauses.join(" AND ")
    );

    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(values.iter()), |row| {
            Ok(TagItem {
                id: row.get(0)?,
                namespace: row.get(1)?,
                name: row.get(2)?,
                work_count: row.get(3)?,
                source: None,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn list_tags_for_work(conn: &Connection, work_id: i64) -> CoreResult<Vec<TagItem>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.namespace, t.name, wt.source,
                (SELECT COUNT(1) FROM work_tags wt2
                 JOIN works w2 ON w2.id = wt2.work_id AND w2.deleted_at IS NULL
                 WHERE wt2.tag_id = t.id) AS work_count
         FROM work_tags wt
         JOIN tags t ON t.id = wt.tag_id
         WHERE wt.work_id = ?1
         ORDER BY
            CASE t.namespace
                WHEN 'artist' THEN 1
                WHEN 'circle' THEN 2
                WHEN 'parody' THEN 3
                WHEN 'genre' THEN 4
                ELSE 5
            END,
            LOWER(t.name) ASC",
    )?;
    let rows = stmt
        .query_map([work_id], |row| {
            Ok(TagItem {
                id: row.get(0)?,
                namespace: row.get(1)?,
                name: row.get(2)?,
                source: Some(row.get(3)?),
                work_count: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn add_work_tag(
    conn: &Connection,
    work_id: i64,
    namespace: &str,
    name: &str,
) -> CoreResult<TagItem> {
    let ns = namespace.trim().to_ascii_lowercase();
    if !matches!(ns.as_str(), "artist" | "circle" | "parody" | "genre" | "custom") {
        return Err(CoreError::InvalidInput(format!("不支持的标签命名空间: {namespace}")));
    }
    let clean_name = name.trim();
    if clean_name.is_empty() {
        return Err(CoreError::InvalidInput("标签名称不能为空".to_string()));
    }

    let work_exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if work_exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }

    conn.execute(
        "INSERT OR IGNORE INTO tags (namespace, name) VALUES (?1, ?2)",
        params![&ns, clean_name],
    )?;
    let tag_id: i64 = conn.query_row(
        "SELECT id FROM tags WHERE namespace = ?1 AND name = ?2",
        params![&ns, clean_name],
        |r| r.get(0),
    )?;

    conn.execute(
        "INSERT INTO work_tags (work_id, tag_id, source) VALUES (?1, ?2, 'manual')
         ON CONFLICT(work_id, tag_id) DO UPDATE SET source = 'manual'",
        params![work_id, tag_id],
    )?;
    conn.execute(
        "UPDATE works SET updated_at = ?1 WHERE id = ?2",
        params![now_unix_ms(), work_id],
    )?;

    list_tags_for_work(conn, work_id)?
        .into_iter()
        .find(|t| t.id == tag_id)
        .ok_or_else(|| CoreError::NotFound("添加标签后读取失败".to_string()))
}

pub fn remove_work_tag(conn: &Connection, work_id: i64, tag_id: i64) -> CoreResult<()> {
    conn.execute(
        "DELETE FROM work_tags WHERE work_id = ?1 AND tag_id = ?2",
        params![work_id, tag_id],
    )?;
    conn.execute(
        "UPDATE works SET updated_at = ?1 WHERE id = ?2",
        params![now_unix_ms(), work_id],
    )?;
    Ok(())
}

pub fn list_collections(conn: &Connection) -> CoreResult<Vec<CollectionItem>> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.sync_uid, c.name, c.sort_order,
                COUNT(DISTINCT w.id) AS work_count
         FROM collections c
         LEFT JOIN collection_items ci ON ci.collection_id = c.id AND ci.deleted_at IS NULL
         LEFT JOIN works w ON w.id = ci.work_id AND w.deleted_at IS NULL AND w.hidden_at IS NULL
         WHERE c.deleted_at IS NULL
         GROUP BY c.id
         ORDER BY c.sort_order ASC, c.id ASC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(CollectionItem {
                id: row.get(0)?,
                sync_uid: row.get(1)?,
                name: row.get(2)?,
                sort_order: row.get(3)?,
                work_count: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn list_collection_ids_for_work(conn: &Connection, work_id: i64) -> CoreResult<Vec<i64>> {
    let mut stmt = conn.prepare(
        "SELECT ci.collection_id
         FROM collection_items ci
         JOIN collections c ON c.id = ci.collection_id
         WHERE ci.work_id = ?1 AND ci.deleted_at IS NULL AND c.deleted_at IS NULL
         ORDER BY c.sort_order ASC, c.id ASC",
    )?;
    let rows = stmt
        .query_map([work_id], |r| r.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn create_collection(conn: &Connection, name: &str) -> CoreResult<CollectionItem> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err(CoreError::InvalidInput("合集名称不能为空".to_string()));
    }
    let existing: Option<(i64, Option<i64>)> = conn
        .query_row(
            "SELECT id, deleted_at FROM collections WHERE name = ?1",
            [clean],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let now = now_unix_ms();

    let id = if let Some((old_id, deleted_at)) = existing {
        if deleted_at.is_none() {
            return Err(CoreError::Conflict("同名合集已存在".to_string()));
        }
        conn.execute(
            "UPDATE collections SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
            params![now, old_id],
        )?;
        old_id
    } else {
        let next_order: i64 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM collections",
            [],
            |r| r.get(0),
        )?;
        conn.execute(
            "INSERT INTO collections (sync_uid, name, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)",
            params![new_sync_uid(), clean, next_order, now],
        )?;
        conn.last_insert_rowid()
    };

    list_collections(conn)?
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| CoreError::NotFound("创建合集后读取失败".to_string()))
}

pub fn update_collection(
    conn: &Connection,
    collection_id: i64,
    name: Option<&str>,
    sort_order: Option<i64>,
) -> CoreResult<CollectionItem> {
    let now = now_unix_ms();
    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        conn.execute(
            "UPDATE collections SET name = ?1, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
            params![n, now, collection_id],
        )?;
    }
    if let Some(order) = sort_order {
        conn.execute(
            "UPDATE collections SET sort_order = ?1, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
            params![order, now, collection_id],
        )?;
    }
    list_collections(conn)?
        .into_iter()
        .find(|c| c.id == collection_id)
        .ok_or_else(|| CoreError::NotFound(format!("未找到合集 id={collection_id}")))
}

pub fn delete_collection(conn: &Connection, collection_id: i64) -> CoreResult<()> {
    let now = now_unix_ms();
    let affected = conn.execute(
        "UPDATE collections SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2 AND deleted_at IS NULL",
        params![now, collection_id],
    )?;
    if affected == 0 {
        return Err(CoreError::NotFound(format!("未找到合集 id={collection_id}")));
    }
    Ok(())
}

pub fn add_work_to_collection(
    conn: &Connection,
    collection_id: i64,
    work_id: i64,
) -> CoreResult<()> {
    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at, deleted_at)
         VALUES (?1, ?2, 0, ?3, ?3, NULL)
         ON CONFLICT(collection_id, work_id) DO UPDATE SET
            deleted_at = NULL,
            added_at = excluded.added_at,
            updated_at = excluded.updated_at",
        params![collection_id, work_id, now],
    )?;
    Ok(())
}

pub fn remove_work_from_collection(
    conn: &Connection,
    collection_id: i64,
    work_id: i64,
) -> CoreResult<()> {
    let now = now_unix_ms();
    conn.execute(
        "UPDATE collection_items SET deleted_at = ?3, updated_at = ?3 WHERE collection_id = ?1 AND work_id = ?2 AND deleted_at IS NULL",
        params![collection_id, work_id, now],
    )?;
    Ok(())
}

/// 批量覆盖某个作者（Work）所属的自定义书架分类（Mihon SetCategories 语义，单事务提交）。
pub fn set_work_collections(
    conn: &mut Connection,
    work_id: i64,
    collection_ids: &[i64],
) -> CoreResult<Vec<i64>> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }

    let now = now_unix_ms();
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE collection_items SET deleted_at = ?2, updated_at = ?2 WHERE work_id = ?1 AND deleted_at IS NULL",
        params![work_id, now],
    )?;
    for &cid in collection_ids {
        tx.execute(
            "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at, deleted_at)
             SELECT id, ?2, 0, ?3, ?3, NULL FROM collections WHERE id = ?1 AND deleted_at IS NULL
             ON CONFLICT(collection_id, work_id) DO UPDATE SET
                deleted_at = NULL,
                updated_at = excluded.updated_at",
            params![cid, work_id, now],
        )?;
    }
    tx.commit()?;
    list_collection_ids_for_work(conn, work_id)
}

/// 重新解析单个作品的元数据（保留全部人工编辑字段和 manual 标签，刷新 auto 标签）。
pub fn reparse_work_metadata(conn: &Connection, work_id: i64) -> CoreResult<WorkDetailResponse> {
    let (original_title, first_chapter_id): (String, Option<i64>) = conn
        .query_row(
            "SELECT w.original_title,
                    (SELECT c.id FROM chapters c WHERE c.work_id = w.id AND c.deleted_at IS NULL ORDER BY c.rel_path ASC LIMIT 1)
             FROM works w WHERE w.id = ?1 AND w.deleted_at IS NULL",
            [work_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到作品 id={work_id}")))?;

    if let Some(cid) = first_chapter_id {
        let loc = get_chapter_disk_location(conn, cid)?;
        let parsed = extract_metadata_for_source(&loc.abs_path, loc.source_type, &original_title);
        apply_auto_metadata_to_work(conn, work_id, &parsed, true)?;
    }

    get_work_detail(conn, work_id)
}

// ============================================================
// Chapter 物理路径、页元数据缓存、进度与封面
// ============================================================

pub fn get_chapter_disk_location(
    conn: &Connection,
    chapter_id: i64,
) -> CoreResult<ChapterDiskLocation> {
    let row = conn
        .query_row(
            "SELECT c.id, c.work_id, r.path, c.rel_path, c.source_type,
                    c.file_mtime, c.content_hash, c.page_count
             FROM chapters c
             JOIN works w ON w.id = c.work_id
             JOIN library_roots r ON r.id = w.root_id
             WHERE c.id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL",
            [chapter_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, i64>(7)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

    let root_path = PathBuf::from(&row.2);
    let mut abs_path = root_path.clone();
    for seg in row.3.split('/') {
        if !seg.is_empty() {
            abs_path.push(seg);
        }
    }
    let source_type: SourceType = row.4.parse()?;

    Ok(ChapterDiskLocation {
        chapter_id: row.0,
        work_id: row.1,
        root_path,
        rel_path: row.3,
        abs_path,
        source_type,
        file_mtime: row.5,
        content_hash: row.6,
        page_count: row.7,
    })
}

pub fn get_cached_page_meta(conn: &Connection, chapter_id: i64) -> CoreResult<Vec<PageMeta>> {
    let mut stmt = conn.prepare(
        "SELECT page_index, entry_name, width, height
         FROM page_meta_cache
         WHERE chapter_id = ?1
         ORDER BY page_index ASC",
    )?;
    let rows = stmt
        .query_map([chapter_id], |row| {
            Ok(PageMeta {
                page_index: row.get::<_, i64>(0)? as usize,
                entry_name: row.get(1)?,
                width: row.get::<_, i64>(2)? as u32,
                height: row.get::<_, i64>(3)? as u32,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn save_page_meta_cache(
    conn: &mut Connection,
    chapter_id: i64,
    pages: &[PageMeta],
) -> CoreResult<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM page_meta_cache WHERE chapter_id = ?1", [chapter_id])?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO page_meta_cache (chapter_id, page_index, entry_name, width, height)
             VALUES (?1, ?2, ?3, ?4, ?5)",
        )?;
        for page in pages {
            stmt.execute(params![
                chapter_id,
                page.page_index as i64,
                &page.entry_name,
                i64::from(page.width),
                i64::from(page.height),
            ])?;
        }
    }
    tx.execute(
        "UPDATE chapters SET page_count = ?1 WHERE id = ?2",
        params![pages.len() as i64, chapter_id],
    )?;
    tx.commit()?;
    Ok(())
}

/// 记录篇目被阅读器真实打开（刷新 `last_opened_at` 并解除历史隐藏，同步推进 `reading_ledger`，绝不误改 `is_read` / `read_page` / `在看`）。
pub fn touch_chapter_opened(conn: &Connection, chapter_id: i64) -> CoreResult<ChapterItem> {
    let now = now_unix_ms();
    let affected = conn.execute(
        "UPDATE chapters
         SET last_opened_at = MAX(COALESCE(last_opened_at, 0), ?1),
             history_hidden_at = NULL,
             history_visibility_updated_at = MAX(history_visibility_updated_at, ?1),
             updated_at = MAX(updated_at, ?1)
         WHERE id = ?2 AND deleted_at IS NULL",
        params![now, chapter_id],
    )?;
    if affected == 0 {
        return Err(CoreError::NotFound(format!("未找到篇目 id={chapter_id}")));
    }
    let _ = crate::db::personal_lists::sync_local_chapter_to_ledger(
        conn,
        chapter_id,
        crate::db::personal_lists::LocalLedgerEvent::Opened { at: now },
    );
    get_chapter_item(conn, chapter_id)
}

/// 阅读器写入进度时的可选护栏与模式控制：
/// - `duration_only`: 仅累加阅读时长（未发生翻页交互时退出），绝不改动 `read_page` / `is_read` / 时间戳；
/// - `expected_read_page` / `expected_is_read`: 阅读器加载或上次落盘时的进度基线（乐观 CAS），
///   若期间数据库已被跨端同步推进，则拒绝旧窗口内存覆写并返回 `stale_rejected = true`。
#[derive(Debug, Clone, Copy, Default)]
pub struct ProgressWriteGuard {
    pub duration_only: bool,
    pub expected_read_page: Option<i64>,
    pub expected_is_read: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ChapterProgressWriteResult {
    pub chapter: ChapterItem,
    pub stale_rejected: bool,
}

/// 严格对齐 Mihon Vienna 的阅读进度、完结与历史口径：
/// - 后端绝不擅自因为 `read_page + 1 >= page_count` 就自动置 `is_read = 1`；
/// - 区分「阅读器自然看完 (`completed == Some(true)`)」与「手动标已读 (`is_read == Some(true)` 且 `completed != Some(true)`)」：
///   - 自然看完：置已读、锁 `marked_read_at`，同时刷新 `last_read_at` / `last_opened_at` 进历史；
///   - 手动标已读：置已读、锁 `marked_read_at`，**绝不伪造 `last_read_at` / `last_opened_at`**，不污染双端阅读历史；
/// - 已读篇目复读时保持 `read_page = page_count - 1` 与原 `marked_read_at` 不退步，仅刷新 `last_read_at` / `last_opened_at`；
/// - 每次状态变更同步写入 `reading_ledger`（含权威 `state_version`），确保 PC 标已读/撤回未读上传给手机后正确生效；
/// - 若携带 `session_duration_ms`，自动累加至本机 `reading_duration_buckets`。
pub fn update_chapter_progress(
    conn: &Connection,
    chapter_id: i64,
    read_page: i64,
    is_read: Option<bool>,
    completed: Option<bool>,
    session_duration_ms: Option<i64>,
) -> CoreResult<ChapterItem> {
    update_chapter_progress_with_guard(
        conn,
        chapter_id,
        read_page,
        is_read,
        completed,
        session_duration_ms,
        ProgressWriteGuard::default(),
    )
    .map(|res| res.chapter)
}

pub fn update_chapter_progress_with_guard(
    conn: &Connection,
    chapter_id: i64,
    read_page: i64,
    is_read: Option<bool>,
    completed: Option<bool>,
    session_duration_ms: Option<i64>,
    guard: ProgressWriteGuard,
) -> CoreResult<ChapterProgressWriteResult> {
    let (page_count, current_read_page, current_is_read): (i64, i64, bool) = conn
        .query_row(
            "SELECT page_count, read_page, is_read FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, i64>(2)? != 0)),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

    if guard.duration_only {
        if let Some(dur) = session_duration_ms {
            if dur > 0 {
                // H3.1 修复：duration_only 仅落盘阅读时长，绝不刷新 read_at 或复活已隐藏历史
                let _ = crate::db::personal_lists::record_local_reading_duration_with_options(
                    conn,
                    chapter_id,
                    dur,
                    false,
                );
            }
        }
        return Ok(ChapterProgressWriteResult {
            chapter: get_chapter_item(conn, chapter_id)?,
            stale_rejected: false,
        });
    }

    let max_idx = if page_count > 0 { page_count - 1 } else { read_page.max(0) };
    let clamped_page = read_page.max(0).min(max_idx);

    // 乐观 CAS 保护：仅对阅读器普通翻页/自然完结写入生效（显式手动标已读/未读不拦截）。
    // 若数据库中的进度或已读态已与阅读器加载/上次落盘基线不一致，说明后台同步或外部已更新进度，
    // 拒绝旧窗口覆写页码，但仍保留本次真实阅读时长并返回最新状态供前端弹出跳转提示。
    if is_read.is_none() {
        if let (Some(exp_page), Some(exp_read)) = (guard.expected_read_page, guard.expected_is_read) {
            let clamped_exp = exp_page.max(0).min(max_idx);
            let clamped_cur = current_read_page.max(0).min(max_idx);
            if current_is_read != exp_read || clamped_cur != clamped_exp {
                if let Some(dur) = session_duration_ms {
                    if dur > 0 {
                        // H3.1 修复：CAS 拒写时仅保留本次会话阅读时长，绝不篡改 read_at 或复活隐藏历史
                        let _ = crate::db::personal_lists::record_local_reading_duration_with_options(
                            conn,
                            chapter_id,
                            dur,
                            false,
                        );
                    }
                }
                return Ok(ChapterProgressWriteResult {
                    chapter: get_chapter_item(conn, chapter_id)?,
                    stale_rejected: true,
                });
            }
        }
    }

    let now = now_unix_ms();

    if is_read == Some(false) {
        // 显式标为未读：清空已读状态与完成时间戳；若页码归零同时清空 last_read_at
        if clamped_page == 0 {
            conn.execute(
                "UPDATE chapters
                 SET read_page = 0,
                     is_read = 0,
                     marked_read_at = NULL,
                     last_read_at = NULL,
                     updated_at = ?1
                 WHERE id = ?2",
                params![now, chapter_id],
            )?;
        } else {
            conn.execute(
                "UPDATE chapters
                 SET read_page = ?1,
                     is_read = 0,
                     marked_read_at = NULL,
                     updated_at = ?2
                 WHERE id = ?3",
                params![clamped_page, now, chapter_id],
            )?;
        }
        let _ = crate::db::personal_lists::sync_local_chapter_to_ledger(
            conn,
            chapter_id,
            crate::db::personal_lists::LocalLedgerEvent::MarkedUnread { at: now },
        );
    } else {
        let from_reader_complete = completed == Some(true);
        let manual_mark_read = is_read == Some(true) && !from_reader_complete;
        if from_reader_complete {
            let final_page = if page_count > 0 { page_count - 1 } else { clamped_page };
            conn.execute(
                "UPDATE chapters
                 SET read_page = ?1,
                     is_read = 1,
                     marked_read_at = COALESCE(marked_read_at, ?2),
                     last_read_at = ?2,
                     last_opened_at = MAX(COALESCE(last_opened_at, 0), ?2),
                     history_hidden_at = NULL,
                     history_visibility_updated_at = MAX(history_visibility_updated_at, ?2),
                     updated_at = ?2
                 WHERE id = ?3",
                params![final_page, now, chapter_id],
            )?;
            let _ = crate::db::personal_lists::sync_local_chapter_to_ledger(
                conn,
                chapter_id,
                crate::db::personal_lists::LocalLedgerEvent::Completed {
                    at: now,
                    from_reader: true,
                },
            );
        } else if manual_mark_read {
            let final_page = if page_count > 0 { page_count - 1 } else { clamped_page };
            conn.execute(
                "UPDATE chapters
                 SET read_page = ?1,
                     is_read = 1,
                     marked_read_at = COALESCE(marked_read_at, ?2),
                     updated_at = ?2
                 WHERE id = ?3",
                params![final_page, now, chapter_id],
            )?;
            let _ = crate::db::personal_lists::sync_local_chapter_to_ledger(
                conn,
                chapter_id,
                crate::db::personal_lists::LocalLedgerEvent::Completed {
                    at: now,
                    from_reader: false,
                },
            );
        } else if current_is_read {
            // 已读篇目复读：保持 read_page 处于末页且保留原 marked_read_at，不把已读进度倒退，同时刷新历史时间
            let keep_final_page = if page_count > 0 { page_count - 1 } else { clamped_page };
            conn.execute(
                "UPDATE chapters
                 SET read_page = ?1,
                     last_read_at = ?2,
                     last_opened_at = MAX(COALESCE(last_opened_at, 0), ?2),
                     history_hidden_at = NULL,
                     history_visibility_updated_at = MAX(history_visibility_updated_at, ?2),
                     updated_at = ?2
                 WHERE id = ?3",
                params![keep_final_page, now, chapter_id],
            )?;
            let _ = crate::db::personal_lists::sync_local_chapter_to_ledger(
                conn,
                chapter_id,
                crate::db::personal_lists::LocalLedgerEvent::Progress {
                    at: now,
                    has_read_activity: true,
                },
            );
        } else {
            // 未读篇目正常翻页：始终刷新 last_opened_at，仅读过第 2 页（read_page >= 2）才写 last_read_at
            let update_last_read = clamped_page >= 2;
            if update_last_read {
                conn.execute(
                    "UPDATE chapters
                     SET read_page = ?1,
                         last_read_at = ?2,
                         last_opened_at = MAX(COALESCE(last_opened_at, 0), ?2),
                         history_hidden_at = NULL,
                         history_visibility_updated_at = MAX(history_visibility_updated_at, ?2),
                         updated_at = ?2
                     WHERE id = ?3",
                    params![clamped_page, now, chapter_id],
                )?;
            } else {
                conn.execute(
                    "UPDATE chapters
                     SET read_page = ?1,
                         last_opened_at = MAX(COALESCE(last_opened_at, 0), ?2),
                         history_hidden_at = NULL,
                         history_visibility_updated_at = MAX(history_visibility_updated_at, ?2),
                         updated_at = ?2
                     WHERE id = ?3",
                    params![clamped_page, now, chapter_id],
                )?;
            }
            let _ = crate::db::personal_lists::sync_local_chapter_to_ledger(
                conn,
                chapter_id,
                crate::db::personal_lists::LocalLedgerEvent::Progress {
                    at: now,
                    has_read_activity: update_last_read,
                },
            );
        }
    }

    if let Some(dur) = session_duration_ms {
        if dur > 0 {
            let _ = crate::db::personal_lists::record_local_reading_duration(conn, chapter_id, dur);
        }
    }

    Ok(ChapterProgressWriteResult {
        chapter: get_chapter_item(conn, chapter_id)?,
        stale_rejected: false,
    })
}

/// 一键将整部作品的所有活跃篇目标为已读或未读（绝不伪造阅读历史时间，并同步维护 reading_ledger）。
pub fn set_work_chapters_read(
    conn: &Connection,
    work_id: i64,
    is_read: bool,
) -> CoreResult<WorkDetailResponse> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }

    let now = now_unix_ms();
    if is_read {
        conn.execute(
            "UPDATE chapters
             SET is_read = 1,
                 read_page = CASE WHEN page_count > 0 THEN page_count - 1 ELSE read_page END,
                 marked_read_at = COALESCE(marked_read_at, ?1),
                 updated_at = ?1
             WHERE work_id = ?2 AND deleted_at IS NULL",
            params![now, work_id],
        )?;
    } else {
        conn.execute(
            "UPDATE chapters
             SET is_read = 0,
                 read_page = 0,
                 marked_read_at = NULL,
                 last_read_at = NULL,
                 updated_at = ?1
             WHERE work_id = ?2 AND deleted_at IS NULL",
            params![now, work_id],
        )?;
    }
    let _ = crate::db::personal_lists::sync_work_chapters_read_to_ledger(conn, work_id, is_read, now);
    get_work_detail(conn, work_id)
}

// ============================================================
// 好本子（good_doujins）、标记（chapter_flags）与作品前端隐藏
// ============================================================

pub fn set_chapter_good_doujin(
    conn: &Connection,
    chapter_id: i64,
    active: bool,
) -> CoreResult<ChapterItem> {
    let work_id: i64 = conn
        .query_row(
            "SELECT work_id FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

    let now = now_unix_ms();
    if active {
        conn.execute(
            "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?3, NULL)
             ON CONFLICT(chapter_id) DO UPDATE SET
                work_id = excluded.work_id,
                marked_at = excluded.marked_at,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![chapter_id, work_id, now],
        )?;
    } else {
        conn.execute(
            "UPDATE good_doujins SET deleted_at = ?2, updated_at = ?2 WHERE chapter_id = ?1 AND deleted_at IS NULL",
            params![chapter_id, now],
        )?;
    }
    get_chapter_item(conn, chapter_id)
}

pub fn set_chapter_flag(
    conn: &Connection,
    chapter_id: i64,
    active: bool,
) -> CoreResult<ChapterItem> {
    let work_id: i64 = conn
        .query_row(
            "SELECT work_id FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

    let now = now_unix_ms();
    if active {
        conn.execute(
            "INSERT INTO chapter_flags (chapter_id, work_id, marked_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?3, NULL)
             ON CONFLICT(chapter_id) DO UPDATE SET
                work_id = excluded.work_id,
                marked_at = excluded.marked_at,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![chapter_id, work_id, now],
        )?;
    } else {
        conn.execute(
            "UPDATE chapter_flags SET deleted_at = ?2, updated_at = ?2 WHERE chapter_id = ?1 AND deleted_at IS NULL",
            params![chapter_id, now],
        )?;
    }
    crate::db::personal_lists::sync_chapter_flag_to_default_marks(
        conn, chapter_id, work_id, active, now,
    )?;
    get_chapter_item(conn, chapter_id)
}

pub fn set_work_good_doujin(
    conn: &Connection,
    work_id: i64,
    active: bool,
) -> CoreResult<WorkDetailResponse> {
    let chapters = list_chapters_for_work(conn, work_id)?;
    if chapters.is_empty() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }
    let now = now_unix_ms();
    if active {
        // 优先标当前未读首篇（单篇作品即唯一篇目）
        let target = chapters
            .iter()
            .find(|c| !c.is_read)
            .unwrap_or(&chapters[0]);
        conn.execute(
            "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?3, NULL)
             ON CONFLICT(chapter_id) DO UPDATE SET
                work_id = excluded.work_id,
                marked_at = excluded.marked_at,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![target.id, work_id, now],
        )?;
    } else {
        conn.execute(
            "UPDATE good_doujins SET deleted_at = ?2, updated_at = ?2 WHERE work_id = ?1 AND deleted_at IS NULL",
            params![work_id, now],
        )?;
    }
    get_work_detail(conn, work_id)
}

pub fn set_work_flag(
    conn: &Connection,
    work_id: i64,
    active: bool,
) -> CoreResult<WorkDetailResponse> {
    let chapters = list_chapters_for_work(conn, work_id)?;
    if chapters.is_empty() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }
    let now = now_unix_ms();
    if active {
        let target = chapters
            .iter()
            .find(|c| !c.is_read)
            .unwrap_or(&chapters[0]);
        conn.execute(
            "INSERT INTO chapter_flags (chapter_id, work_id, marked_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?3, NULL)
             ON CONFLICT(chapter_id) DO UPDATE SET
                work_id = excluded.work_id,
                marked_at = excluded.marked_at,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![target.id, work_id, now],
        )?;
        crate::db::personal_lists::sync_chapter_flag_to_default_marks(
            conn, target.id, work_id, true, now,
        )?;
    } else {
        conn.execute(
            "UPDATE chapter_flags SET deleted_at = ?2, updated_at = ?2 WHERE work_id = ?1 AND deleted_at IS NULL",
            params![work_id, now],
        )?;
        for ch in &chapters {
            let _ = crate::db::personal_lists::sync_chapter_flag_to_default_marks(
                conn, ch.id, work_id, false, now,
            );
        }
    }
    get_work_detail(conn, work_id)
}

pub fn set_work_hidden(conn: &Connection, work_id: i64, hidden: bool) -> CoreResult<()> {
    let now = now_unix_ms();
    let hidden_val = if hidden { Some(now) } else { None };
    let affected = conn.execute(
        "UPDATE works SET hidden_at = ?1, hidden_updated_at = ?2, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
        params![hidden_val, now, work_id],
    )?;
    if affected == 0 {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }
    Ok(())
}

pub fn list_hidden_works(conn: &Connection) -> CoreResult<Vec<HiddenWorkItem>> {
    let mut stmt = conn.prepare(
        "SELECT w.id, w.root_id, r.name, w.rel_path,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS display_title,
                (SELECT COUNT(1) FROM chapters c WHERE c.work_id = w.id AND c.deleted_at IS NULL) AS chapter_count,
                w.hidden_at
         FROM works w
         JOIN library_roots r ON r.id = w.root_id
         WHERE w.deleted_at IS NULL AND w.hidden_at IS NOT NULL
         ORDER BY w.hidden_at DESC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(HiddenWorkItem {
                id: r.get(0)?,
                root_id: r.get(1)?,
                root_name: r.get(2)?,
                rel_path: r.get(3)?,
                display_title: r.get(4)?,
                chapter_count: r.get(5)?,
                hidden_at: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[derive(Debug, Clone)]
pub struct WorkCoverInfo {
    pub custom_cover_hash: Option<String>,
    pub cover_source_chapter_rel: Option<String>,
    pub cover_source_page_index: Option<i64>,
    pub custom_cover_path: Option<String>,
    pub custom_cover_updated_at: i64,
    pub local_cover_path: Option<String>,
    pub local_cover_mtime: i64,
    pub first_chapter_id: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct ChapterCoverInfo {
    pub custom_cover_hash: Option<String>,
    pub cover_source_page_index: Option<i64>,
    pub custom_cover_path: Option<String>,
}

/// 返回作品对应的独立磁盘目录（若作品为孤立单文件压缩包则返回 None，绝不拆包）。
pub fn get_work_cover_dir(conn: &Connection, work_id: i64) -> CoreResult<Option<PathBuf>> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT r.path, w.rel_path
             FROM works w
             JOIN library_roots r ON r.id = w.root_id
             WHERE w.id = ?1 AND w.deleted_at IS NULL",
            [work_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((root_path, rel_path)) = row else {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    };
    let abs_path = PathBuf::from(root_path).join(rel_path);
    if abs_path.exists() && abs_path.is_dir() {
        Ok(Some(abs_path))
    } else {
        Ok(None)
    }
}

pub fn get_work_cover_info(conn: &Connection, work_id: i64) -> CoreResult<WorkCoverInfo> {
    let row: Option<(
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<String>,
        i64,
        Option<String>,
        i64,
    )> = conn
        .query_row(
            "SELECT custom_cover_hash, cover_source_chapter_rel, cover_source_page_index,
                    custom_cover_path, custom_cover_updated_at, local_cover_path, local_cover_mtime
             FROM works
             WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            },
        )
        .optional()?;
    let Some((
        custom_cover_hash,
        cover_source_chapter_rel,
        cover_source_page_index,
        custom_cover_path,
        custom_cover_updated_at,
        local_cover_path,
        local_cover_mtime,
    )) = row
    else {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    };

    let first_chapter_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM chapters
             WHERE work_id = ?1 AND deleted_at IS NULL
             ORDER BY rel_path ASC LIMIT 1",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;

    Ok(WorkCoverInfo {
        custom_cover_hash,
        cover_source_chapter_rel,
        cover_source_page_index,
        custom_cover_path,
        custom_cover_updated_at,
        local_cover_path,
        local_cover_mtime,
        first_chapter_id,
    })
}

#[derive(Debug, Clone)]
pub struct FolderCoverInfo {
    pub folder_id: i64,
    pub work_id: i64,
    pub rel_path: String,
    pub custom_cover_hash: Option<String>,
    pub cover_source_chapter_rel: Option<String>,
    pub cover_source_page_index: Option<i64>,
    pub custom_cover_path: Option<String>,
    pub custom_cover_updated_at: i64,
    pub local_cover_path: Option<String>,
    pub local_cover_mtime: i64,
    pub first_chapter_id: Option<i64>,
}

pub fn get_folder_cover_dir(conn: &Connection, folder_id: i64) -> CoreResult<Option<PathBuf>> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT r.path, f.rel_path
             FROM chapter_folders f
             JOIN works w ON w.id = f.work_id
             JOIN library_roots r ON r.id = w.root_id
             WHERE f.id = ?1 AND f.deleted_at IS NULL AND w.deleted_at IS NULL",
            [folder_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((root_path, rel_path)) = row else {
        return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
    };
    let abs_path = PathBuf::from(root_path).join(rel_path);
    if abs_path.exists() && abs_path.is_dir() {
        Ok(Some(abs_path))
    } else {
        Ok(None)
    }
}

pub fn get_folder_cover_info(conn: &Connection, folder_id: i64) -> CoreResult<FolderCoverInfo> {
    let row: Option<(
        i64,
        String,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<String>,
        i64,
        Option<String>,
        i64,
    )> = conn
        .query_row(
            "SELECT work_id, rel_path, custom_cover_hash, cover_source_chapter_rel, cover_source_page_index,
                    custom_cover_path, custom_cover_updated_at, local_cover_path, local_cover_mtime
             FROM chapter_folders
             WHERE id = ?1 AND deleted_at IS NULL",
            [folder_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                ))
            },
        )
        .optional()?;
    let Some((
        work_id,
        rel_path,
        custom_cover_hash,
        cover_source_chapter_rel,
        cover_source_page_index,
        custom_cover_path,
        custom_cover_updated_at,
        local_cover_path,
        local_cover_mtime,
    )) = row
    else {
        return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
    };

    let first_chapter_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM chapters
             WHERE work_id = ?1 AND folder_rel_path = ?2 AND deleted_at IS NULL
             ORDER BY CASE WHEN custom_order > 0 THEN 0 ELSE 1 END, custom_order ASC, rel_path ASC
             LIMIT 1",
            params![work_id, &rel_path],
            |r| r.get(0),
        )
        .optional()?;

    Ok(FolderCoverInfo {
        folder_id,
        work_id,
        rel_path,
        custom_cover_hash,
        cover_source_chapter_rel,
        cover_source_page_index,
        custom_cover_path,
        custom_cover_updated_at,
        local_cover_path,
        local_cover_mtime,
        first_chapter_id,
    })
}

pub fn find_folder_id_by_rel_path(
    conn: &Connection,
    work_id: i64,
    target_rel: &str,
) -> CoreResult<Option<i64>> {
    let norm_target = crate::sync::normalize_rel_path(target_rel);
    if norm_target.is_empty() {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT id, rel_path FROM chapter_folders WHERE work_id = ?1 AND deleted_at IS NULL",
    )?;
    let rows = stmt.query_map([work_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    for row in rows.flatten() {
        if crate::sync::normalize_rel_path(&row.1) == norm_target {
            return Ok(Some(row.0));
        }
    }
    Ok(None)
}

pub fn get_chapter_cover_info(conn: &Connection, chapter_id: i64) -> CoreResult<ChapterCoverInfo> {
    let row: Option<(Option<String>, Option<i64>, Option<String>)> = conn
        .query_row(
            "SELECT custom_cover_hash, cover_source_page_index, custom_cover_path
             FROM chapters
             WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((custom_cover_hash, cover_source_page_index, custom_cover_path)) = row else {
        return Err(CoreError::NotFound(format!("未找到篇目 id={chapter_id}")));
    };
    Ok(ChapterCoverInfo {
        custom_cover_hash,
        cover_source_page_index,
        custom_cover_path,
    })
}

pub fn find_chapter_id_by_rel_path(
    conn: &Connection,
    work_id: i64,
    target_rel: &str,
) -> CoreResult<Option<i64>> {
    let norm_target = crate::sync::normalize_rel_path(target_rel);
    if norm_target.is_empty() {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT id, rel_path FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
    )?;
    let rows: Vec<(i64, String)> = stmt
        .query_map([work_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    // 1) 精确规范路径匹配
    if let Some((id, _)) = rows
        .iter()
        .find(|(_, rel)| crate::sync::normalize_rel_path(rel) == norm_target)
    {
        return Ok(Some(*id));
    }
    // 2) 兼容相对文件名 / 后缀匹配（跨平台路径前缀略有差异时）
    let target_tail = norm_target.rsplit('/').next().unwrap_or(&norm_target);
    if let Some((id, _)) = rows.iter().find(|(_, rel)| {
        let nr = crate::sync::normalize_rel_path(rel);
        nr.ends_with(&format!("/{norm_target}"))
            || norm_target.ends_with(&format!("/{nr}"))
            || nr.rsplit('/').next() == Some(target_tail)
    }) {
        return Ok(Some(*id));
    }
    Ok(None)
}

pub fn get_work_cover_target(
    conn: &Connection,
    work_id: i64,
) -> CoreResult<(Option<String>, Option<String>, Option<i64>)> {
    let info = get_work_cover_info(conn, work_id)?;
    Ok((
        info.custom_cover_path,
        info.local_cover_path,
        info.first_chapter_id,
    ))
}

pub fn set_work_custom_cover(conn: &Connection, work_id: i64, cover_path: &str) -> CoreResult<()> {
    let now = now_unix_ms();
    let affected = conn.execute(
        "UPDATE works SET custom_cover_path = ?1, updated_at = ?2 WHERE id = ?3",
        params![cover_path, now, work_id],
    )?;
    if affected == 0 {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }
    Ok(())
}

// ============================================================
// Mihon Vienna 双随机池 + 50 部 / 1 小时作品级智能冷却池
// ============================================================

#[derive(Debug, Clone)]
struct RandomCandidate {
    work_id: i64,
    chapter_id: i64,
    work_title: String,
    chapter_title: String,
    rel_path: String,
    folder_rel_path: Option<String>,
    read_page: i64,
    page_count: i64,
    is_read: bool,
    #[allow(dead_code)]
    is_good_doujin: bool,
}

/// 按「顶层条目（直属单篇 + 子文件夹）等概率抽取 → 抽中多话文件夹时落到最早未读话（全已读则第 1 话）」策略选出 1 篇。
fn pick_fair_candidate_in_work(
    candidates: &[RandomCandidate],
    rng: &mut impl rand::Rng,
) -> Option<RandomCandidate> {
    if candidates.is_empty() {
        return None;
    }
    let mut by_entry: HashMap<String, Vec<&RandomCandidate>> = HashMap::new();
    for c in candidates {
        let key = c
            .folder_rel_path
            .clone()
            .unwrap_or_else(|| format!("ch:{}", c.chapter_id));
        by_entry.entry(key).or_default().push(c);
    }
    let keys: Vec<String> = by_entry.keys().cloned().collect();
    let picked_key = keys.choose(rng)?;
    let mut group = by_entry.remove(picked_key)?;
    if group.len() == 1 {
        return Some(group[0].clone());
    }
    group.sort_by(|a, b| {
        natural_cmp(&a.rel_path, &b.rel_path).then_with(|| a.chapter_id.cmp(&b.chapter_id))
    });
    group
        .iter()
        .find(|c| !c.is_read)
        .copied()
        .or_else(|| group.first().copied())
        .cloned()
}

fn query_in_work_candidates(conn: &Connection, work_id: i64) -> CoreResult<Vec<RandomCandidate>> {
    let mut stmt = conn.prepare(
        "SELECT w.id, c.id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title),
                CASE
                    WHEN cfld.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(cfld.translated_title), ''), cfld.original_title) || ' · ' || COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title)
                    ELSE COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title)
                END,
                c.rel_path, c.folder_rel_path,
                c.read_page, c.page_count, c.is_read,
                CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         WHERE w.id = ?1 AND w.deleted_at IS NULL AND c.deleted_at IS NULL",
    )?;
    let rows = stmt
        .query_map([work_id], |row| {
            Ok(RandomCandidate {
                work_id: row.get(0)?,
                chapter_id: row.get(1)?,
                work_title: row.get(2)?,
                chapter_title: row.get(3)?,
                rel_path: row.get(4)?,
                folder_rel_path: row.get(5)?,
                read_page: row.get(6)?,
                page_count: row.get(7)?,
                is_read: row.get::<_, i64>(8)? != 0,
                is_good_doujin: row.get::<_, i64>(9)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 好本子随机池（对齐 Mihon `ReaderViewModel.findRandomGoodDoujinTarget` + 兜底）：
/// 找出所有名下含红心篇目的作者，加载其全部活跃篇目并标记红心状态；
/// 后续按作者分组：优先抽该作者未读篇目，全读完时兜底抽该作者红心篇目。
fn query_good_doujin_candidates(
    conn: &Connection,
    root_id: Option<i64>,
) -> CoreResult<Vec<RandomCandidate>> {
    let (where_root, bind): (&str, Vec<Value>) = match root_id {
        Some(rid) => ("AND w.root_id = ?", vec![Value::Integer(rid)]),
        None => ("", vec![]),
    };
    let sql = format!(
        "SELECT w.id, c.id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title),
                CASE
                    WHEN cfld.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(cfld.translated_title), ''), cfld.original_title) || ' · ' || COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title)
                    ELSE COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title)
                END,
                c.rel_path, c.folder_rel_path,
                c.read_page, c.page_count, c.is_read,
                CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END
         FROM works w
         JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         WHERE w.deleted_at IS NULL AND w.hidden_at IS NULL {where_root}
           AND EXISTS (
               SELECT 1 FROM good_doujins gd_w
               JOIN chapters c_w ON c_w.id = gd_w.chapter_id AND c_w.deleted_at IS NULL
               WHERE gd_w.work_id = w.id AND gd_w.deleted_at IS NULL
           )"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(bind.iter()), |row| {
            Ok(RandomCandidate {
                work_id: row.get(0)?,
                chapter_id: row.get(1)?,
                work_title: row.get(2)?,
                chapter_title: row.get(3)?,
                rel_path: row.get(4)?,
                folder_rel_path: row.get(5)?,
                read_page: row.get(6)?,
                page_count: row.get(7)?,
                is_read: row.get::<_, i64>(8)? != 0,
                is_good_doujin: row.get::<_, i64>(9)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// 对齐 Mihon `LocalRandomScope.resolveLocalMangaIds`：
/// 若 `anchor_work_id` 属于自定义分类，返回同分类集合下的全部作品 ID；
/// 若它未归入任何分类，返回所有未归类的本地作品 ID。
fn resolve_anchor_shelf_work_ids(conn: &Connection, anchor_work_id: i64) -> CoreResult<HashSet<i64>> {
    let mut cat_stmt = conn.prepare(
        "SELECT ci.collection_id
         FROM collection_items ci
         JOIN collections col ON col.id = ci.collection_id
         WHERE ci.work_id = ?1 AND ci.deleted_at IS NULL AND col.deleted_at IS NULL",
    )?;
    let cat_ids: Vec<i64> = cat_stmt
        .query_map([anchor_work_id], |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;

    if cat_ids.is_empty() {
        let mut stmt = conn.prepare(
            "SELECT w.id
             FROM works w
             WHERE w.deleted_at IS NULL AND w.hidden_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM collection_items ci
                   JOIN collections col ON col.id = ci.collection_id
                   WHERE ci.work_id = w.id AND ci.deleted_at IS NULL AND col.deleted_at IS NULL
               )",
        )?;
        let ids: HashSet<i64> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        return Ok(ids);
    }

    let placeholders = vec!["?"; cat_ids.len()].join(", ");
    let sql = format!(
        "SELECT DISTINCT ci.work_id
         FROM collection_items ci
         JOIN collections col ON col.id = ci.collection_id
         JOIN works w ON w.id = ci.work_id
         WHERE ci.collection_id IN ({placeholders})
           AND ci.deleted_at IS NULL
           AND col.deleted_at IS NULL
           AND w.deleted_at IS NULL
           AND w.hidden_at IS NULL"
    );
    let mut stmt = conn.prepare(&sql)?;
    let bind: Vec<Value> = cat_ids.into_iter().map(Value::Integer).collect();
    let ids: HashSet<i64> = stmt
        .query_map(params_from_iter(bind.iter()), |r| r.get(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(ids)
}

fn query_filtered_candidates(
    conn: &Connection,
    req: &RandomPickRequest,
) -> CoreResult<Vec<RandomCandidate>> {
    let works_query = WorksQuery {
        q: req.q.clone(),
        status: req.status,
        mark_mode: req.mark_mode,
        favorite_only: req.favorite_only,
        root_id: req.root_id,
        artist: req.artist.clone(),
        tag_id: req.tag_id,
        collection_id: req.collection_id,
        personal_list_id: req.personal_list_id,
        min_rating: req.min_rating,
        sort: WorkSort::Updated,
        sort_dir: None,
        limit: Some(5000),
        offset: Some(0),
    };
    let (cte, mut bind_values) = work_scope_cte_and_params(&works_query, true);
    let status_clause = match req.status {
        ReadStatusFilter::All => "",
        ReadStatusFilter::Remaining => "AND cl.read_status != 'finished'",
        ReadStatusFilter::InProgress => "AND cl.read_status = 'in_progress'",
        ReadStatusFilter::Finished => "AND cl.read_status = 'finished'",
    };
    // 严格对齐 Mihon `readingRandomPoolCandidates`：
    // ALL → 全部篇目；Remaining/InProgress → 仅未读篇目；Finished → 仅已读篇目。
    let chapter_read_clause = match req.status {
        ReadStatusFilter::All => "",
        ReadStatusFilter::Remaining | ReadStatusFilter::InProgress => "AND c.is_read = 0",
        ReadStatusFilter::Finished => "AND c.is_read = 1",
    };
    let chapter_mark_clause = match req.mark_mode {
        MarkFilterMode::None => "",
        MarkFilterMode::GoodDoujin => "AND gd.chapter_id IS NOT NULL",
        MarkFilterMode::Flagged => "AND cf.chapter_id IS NOT NULL",
    };
    let personal_list_clause = if let Some(lid) = req.personal_list_id {
        bind_values.push(Value::Integer(lid));
        bind_values.push(Value::Integer(lid));
        "AND (
            EXISTS (SELECT 1 FROM personal_list_items pli_w WHERE pli_w.list_id = ? AND pli_w.work_id = cl.id AND pli_w.chapter_key = 0 AND pli_w.deleted_at IS NULL)
            OR EXISTS (SELECT 1 FROM personal_list_items pli_c WHERE pli_c.list_id = ? AND pli_c.chapter_key = c.id AND pli_c.deleted_at IS NULL)
        )"
    } else {
        ""
    };

    let sql = format!(
        "{cte}
         SELECT cl.id, c.id, cl.display_title,
                CASE
                    WHEN cfld.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(cfld.translated_title), ''), cfld.original_title) || ' · ' || COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title)
                    ELSE COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title)
                END,
                c.rel_path, c.folder_rel_path,
                c.read_page, c.page_count, c.is_read,
                CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END
         FROM classified cl
         JOIN chapters c ON c.work_id = cl.id AND c.deleted_at IS NULL
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id AND gd.deleted_at IS NULL
         LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id AND cf.deleted_at IS NULL
         WHERE 1 = 1 {status_clause} {chapter_read_clause} {chapter_mark_clause} {personal_list_clause}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt
        .query_map(params_from_iter(bind_values.iter()), |row| {
            Ok(RandomCandidate {
                work_id: row.get(0)?,
                chapter_id: row.get(1)?,
                work_title: row.get(2)?,
                chapter_title: row.get(3)?,
                rel_path: row.get(4)?,
                folder_rel_path: row.get(5)?,
                read_page: row.get(6)?,
                page_count: row.get(7)?,
                is_read: row.get::<_, i64>(8)? != 0,
                is_good_doujin: row.get::<_, i64>(9)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 当未显式指定分类且携带 anchor_work_id 时，对齐 Mihon LocalRandomScope 锚定同书架分类；
    // 若锚定结果只有当前作者或为空，则温和回退至全量筛选结果。
    if req.collection_id.is_none() {
        if let Some(anchor_id) = req.anchor_work_id {
            let allowed = resolve_anchor_shelf_work_ids(conn, anchor_id)?;
            if !allowed.is_empty() {
                let scoped: Vec<RandomCandidate> = rows
                    .iter()
                    .filter(|c| allowed.contains(&c.work_id))
                    .cloned()
                    .collect();
                let has_other_work = scoped.iter().any(|c| Some(c.work_id) != req.exclude_work_id);
                if has_other_work || (!scoped.is_empty() && rows.iter().all(|c| Some(c.work_id) == req.exclude_work_id)) {
                    rows = scoped;
                }
            }
        }
    }

    Ok(rows)
}

pub fn pick_random_chapter(
    conn: &mut Connection,
    req: &RandomPickRequest,
) -> CoreResult<RandomPickResponse> {
    let now = now_unix_ms();
    let cutoff = now - RANDOM_COOLDOWN_WINDOW_MS;

    // 清理过期冷却记录（超过 1 小时）
    conn.execute("DELETE FROM random_cooldown WHERE picked_at < ?1", [cutoff])?;

    let effective_pool = if req.pool == RandomPoolKind::GoodDoujin {
        RandomPoolKind::GoodDoujin
    } else if req.pool == RandomPoolKind::InWork {
        RandomPoolKind::InWork
    } else {
        RandomPoolKind::Filtered
    };

    // 1) 构造原始候选篇目集合
    let mut candidates = match effective_pool {
        RandomPoolKind::InWork => {
            let wid = req.work_id.ok_or_else(|| {
                CoreError::InvalidInput("作品内随机抽取需要提供 work_id".to_string())
            })?;
            let in_work: Vec<RandomCandidate> = query_in_work_candidates(conn, wid)?
                .into_iter()
                .filter(|c| Some(c.chapter_id) != req.exclude_chapter_id)
                .collect();
            if in_work.is_empty() {
                return Err(CoreError::NotFound("当前作品内没有可抽取的其他篇目".to_string()));
            }
            in_work
        }
        RandomPoolKind::GoodDoujin => query_good_doujin_candidates(conn, req.root_id)?,
        RandomPoolKind::Filtered => query_filtered_candidates(conn, req)?,
    };

    // 永不抽到当前正在阅读的同一篇
    candidates.retain(|c| Some(c.chapter_id) != req.exclude_chapter_id);

    if candidates.is_empty() {
        let msg = if effective_pool == RandomPoolKind::GoodDoujin {
            "还没有标记「珍藏」，请先给喜欢的篇目点亮红心"
        } else {
            "当前筛选池内没有可随机抽取的其他作品或篇目"
        };
        return Err(CoreError::NotFound(msg.to_string()));
    }

    // 2) 作品内随机：直接优先从未读篇抽取，不污染跨作品冷却表
    if effective_pool == RandomPoolKind::InWork {
        let unread_only: Vec<RandomCandidate> =
            candidates.iter().filter(|c| !c.is_read).cloned().collect();
        let final_choices = if unread_only.is_empty() {
            candidates
        } else {
            unread_only
        };
        let mut rng = rand::rng();
        let picked = pick_fair_candidate_in_work(&final_choices, &mut rng)
            .ok_or_else(|| CoreError::NotFound("没有可抽取的篇目".to_string()))?;
        return Ok(RandomPickResponse {
            pool: RandomPoolKind::InWork,
            work_id: picked.work_id,
            chapter_id: picked.chapter_id,
            work_title: picked.work_title,
            chapter_title: picked.chapter_title,
            read_page: picked.read_page,
            page_count: picked.page_count,
            is_read: picked.is_read,
            cooldown_reset: false,
            candidate_works: 1,
        });
    }

    // 3) 过滤与按作品分组：
    // - 珍藏随机：严格对齐手机端 `goodDoujinRandomPoolCandidates`，仅抽红心作者名下的未读篇目（绝不兜底塞已读）；
    // - 普通随机（status = All）：优先只从未读篇目抽取，避免藏库默认「全部」下频频随到已读本（如需回顾可切至「看完」筛选）；
    // - 普通随机（Remaining / InProgress / Finished）：已在 SQL 严格按状态过滤。
    if effective_pool == RandomPoolKind::Filtered && req.status == ReadStatusFilter::All {
        let unread_candidates: Vec<RandomCandidate> =
            candidates.iter().filter(|c| !c.is_read).cloned().collect();
        if unread_candidates.is_empty() {
            return Err(CoreError::NotFound(
                "当前筛选池内的作品已全部读完（可切至「看完」筛选回顾）".to_string(),
            ));
        }
        candidates = unread_candidates;
    }

    let mut by_work: HashMap<i64, Vec<RandomCandidate>> = HashMap::new();
    for item in candidates {
        by_work.entry(item.work_id).or_default().push(item);
    }
    if effective_pool == RandomPoolKind::GoodDoujin {
        by_work.retain(|_, chs| {
            let unread: Vec<RandomCandidate> = chs.iter().filter(|c| !c.is_read).cloned().collect();
            if !unread.is_empty() {
                *chs = unread;
                true
            } else {
                false
            }
        });
        if by_work.is_empty() {
            return Err(CoreError::NotFound(
                "珍藏作者的篇目已全部读完".to_string(),
            ));
        }
    }

    let pool_work_ids: HashSet<i64> = by_work.keys().copied().collect();
    let pool_size = pool_work_ids.len();

    // 4) 读取当前 1 小时内最新 50 部作品冷却记录（按 picked_at DESC）
    let mut cooldown_entries: Vec<(i64, i64)> = {
        let mut stmt = conn.prepare(
            "SELECT work_id, picked_at FROM random_cooldown
             WHERE picked_at >= ?1
             ORDER BY picked_at DESC, id DESC
             LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![cutoff, RANDOM_COOLDOWN_MAX_ENTRIES], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let cooled_set: HashSet<i64> = cooldown_entries.iter().map(|(wid, _)| *wid).collect();

    // 若候选池有多部作品，优先避免立刻抽到当前正在看的同一作品
    let exclude_current_work = if pool_size > 1 {
        req.exclude_work_id
    } else {
        None
    };

    let mut available_works: Vec<i64> = pool_work_ids
        .iter()
        .copied()
        .filter(|wid| !cooled_set.contains(wid) && Some(*wid) != exclude_current_work)
        .collect();

    // 5) 对齐 Mihon RandomSelectionCooldown.resolvePool：
    // 要求可用池 >= min(2, pool_size) 避免池子退化为固定 1 本乒乓；
    // 耗尽时仅释放本池内除「最新 1 部」之外的冷却记录，绝不清空其他池！
    let mut cooldown_reset = false;
    let min_available = pool_size.min(2);
    if available_works.len() < min_available {
        let newest_in_pool: Option<i64> = cooldown_entries
            .iter()
            .find(|(wid, _)| pool_work_ids.contains(wid))
            .map(|(wid, _)| *wid);

        let keep_wid = if pool_size >= 2 {
            newest_in_pool.or(exclude_current_work)
        } else {
            None
        };

        let to_release: Vec<i64> = cooldown_entries
            .iter()
            .filter(|(wid, _)| pool_work_ids.contains(wid) && Some(*wid) != keep_wid)
            .map(|(wid, _)| *wid)
            .collect();

        if !to_release.is_empty() {
            let tx = conn.transaction()?;
            for wid in &to_release {
                tx.execute("DELETE FROM random_cooldown WHERE work_id = ?1", [wid])?;
            }
            tx.commit()?;
            cooldown_entries.retain(|(wid, _)| !to_release.contains(wid));
            cooldown_reset = true;
        } else if pool_size == 1 {
            // 仅剩 1 部作品且在冷却中：直接释放以允许重看
            let only_wid = *pool_work_ids.iter().next().unwrap();
            let removed =
                conn.execute("DELETE FROM random_cooldown WHERE work_id = ?1", [only_wid])?;
            if removed > 0 {
                cooldown_reset = true;
            }
            cooldown_entries.retain(|(wid, _)| *wid != only_wid);
        }

        let refreshed_cooled: HashSet<i64> =
            cooldown_entries.iter().map(|(wid, _)| *wid).collect();
        available_works = pool_work_ids
            .iter()
            .copied()
            .filter(|wid| !refreshed_cooled.contains(wid) && Some(*wid) != exclude_current_work)
            .collect();

        if available_works.is_empty() {
            available_works = pool_work_ids
                .iter()
                .copied()
                .filter(|wid| Some(*wid) != exclude_current_work)
                .collect();
            if available_works.is_empty() {
                available_works = pool_work_ids.iter().copied().collect();
            }
        }
    }

    // 6) 三段公平抽取：先抽作者作品 → 再等概率抽顶层条目（直属单篇/文件夹）→ 文件夹内自动落到最早未读话
    let candidate_works = available_works.len();
    let mut rng = rand::rng();
    let picked_work_id = *available_works
        .choose(&mut rng)
        .ok_or_else(|| CoreError::NotFound("没有可抽取的候选作品".to_string()))?;
    let picked = by_work
        .get(&picked_work_id)
        .and_then(|chs| pick_fair_candidate_in_work(chs, &mut rng))
        .ok_or_else(|| CoreError::NotFound("没有可抽取的候选篇目".to_string()))?;

    // 7) 对齐手机端 `rememberSkippedManga`：先冷却刚跳出的当前作品，再冷却新抽中的作品并维持最新 50 部上限
    if let Some(departed_wid) = req.exclude_work_id {
        if departed_wid > 0 && departed_wid != picked.work_id {
            let departed_cid = req.exclude_chapter_id.unwrap_or(picked.chapter_id);
            let _ = conn.execute(
                "INSERT INTO random_cooldown (work_id, chapter_id, picked_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(work_id) DO UPDATE SET chapter_id = excluded.chapter_id, picked_at = MAX(picked_at, excluded.picked_at)",
                params![departed_wid, departed_cid, now.saturating_sub(1)],
            );
        }
    }
    conn.execute(
        "INSERT INTO random_cooldown (work_id, chapter_id, picked_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(work_id) DO UPDATE SET chapter_id = excluded.chapter_id, picked_at = excluded.picked_at",
        params![picked.work_id, picked.chapter_id, now],
    )?;
    conn.execute(
        "DELETE FROM random_cooldown
         WHERE id NOT IN (
             SELECT id FROM random_cooldown ORDER BY picked_at DESC, id DESC LIMIT ?1
         )",
        [RANDOM_COOLDOWN_MAX_ENTRIES],
    )?;

    Ok(RandomPickResponse {
        pool: effective_pool,
        work_id: picked.work_id,
        chapter_id: picked.chapter_id,
        work_title: picked.work_title,
        chapter_title: picked.chapter_title,
        read_page: picked.read_page,
        page_count: picked.page_count,
        is_read: picked.is_read,
        cooldown_reset,
        candidate_works,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::Database, new_sync_uid};
    use tempfile::tempdir;

    fn seed_sample_library(db: &Database) -> (i64, Vec<i64>, Vec<i64>) {
        let conn = db.get_conn().unwrap();
        let now = now_unix_ms();
        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Test', 'Test', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();

        let mut work_ids = Vec::new();
        let mut chapter_ids = Vec::new();

        for idx in 1..=4 {
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, favorite, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?6)",
                params![
                    new_sync_uid(),
                    root_id,
                    format!("Book{idx}.cbz"),
                    format!("Book {idx}"),
                    i64::from(idx == 1),
                    now + idx
                ],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            work_ids.push(wid);

            let (read_page, is_read) = match idx {
                1 => (0, 0),  // 未看（页0）
                2 => (1, 0),  // 刚翻到第2页（< 门槛，仍属未在看，仅在剩余池）
                3 => (3, 0),  // 读过第2页 → 在看（也在剩余池）
                _ => (9, 1),  // 看完
            };
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'zip', ?4, 10, ?5, ?6, ?7, ?7)",
                params![
                    new_sync_uid(),
                    wid,
                    format!("Book{idx}.cbz"),
                    format!("Book {idx}"),
                    read_page,
                    is_read,
                    now + idx
                ],
            )
            .unwrap();
            chapter_ids.push(conn.last_insert_rowid());
        }

        (root_id, work_ids, chapter_ids)
    }

    #[test]
    fn mihon_filter_counts_strictly_follow_read_page_threshold_and_hide() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let (_, work_ids, chapter_ids) = seed_sample_library(&db);

        let conn = db.get_conn().unwrap();
        let all = list_works(&conn, &WorksQuery::default()).unwrap();
        assert_eq!(all.counts.all, 4);
        assert_eq!(all.counts.remaining, 3); // Book1 + Book2 + Book3 均未看完
        assert_eq!(all.counts.in_progress, 1); // 仅 Book3（read_page >= 2）算在看
        assert_eq!(all.counts.finished, 1); // Book4
        assert_eq!(all.counts.favorite, 1);
        assert_eq!(all.items.len(), 4);

        // 标记 Book1 为好本子、Book3 为标记
        set_chapter_good_doujin(&conn, chapter_ids[0], true).unwrap();
        set_chapter_flag(&conn, chapter_ids[2], true).unwrap();

        let gd = list_works(
            &conn,
            &WorksQuery {
                mark_mode: MarkFilterMode::GoodDoujin,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(gd.total, 1);
        assert_eq!(gd.counts.good_doujin, 1);
        assert_eq!(gd.counts.flagged, 1);
        assert_eq!(gd.items[0].id, work_ids[0]);

        // 隐藏 Book2 后全计数同步减少，取消隐藏后原样恢复
        set_work_hidden(&conn, work_ids[1], true).unwrap();
        let after_hide = list_works(&conn, &WorksQuery::default()).unwrap();
        assert_eq!(after_hide.counts.all, 3);
        assert_eq!(after_hide.counts.remaining, 2);
        assert_eq!(list_hidden_works(&conn).unwrap().len(), 1);

        set_work_hidden(&conn, work_ids[1], false).unwrap();
        assert_eq!(list_works(&conn, &WorksQuery::default()).unwrap().counts.all, 4);
    }

    #[test]
    fn progress_update_does_not_auto_complete_without_explicit_completion() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let (_, _, chapter_ids) = seed_sample_library(&db);
        let conn = db.get_conn().unwrap();

        // 仅打开不触发在看或已读
        let opened = touch_chapter_opened(&conn, chapter_ids[0]).unwrap();
        assert!(!opened.is_read);
        assert!(opened.last_opened_at.is_some());
        assert!(opened.last_read_at.is_none());

        // 传入末页但未声明 completed=true，后端绝不擅自标已读
        let not_done =
            update_chapter_progress(&conn, chapter_ids[0], 9, None, Some(false), None).unwrap();
        assert!(!not_done.is_read);
        assert!(not_done.marked_read_at.is_none());

        // 显式 completed=true 才标已读并锁定 marked_read_at
        let done =
            update_chapter_progress(&conn, chapter_ids[0], 9, None, Some(true), Some(15_000))
                .unwrap();
        assert!(done.is_read);
        let first_marked = done.marked_read_at.expect("marked_read_at should be set");

        // 复读已读篇目不篡改原 marked_read_at
        let reread =
            update_chapter_progress(&conn, chapter_ids[0], 2, None, Some(false), None).unwrap();
        assert!(reread.is_read);
        assert_eq!(reread.marked_read_at, Some(first_marked));
    }

    #[test]
    fn dual_random_pools_and_smart_pool_cooldown_isolation() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let (_, work_ids, chapter_ids) = seed_sample_library(&db);
        let mut conn = db.get_conn().unwrap();

        // 把 Book1 和 Book2 设为好本子
        set_chapter_good_doujin(&conn, chapter_ids[0], true).unwrap();
        set_chapter_good_doujin(&conn, chapter_ids[1], true).unwrap();

        // 普通池在默认 all 下优先只抽未读（Book1 / Book2 / Book3，排除已读 Book4），前 2 次不触发冷却重置
        let mut filtered_seen = HashSet::new();
        for _ in 0..2 {
            let pick = pick_random_chapter(
                &mut conn,
                &RandomPickRequest {
                    pool: RandomPoolKind::Filtered,
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(!pick.cooldown_reset);
            assert!(!pick.is_read);
            assert!(filtered_seen.insert(pick.work_id));
        }

        // 好本子池仅抽取 Book1 / Book2，耗尽时不清空普通池无关记录
        let g1 = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                pool: RandomPoolKind::GoodDoujin,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(g1.work_id == work_ids[0] || g1.work_id == work_ids[1]);

        let g2 = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                pool: RandomPoolKind::GoodDoujin,
                exclude_work_id: Some(g1.work_id),
                exclude_chapter_id: Some(g1.chapter_id),
                ..Default::default()
            },
        )
        .unwrap();
        assert_ne!(g2.work_id, g1.work_id);
        assert!(g2.work_id == work_ids[0] || g2.work_id == work_ids[1]);
    }

    #[test]
    fn create_root_blocks_nested_subfolders() {
        let tmp = tempdir().unwrap();
        let parent = tmp.path().join("MihonLocal");
        let child = parent.join("(A)C (Yoshi Yoshiyuki)");
        std::fs::create_dir_all(&child).unwrap();

        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let conn = db.get_conn().unwrap();
        create_root(&conn, &parent.display().to_string(), None, true).unwrap();
        let err = create_root(&conn, &child.display().to_string(), None, true).unwrap_err();
        assert!(matches!(err, CoreError::Conflict(_)));
    }

    #[test]
    fn random_respects_status_anchor_and_good_doujin_fallback() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/TestLib', 'TestLib', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();

        // 两个合集：Author1（含 1 篇已读红心 + 1 篇未读）、Author2（仅 1 篇已读红心），Author3（在另一个分类下）
        let mut wids = Vec::new();
        for name in ["Author1", "Author2", "Author3"] {
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?3, ?4, ?4)",
                params![new_sync_uid(), rid, name, now],
            )
            .unwrap();
            wids.push(conn.last_insert_rowid());
        }
        let insert_ch = |wid: i64, rel: &str, is_read: i64| -> i64 {
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'zip', ?3, 20, ?4, ?5, ?6, ?6)",
                params![new_sync_uid(), wid, rel, if is_read == 1 { 19 } else { 0 }, is_read, now],
            )
            .unwrap();
            conn.last_insert_rowid()
        };
        let a1_read_gd = insert_ch(wids[0], "Author1/Ch1.cbz", 1);
        let a1_unread = insert_ch(wids[0], "Author1/Ch2.cbz", 0);
        let a2_read_gd = insert_ch(wids[1], "Author2/Ch1.cbz", 1);
        let a3_unread = insert_ch(wids[2], "Author3/Ch1.cbz", 0);

        // 把 Author3 放进独立分类，Author1 和 Author2 保持未归类
        let cat_other = create_collection(&conn, "分类B").unwrap();
        set_work_collections(&mut conn, wids[2], &[cat_other.id]).unwrap();

        // 1) 未指定分类但 anchor_work_id = Author1（未归类）+ Remaining，应留在未归类且只抽未读（a1_unread）
        let pick_rem = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                pool: RandomPoolKind::Filtered,
                status: ReadStatusFilter::Remaining,
                anchor_work_id: Some(wids[0]),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(pick_rem.chapter_id, a1_unread);
        assert_ne!(pick_rem.chapter_id, a3_unread);

        // 2) Finished 筛选只抽已读篇目
        let pick_fin = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                pool: RandomPoolKind::Filtered,
                status: ReadStatusFilter::Finished,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(pick_fin.chapter_id == a1_read_gd || pick_fin.chapter_id == a2_read_gd);

        // 3) 好本子随机严格对齐手机端 `goodDoujinRandomPoolCandidates`：
        // Author1 还有未读时抽未读 a1_unread；排除 Author1 后 Author2 全已读绝不兜底抽已读红心，直接报错提示已全部读完
        set_chapter_good_doujin(&conn, a1_read_gd, true).unwrap();
        set_chapter_good_doujin(&conn, a2_read_gd, true).unwrap();

        let gd_a1 = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                pool: RandomPoolKind::GoodDoujin,
                exclude_work_id: Some(wids[1]),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(gd_a1.work_id, wids[0]);
        assert_eq!(gd_a1.chapter_id, a1_unread);
        assert!(!gd_a1.is_read);

        // 将 a1_unread 也标为已读后，珍藏池全部读完，绝不再抽已读旧本
        update_chapter_progress(&conn, a1_unread, 19, Some(true), None, None).unwrap();
        let gd_exhausted = pick_random_chapter(
            &mut conn,
            &RandomPickRequest {
                pool: RandomPoolKind::GoodDoujin,
                ..Default::default()
            },
        );
        assert!(matches!(gd_exhausted, Err(CoreError::NotFound(_))));
    }

    #[test]
    fn manual_mark_read_does_not_forge_history_and_updates_ledger() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let (_, work_ids, chapter_ids) = seed_sample_library(&db);
        let conn = db.get_conn().unwrap();

        // 1) 单篇手动标已读（is_read=Some(true), completed=None）：
        // 必须置 is_read=1 与 marked_read_at，但绝不伪造 last_read_at / last_opened_at，也不进历史列表
        let ch = update_chapter_progress(&conn, chapter_ids[0], 9, Some(true), None, None).unwrap();
        assert!(ch.is_read);
        assert!(ch.marked_read_at.is_some());
        assert!(ch.last_read_at.is_none());

        let (lra, loa): (Option<i64>, Option<i64>) = conn
            .query_row(
                "SELECT last_read_at, last_opened_at FROM chapters WHERE id = ?1",
                [chapter_ids[0]],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(lra.is_none());
        assert!(loa.is_none());

        // 同步写入了 reading_ledger：completed=1, state_version=1, read_at=0, hidden=1（不伪造历史）
        let (comp, sv, ra, hid): (i64, i64, i64, i64) = conn
            .query_row(
                "SELECT completed, state_version, read_at, hidden FROM reading_ledger WHERE source_id = 0 AND chapter_url = 'Book1.cbz'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!((comp, sv, ra, hid), (1, 1, 0, 1));

        let hist = crate::db::personal_lists::list_unified_history(&conn, None, 20).unwrap();
        assert!(hist.items.is_empty());

        // 2) 显式撤回未读：reading_ledger 推进 state_version=2, completed=0，便于同步到手机权威生效
        let unread_ch = update_chapter_progress(&conn, chapter_ids[0], 0, Some(false), None, None).unwrap();
        assert!(!unread_ch.is_read);
        let (comp2, sv2): (i64, i64) = conn
            .query_row(
                "SELECT completed, state_version FROM reading_ledger WHERE source_id = 0 AND chapter_url = 'Book1.cbz'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((comp2, sv2), (0, 2));

        // 3) 整部作品手动标已读也不伪造历史
        set_work_chapters_read(&conn, work_ids[1], true).unwrap();
        let hist_after_work = crate::db::personal_lists::list_unified_history(&conn, None, 20).unwrap();
        assert!(hist_after_work.items.is_empty());
    }

    #[test]
    fn random_pick_skips_read_and_cools_departed_work() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let (_, work_ids, chapter_ids) = seed_sample_library(&db);
        let mut conn = db.get_conn().unwrap();

        // Book4（index 3）已是已读，其余 3 本未读；在 All 筛选下连抽 10 次绝不抽到已读 Book4
        for _ in 0..10 {
            let pick = pick_random_chapter(
                &mut conn,
                &RandomPickRequest {
                    pool: RandomPoolKind::Filtered,
                    status: ReadStatusFilter::All,
                    exclude_work_id: Some(work_ids[0]),
                    exclude_chapter_id: Some(chapter_ids[0]),
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(!pick.is_read);
            assert_ne!(pick.work_id, work_ids[3]);
        }

        // 验证跳出的 exclude_work_id (work_ids[0]) 已被写入冷却池
        let cooled: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM random_cooldown WHERE work_id = ?1",
                [work_ids[0]],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cooled, 1);
    }

    #[test]
    fn unified_history_groups_by_work_and_expands_by_chapter() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/TestLib', 'TestLib', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA', 0, 'ArtistA', ?3, ?3)",
            params![new_sync_uid(), rid, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        let mut cids = Vec::new();
        for i in 1..=3i64 {
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_opened_at, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'zip', ?4, 20, 5, 0, ?5, ?6, ?6)",
                params![
                    new_sync_uid(),
                    wid,
                    format!("ArtistA/ep{i}.cbz"),
                    format!("ep{i}"),
                    now - (4 - i) * 1000,
                    now
                ],
            )
            .unwrap();
            cids.push(conn.last_insert_rowid());
        }

        // 默认按作品聚合：同一作者 3 篇只展示最新 1 篇（ep3），并附带 work_history_count = 3
        let by_work =
            crate::db::personal_lists::list_unified_history_grouped(&conn, None, 20, Some("work"))
                .unwrap();
        assert_eq!(by_work.items.len(), 1);
        assert_eq!(by_work.items[0].chapter.as_ref().map(|c| c.id), Some(cids[2]));
        assert_eq!(by_work.items[0].work_history_count, Some(3));

        // 切换按篇目展开：展示全部 3 篇，按时间倒序
        let by_chapter =
            crate::db::personal_lists::list_unified_history_grouped(&conn, None, 20, Some("chapter"))
                .unwrap();
        assert_eq!(by_chapter.items.len(), 3);
        assert_eq!(by_chapter.items[0].chapter.as_ref().map(|c| c.id), Some(cids[2]));
        assert_eq!(by_chapter.items[2].chapter.as_ref().map(|c| c.id), Some(cids[0]));

        // 按作品整组隐藏并撤销
        let (hidden, hidden_cids) =
            crate::db::personal_lists::hide_history_entries_extended(&mut conn, &[], &[wid], &[])
                .unwrap();
        assert_eq!(hidden, 3);
        assert_eq!(hidden_cids.len(), 3);
        let after_hide =
            crate::db::personal_lists::list_unified_history_grouped(&conn, None, 20, Some("work"))
                .unwrap();
        assert!(after_hide.items.is_empty());

        let restored =
            crate::db::personal_lists::unhide_history_entries(&mut conn, &hidden_cids, &[])
                .unwrap();
        assert_eq!(restored, 3);
        let after_undo =
            crate::db::personal_lists::list_unified_history_grouped(&conn, None, 20, Some("work"))
                .unwrap();
        assert_eq!(after_undo.items.len(), 1);
    }

    #[test]
    fn unified_history_respects_max_timestamp_tombstone_and_remote_ledger() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let (_, _, chapter_ids) = seed_sample_library(&db);
        let mut conn = db.get_conn().unwrap();

        let t_old = 1_700_000_000_000i64;
        let t_new = 1_700_000_900_000i64;
        // 模拟 PC 端早先打开过（last_opened_at 较旧），随后手机同步了更新的 last_read_at
        conn.execute(
            "UPDATE chapters SET last_opened_at = ?1, last_read_at = ?2, is_read = 1 WHERE id = ?3",
            params![t_old, t_new, chapter_ids[0]],
        )
        .unwrap();
        // 插入一条来自手机线上源（source_id != 0）的永久账本记录
        conn.execute(
            "INSERT INTO reading_ledger
                (record_key, work_key, source_id, manga_url, manga_title, chapter_url, chapter_name,
                 read_at, read_duration, has_read_activity, completed, state_version, state_actor, hidden, visibility_updated_at, updated_at)
             VALUES ('rk-online-1', 'wk-online-1', 12345, '/m/1', '线上漫画', '/c/1', '第 1 话',
                     ?1, 60000, 1, 1, 1, 'phone', 0, ?1, ?1)",
            [t_new + 1000],
        )
        .unwrap();

        let unified = crate::db::personal_lists::list_unified_history(&conn, None, 20).unwrap();
        assert_eq!(unified.items.len(), 2);
        // 线上较新记录排第一，本地章节用 MAX(last_opened_at, last_read_at) = t_new 排第二
        assert_eq!(unified.items[0].source_kind, "remote_ledger");
        assert_eq!(
            unified.items[1].chapter.as_ref().map(|c| c.id),
            Some(chapter_ids[0])
        );
        assert_eq!(unified.items[1].read_at, t_new);
        assert!(unified.overview.read_chapter_count >= 2);
        assert!(unified.overview.total_read_duration_ms >= 60_000);

        // 隐藏本地单条历史后立即从统一历史消失，且不影响已读概览计数
        crate::db::personal_lists::hide_history_entries(&mut conn, &[chapter_ids[0]], &[]).unwrap();
        let after_hide =
            crate::db::personal_lists::list_unified_history(&conn, None, 20).unwrap();
        assert_eq!(after_hide.items.len(), 1);
        assert_eq!(after_hide.items[0].source_kind, "remote_ledger");
        assert!(after_hide.overview.read_chapter_count >= 2);
    }

    #[test]
    fn list_works_matches_mihon_chapter_count_desc_tie_breaker_and_natural_order() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Test', 'Test', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();

        for (title, ch_count, date_added) in [
            ("Oouso", 2usize, now - 5000),
            ("Ouma Tokiichi", 2usize, now - 1000),
            ("123 Author", 2usize, now - 9000),
        ] {
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, date_added, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?3, ?4, ?4, ?5)",
                params![new_sync_uid(), rid, title, date_added, now],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            for i in 0..ch_count {
                conn.execute(
                    "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'zip', ?4, 20, 0, 0, ?5, ?5)",
                    params![
                        new_sync_uid(),
                        wid,
                        format!("{title}/ep{i}.cbz"),
                        format!("ep{i}"),
                        now
                    ],
                )
                .unwrap();
            }
        }

        // 剩余 + 篇数倒序：同篇数下按 Mihon 自然标题序反转（数字 -> 字母倒序，Ouma Tokiichi 必在 Oouso 之前）
        let desc = list_works(
            &conn,
            &WorksQuery {
                status: ReadStatusFilter::Remaining,
                sort: WorkSort::Chapters,
                sort_dir: Some(SortDirection::Desc),
                ..Default::default()
            },
        )
        .unwrap();
        let desc_titles: Vec<&str> = desc.items.iter().map(|w| w.display_title.as_str()).collect();
        assert_eq!(desc_titles, vec!["123 Author", "Ouma Tokiichi", "Oouso"]);

        // 篇数正序：同篇数下按 Mihon 自然标题序正排（字母先于数字：Oouso -> Ouma Tokiichi -> 123 Author）
        let asc = list_works(
            &conn,
            &WorksQuery {
                status: ReadStatusFilter::Remaining,
                sort: WorkSort::Chapters,
                sort_dir: Some(SortDirection::Asc),
                ..Default::default()
            },
        )
        .unwrap();
        let asc_titles: Vec<&str> = asc.items.iter().map(|w| w.display_title.as_str()).collect();
        assert_eq!(asc_titles, vec!["Oouso", "Ouma Tokiichi", "123 Author"]);

        // 导入日期倒序：按 date_added 排序，而非 updated_at
        let imported = list_works(
            &conn,
            &WorksQuery {
                sort: WorkSort::Updated,
                sort_dir: Some(SortDirection::Desc),
                ..Default::default()
            },
        )
        .unwrap();
        let imported_titles: Vec<&str> = imported
            .items
            .iter()
            .map(|w| w.display_title.as_str())
            .collect();
        assert_eq!(imported_titles, vec!["Ouma Tokiichi", "Oouso", "123 Author"]);
    }

    #[test]
    fn list_works_sorts_by_original_title_pinyin_and_excludes_empty_from_remaining() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Test', 'Test', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();

        // 故意给原名配上顺序相反的译名，验证排序使用 original_title 而非 translated_title，且中文按拼音排序
        for (orig, trans, ch_count) in [
            ("中篇集", Some("AAA 译名"), 2usize),
            ("阿猫集", Some("ZZZ 译名"), 2usize),
            ("白狐集", Some("MMM 译名"), 2usize),
            ("空作品", None, 0usize),
        ] {
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, translated_title, date_added, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?3, ?4, ?5, ?5, ?5)",
                params![new_sync_uid(), rid, orig, trans, now],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            for i in 0..ch_count {
                conn.execute(
                    "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'zip', ?4, 20, 0, 0, ?5, ?5)",
                    params![
                        new_sync_uid(),
                        wid,
                        format!("{orig}/ep{i}.cbz"),
                        format!("ep{i}"),
                        now
                    ],
                )
                .unwrap();
            }
        }

        // 0 篇空作品被排除，剩余与全部计数同源
        let all = list_works(&conn, &WorksQuery::default()).unwrap();
        assert_eq!(all.counts.all, 3);
        assert_eq!(all.counts.remaining, 3);

        let rem_desc = list_works(
            &conn,
            &WorksQuery {
                status: ReadStatusFilter::Remaining,
                sort: WorkSort::Chapters,
                sort_dir: Some(SortDirection::Desc),
                ..Default::default()
            },
        )
        .unwrap();
        let rem_origs: Vec<&str> = rem_desc
            .items
            .iter()
            .map(|w| w.original_title.as_str())
            .collect();
        // 篇数倒序下，同篇数按拼音反转：中(zhong) -> 白(bai) -> 阿(a)，且不含「空作品」
        assert_eq!(rem_origs, vec!["中篇集", "白狐集", "阿猫集"]);

        // 标题正序：按原名拼音正排，不受 translated_title 影响
        let title_asc = list_works(
            &conn,
            &WorksQuery {
                status: ReadStatusFilter::Remaining,
                sort: WorkSort::Title,
                sort_dir: Some(SortDirection::Asc),
                ..Default::default()
            },
        )
        .unwrap();
        let asc_origs: Vec<&str> = title_asc
            .items
            .iter()
            .map(|w| w.original_title.as_str())
            .collect();
        assert_eq!(asc_origs, vec!["阿猫集", "白狐集", "中篇集"]);
    }

    #[test]
    fn chapter_sort_display_reorder_and_batch_operations_work_end_to_end() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Test', 'Test', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();

        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, date_added, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistX', 0, 'ArtistX', ?3, ?3, ?3)",
            params![new_sync_uid(), rid, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        // 3 个篇目：原名序 A < B < C，但译名序 丙(C) < 乙(B) < 甲(A)（实际按拼音/unicode：乙/丙/甲，这里用清晰英文+数字验证），导入时间不同
        let mut cids = Vec::new();
        for (orig, trans, mtime) in [
            ("Orig_A", "Zeta 3", 300i64),
            ("Orig_B", "Alpha 1", 100i64),
            ("Orig_C", "Beta 2", 200i64),
        ] {
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, translated_title, page_count, read_page, is_read, file_mtime, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'zip', ?4, ?5, 24, 0, 0, ?6, ?7, ?7)",
                params![new_sync_uid(), wid, format!("ArtistX/{orig}.cbz"), orig, trans, mtime, now],
            )
            .unwrap();
            cids.push(conn.last_insert_rowid());
        }

        // 1) 默认 translated_only + alphabet asc -> Alpha 1, Beta 2, Zeta 3
        let chs = list_chapters_for_work(&conn, wid).unwrap();
        let titles: Vec<&str> = chs.iter().map(|c| c.display_title.as_str()).collect();
        assert_eq!(titles, vec!["Alpha 1", "Beta 2", "Zeta 3"]);

        // 2) 切换为 original_only -> 按原名排序 Orig_A, Orig_B, Orig_C
        patch_work(
            &conn,
            wid,
            &WorkPatchRequest {
                chapter_display_mode: Some("original_only".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        let chs_orig = list_chapters_for_work(&conn, wid).unwrap();
        let orig_titles: Vec<&str> = chs_orig.iter().map(|c| c.original_title.as_str()).collect();
        assert_eq!(orig_titles, vec!["Orig_A", "Orig_B", "Orig_C"]);

        // 3) 切换为 import_date desc -> mtime 300(A), 200(C), 100(B)
        patch_work(
            &conn,
            wid,
            &WorkPatchRequest {
                chapter_sort_mode: Some("import_date".to_string()),
                chapter_sort_dir: Some("desc".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        let chs_date = list_chapters_for_work(&conn, wid).unwrap();
        let date_ids: Vec<i64> = chs_date.iter().map(|c| c.id).collect();
        assert_eq!(date_ids, vec![cids[0], cids[2], cids[1]]);

        // 4) 手动拖拽排序 C -> A -> B
        let detail_custom = reorder_work_chapters(&mut conn, wid, &[cids[2], cids[0], cids[1]]).unwrap();
        assert_eq!(detail_custom.work.chapter_sort_mode, "custom");
        let custom_ids: Vec<i64> = detail_custom.chapters.iter().map(|c| c.id).collect();
        assert_eq!(custom_ids, vec![cids[2], cids[0], cids[1]]);
        assert_eq!(detail_custom.chapters[0].custom_order, 1);

        // 4b) 全局篇目标题显示模式：默认、混合态、全库切换、非法值拒绝
        let g_empty_check = get_global_chapter_display_mode(&conn).unwrap();
        assert_eq!(g_empty_check.default_mode, "translated_only");
        assert_eq!(g_empty_check.total_works, 1);
        assert_eq!(g_empty_check.original_only_works, 1);
        assert_eq!(g_empty_check.effective_mode, "original_only");

        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, chapter_display_mode, date_added, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistY', 0, 'ArtistY', 'translated_only', ?3, ?3, ?3)",
            params![new_sync_uid(), rid, now],
        )
        .unwrap();
        let g_mixed = get_global_chapter_display_mode(&conn).unwrap();
        assert_eq!(g_mixed.effective_mode, "mixed");
        assert_eq!(g_mixed.total_works, 2);
        assert_eq!(g_mixed.original_only_works, 1);

        let g_set = set_global_chapter_display_mode(&conn, "translated_and_original").unwrap();
        assert_eq!(g_set.default_mode, "translated_and_original");
        assert_eq!(g_set.effective_mode, "translated_and_original");
        assert_eq!(g_set.original_only_works, 0);
        assert_eq!(
            get_default_chapter_display_mode(&conn),
            "translated_and_original"
        );
        assert!(set_global_chapter_display_mode(&conn, "invalid_mode").is_err());

        // 5) 批量操作：批量将前两篇标为已读 + 好本子
        let r1 = batch_update_chapters(
            &mut conn,
            &BatchChaptersRequest {
                chapter_ids: vec![cids[0], cids[1]],
                action: "set_read_state".to_string(),
                is_read: Some(true),
                active: None,
                list_ids: vec![],
            },
        )
        .unwrap();
        assert_eq!(r1.affected, 2);
        let r2 = batch_update_chapters(
            &mut conn,
            &BatchChaptersRequest {
                chapter_ids: vec![cids[0], cids[2]],
                action: "set_good_doujin".to_string(),
                is_read: None,
                active: Some(true),
                list_ids: vec![],
            },
        )
        .unwrap();
        assert_eq!(r2.affected, 2);
        let after_batch = get_work_detail(&conn, wid).unwrap();
        assert_eq!(after_batch.work.read_chapter_count, 2);
        assert_eq!(after_batch.work.good_doujin_count, 2);

        // 6) 重置手动排序 -> 回到 alphabet asc
        let reset = reset_work_chapter_order(&mut conn, wid).unwrap();
        assert_eq!(reset.work.chapter_sort_mode, "alphabet");
        assert!(reset.chapters.iter().all(|c| c.custom_order == 0));
    }

    #[test]
    fn three_tier_folders_top_level_counts_search_fair_random_and_reorder() {
        let dir = tempdir().unwrap();
        let db = Database::open(&dir.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();
        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES (?1, 'R', 1, ?2, ?2)",
            params![dir.path().to_str().unwrap(), now],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();

        // 1 个作者下：1 个直属单篇 + 1 个含 10 话的子文件夹
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, artist, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF', 0, 'ArtistF', 'ArtistF', ?3, ?3)",
            params![new_sync_uid(), root_id, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        conn.execute(
            "INSERT INTO chapter_folders (sync_uid, work_id, rel_path, original_title, translated_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF/LongSeries', 'LongSeries', '超长连载中文名', ?3, ?3)",
            params![new_sync_uid(), wid, now],
        )
        .unwrap();
        let fid = conn.last_insert_rowid();

        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, folder_rel_path, source_type, original_title, page_count, read_page, is_read, file_mtime, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF/OneShot.cbz', NULL, 'zip', 'OneShot', 20, 0, 0, 200, ?3, ?3)",
            params![new_sync_uid(), wid, now],
        )
        .unwrap();
        let oneshot_id = conn.last_insert_rowid();

        let mut ep_ids = Vec::new();
        for idx in 1..=10 {
            let is_read = if idx == 1 { 1 } else { 0 };
            let read_page = if idx == 1 { 19 } else { 0 };
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, folder_rel_path, source_type, original_title, page_count, read_page, is_read, file_mtime, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'ArtistF/LongSeries', 'zip', ?4, 20, ?5, ?6, 100, ?7, ?7)",
                params![
                    new_sync_uid(),
                    wid,
                    format!("ArtistF/LongSeries/{idx:03}_Ep{idx}.cbz"),
                    format!("{idx:03}_Ep{idx}"),
                    read_page,
                    is_read,
                    now
                ],
            )
            .unwrap();
            ep_ids.push(conn.last_insert_rowid());
        }

        // 1) 按实际篇目汇总计数（与 Mihon Vienna 本地藏库一致）：直属 1 篇 + 子文件夹 10 话 = 11 篇，已读 1 篇
        let detail = get_work_detail(&conn, wid).unwrap();
        assert_eq!(detail.work.chapter_count, 11);
        assert_eq!(detail.work.read_chapter_count, 1);
        assert_eq!(detail.folders.len(), 1);
        assert_eq!(detail.folders[0].id, fid);
        assert_eq!(detail.folders[0].episode_count, 10);
        assert_eq!(detail.folders[0].read_episode_count, 1);
        assert_eq!(detail.folders[0].unread_episode_count, 9);
        assert_eq!(detail.folders[0].display_title, "超长连载中文名");

        // 2) list_works 筛选计数与详情严格同源，且按文件夹中文译名可命中搜索
        let listed = list_works(
            &conn,
            &WorksQuery {
                q: Some("超长连载".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(listed.items.len(), 1);
        assert_eq!(listed.items[0].chapter_count, 11);
        assert_eq!(listed.items[0].read_chapter_count, 1);
        assert_eq!(
            listed.items[0].matched_chapter_title.as_deref(),
            Some("超长连载中文名")
        );

        // 3) 整组标已读 -> 实际已读篇数升至 10；再标回未读恢复
        let after_read = batch_folder_action(
            &mut conn,
            fid,
            &BatchFolderRequest {
                action: "set_read_state".to_string(),
                is_read: Some(true),
                active: None,
                list_ids: vec![],
                note: None,
            },
        )
        .unwrap();
        assert_eq!(after_read.work.read_chapter_count, 10);
        assert_eq!(after_read.folders[0].read_episode_count, 10);

        // 重置为第 1 话已读、第 2~10 话未读
        batch_folder_action(
            &mut conn,
            fid,
            &BatchFolderRequest {
                action: "set_read_state".to_string(),
                is_read: Some(false),
                active: None,
                list_ids: vec![],
                note: None,
            },
        )
        .unwrap();
        conn.execute("UPDATE chapters SET is_read = 1, read_page = 19 WHERE id = ?1", [ep_ids[0]])
            .unwrap();

        // 4) 三段公平随机：抽中文件夹必须落到最早未读话（Ep2，而非随机落到 Ep7），且单篇不会因连载 10 话而被 1:10 边缘化
        let mut hit_oneshot = 0usize;
        let mut hit_ep2 = 0usize;
        let mut hit_other_ep = 0usize;
        for _ in 0..80 {
            let pick = pick_random_chapter(
                &mut conn,
                &RandomPickRequest::default(),
            )
            .unwrap();
            if pick.chapter_id == oneshot_id {
                hit_oneshot += 1;
            } else if pick.chapter_id == ep_ids[1] {
                hit_ep2 += 1;
            } else {
                hit_other_ep += 1;
            }
        }
        assert_eq!(hit_other_ep, 0, "抽中文件夹必须落到最早未读话 Ep2");
        assert!(hit_oneshot > 10 && hit_ep2 > 10, "单篇与多话文件夹应接近 1:1 公平概率，实际 oneshot={hit_oneshot}, ep2={hit_ep2}");

        // 5) 顶层混合排序：把文件夹排在单篇之前，阅读器连续队列应先出文件夹全部分话、再出单篇
        let reordered = reorder_work_top_entries(
            &mut conn,
            wid,
            &[
                ReorderWorkEntry {
                    kind: "folder".to_string(),
                    id: fid,
                },
                ReorderWorkEntry {
                    kind: "chapter".to_string(),
                    id: oneshot_id,
                },
            ],
        )
        .unwrap();
        assert_eq!(reordered.chapters.len(), 11);
        assert_eq!(reordered.chapters[0].id, ep_ids[0]);
        assert_eq!(reordered.chapters[10].id, oneshot_id);

        // 6) 文件夹内手动微调排序：把 Ep3 提前到 Ep1 前面
        let mut custom_ep_order = ep_ids.clone();
        custom_ep_order.swap(0, 2);
        let after_folder_reorder = reorder_folder_chapters(&mut conn, fid, &custom_ep_order).unwrap();
        assert_eq!(after_folder_reorder.chapters[0].id, ep_ids[2]);
        assert_eq!(after_folder_reorder.chapters[10].id, oneshot_id);
    }

    #[test]
    fn duration_only_update_preserves_page_and_timestamps() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("mienna.db")).unwrap();
        let conn = db.get_conn().unwrap();
        let t0 = 1_760_000_000_000_i64;

        conn.execute(
            "INSERT INTO library_roots (path, name, created_at, updated_at) VALUES ('/lib', 'lib', ?1, ?1)",
            [t0],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistG', 'ArtistG', ?3, ?3)",
            params![new_sync_uid(), root_id, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistG/Book.cbz', 'zip', 'Book', 244, 118, 0, ?3, ?3, ?3, ?3)",
            params![new_sync_uid(), wid, t0],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        let res = update_chapter_progress_with_guard(
            &conn,
            cid,
            58,
            None,
            None,
            Some(12_000),
            ProgressWriteGuard {
                duration_only: true,
                expected_read_page: None,
                expected_is_read: None,
            },
        )
        .unwrap();

        assert!(!res.stale_rejected);
        assert_eq!(res.chapter.read_page, 118, "duration_only 绝不能改写 read_page");
        assert!(!res.chapter.is_read);
        assert_eq!(res.chapter.last_read_at, Some(t0));
        assert_eq!(res.chapter.last_opened_at, Some(t0));
        assert_eq!(res.chapter.updated_at, t0);

        let total_dur: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(duration_ms), 0) FROM reading_duration_buckets WHERE chapter_id = ?1",
                [cid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(total_dur, 12_000, "duration_only 仍应正常累加阅读时长");
    }

    #[test]
    fn stale_progress_write_rejected_when_db_advanced_externally() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("mienna.db")).unwrap();
        let conn = db.get_conn().unwrap();
        let t0 = 1_760_000_000_000_i64;

        conn.execute(
            "INSERT INTO library_roots (path, name, created_at, updated_at) VALUES ('/lib', 'lib', ?1, ?1)",
            [t0],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistH', 'ArtistH', ?3, ?3)",
            params![new_sync_uid(), root_id, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        // 模拟后台同步已将数据库推进到第 119 页 (read_page = 118)
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistH/Book.cbz', 'zip', 'Book', 244, 118, 0, ?3, ?3, ?3, ?3)",
            params![new_sync_uid(), wid, t0],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        // 旧阅读器窗口停留在旧基线 read_page=58，翻了一页到 59 或退出时尝试回写
        let rejected = update_chapter_progress_with_guard(
            &conn,
            cid,
            59,
            None,
            Some(false),
            Some(8_000),
            ProgressWriteGuard {
                duration_only: false,
                expected_read_page: Some(58),
                expected_is_read: Some(false),
            },
        )
        .unwrap();

        assert!(rejected.stale_rejected, "基线与数据库不一致时必须拒绝陈旧覆写");
        assert_eq!(rejected.chapter.read_page, 118, "数据库新进度必须原封不动");
        assert_eq!(rejected.chapter.updated_at, t0);

        let total_dur: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(duration_ms), 0) FROM reading_duration_buckets WHERE chapter_id = ?1",
                [cid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(total_dur, 8_000, "拒绝页码覆写的同时不应丢弃真实阅读时长");

        // 一旦前端同步更新基线为 118（用户点击“留在当前页”或“跳转”后），后续正常翻页放行
        let accepted = update_chapter_progress_with_guard(
            &conn,
            cid,
            125,
            None,
            Some(false),
            None,
            ProgressWriteGuard {
                duration_only: false,
                expected_read_page: Some(118),
                expected_is_read: Some(false),
            },
        )
        .unwrap();
        assert!(!accepted.stale_rejected);
        assert_eq!(accepted.chapter.read_page, 125);
    }
}
