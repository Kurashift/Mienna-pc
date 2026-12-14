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
const RANDOM_COOLDOWN_MAX_ENTRIES: i64 = 10;

#[derive(Debug, Clone, Serialize)]
pub struct LibraryRootItem {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub watch_enabled: bool,
    pub last_scan_at: Option<i64>,
    pub work_count: i64,
    pub chapter_count: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReadStatusFilter {
    #[default]
    All,
    Unread,
    Reading,
    Read,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkSort {
    #[default]
    UpdatedDesc,
    RecentReadDesc,
    TitleAsc,
    ChaptersDesc,
    RatingDesc,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct WorksQuery {
    pub q: Option<String>,
    #[serde(default)]
    pub status: ReadStatusFilter,
    #[serde(default)]
    pub favorite_only: bool,
    pub root_id: Option<i64>,
    pub artist: Option<String>,
    pub tag_id: Option<i64>,
    pub collection_id: Option<i64>,
    pub min_rating: Option<f64>,
    #[serde(default)]
    pub sort: WorkSort,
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
    pub unread: i64,
    pub reading: i64,
    pub read: i64,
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
    pub chapter_count: i64,
    pub read_chapter_count: i64,
    pub unread_count: i64,
    pub read_status: String,
    pub last_read_at: Option<i64>,
    pub first_chapter_id: i64,
    pub resume_chapter_id: i64,
    pub cover_version: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorksListResponse {
    pub items: Vec<WorkSummary>,
    pub total: i64,
    pub counts: FilterCounts,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChapterItem {
    pub id: i64,
    pub sync_uid: String,
    pub work_id: i64,
    pub root_id: i64,
    pub work_title: String,
    pub rel_path: String,
    pub source_type: String,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub display_title: String,
    pub page_count: i64,
    pub read_page: i64,
    pub is_read: bool,
    pub last_read_at: Option<i64>,
    pub file_size: i64,
    pub file_mtime: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkDetailResponse {
    pub work: WorkSummary,
    pub root_path: String,
    pub chapters: Vec<ChapterItem>,
    pub tags: Vec<TagItem>,
    pub collection_ids: Vec<i64>,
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
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ChapterPatchRequest {
    pub translated_title: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RandomPickRequest {
    pub q: Option<String>,
    #[serde(default)]
    pub status: ReadStatusFilter,
    #[serde(default)]
    pub favorite_only: bool,
    pub root_id: Option<i64>,
    pub artist: Option<String>,
    pub tag_id: Option<i64>,
    pub collection_id: Option<i64>,
    pub min_rating: Option<f64>,
    pub work_id: Option<i64>,
    pub exclude_work_id: Option<i64>,
    pub exclude_chapter_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RandomPickResponse {
    pub work_id: i64,
    pub chapter_id: i64,
    pub work_title: String,
    pub chapter_title: String,
    pub read_page: i64,
    pub page_count: i64,
    pub cooldown_reset: bool,
    pub candidate_works: usize,
}

// ============================================================
// Library Roots
// ============================================================

pub fn list_roots(conn: &Connection) -> CoreResult<Vec<LibraryRootItem>> {
    let mut stmt = conn.prepare(
        "SELECT r.id, r.path, r.name, r.watch_enabled, r.last_scan_at,
                (SELECT COUNT(1) FROM works w WHERE w.root_id = r.id AND w.deleted_at IS NULL) AS work_count,
                (SELECT COUNT(1) FROM chapters c JOIN works w ON w.id = c.work_id
                 WHERE w.root_id = r.id AND w.deleted_at IS NULL AND c.deleted_at IS NULL) AS chapter_count
         FROM library_roots r
         ORDER BY r.id ASC",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok(LibraryRootItem {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                watch_enabled: row.get::<_, i64>(3)? != 0,
                last_scan_at: row.get(4)?,
                work_count: row.get(5)?,
                chapter_count: row.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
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

    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM library_roots WHERE path = ?1",
            [&clean_path],
            |row| row.get(0),
        )
        .optional()?;
    if existing.is_some() {
        return Err(CoreError::Conflict("该书库根目录已存在".to_string()));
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
    include_favorite_filter: bool,
) -> (String, Vec<Value>) {
    let mut clauses = vec!["w.deleted_at IS NULL".to_string()];
    let mut bind_values: Vec<Value> = Vec::new();

    if let Some(root_id) = query.root_id {
        clauses.push("w.root_id = ?".to_string());
        bind_values.push(Value::Integer(root_id));
    }
    if include_favorite_filter && query.favorite_only {
        clauses.push("w.favorite = 1".to_string());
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
            "EXISTS (SELECT 1 FROM collection_items ci JOIN collections col ON col.id = ci.collection_id WHERE ci.work_id = w.id AND ci.collection_id = ? AND col.deleted_at IS NULL)"
                .to_string(),
        );
        bind_values.push(Value::Integer(collection_id));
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
             OR EXISTS (SELECT 1 FROM work_tags wt JOIN tags t ON t.id = wt.tag_id WHERE wt.work_id = w.id AND LOWER(t.name) LIKE ?))"
                .to_string(),
        );
        for _ in 0..6 {
            bind_values.push(Value::Text(pattern.clone()));
        }
    }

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
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS display_title,
                w.artist,
                w.circle,
                w.rating,
                w.favorite,
                w.reading_mode,
                w.spread_offset,
                w.updated_at,
                COUNT(c.id) AS chapter_count,
                SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) AS read_chapter_count,
                SUM(CASE WHEN c.is_read = 1 OR c.read_page > 0 THEN 1 ELSE 0 END) AS started_chapter_count,
                MAX(c.last_read_at) AS last_read_at,
                (SELECT c1.id FROM chapters c1
                 WHERE c1.work_id = w.id AND c1.deleted_at IS NULL
                 ORDER BY c1.rel_path ASC LIMIT 1) AS first_chapter_id,
                COALESCE(
                    (SELECT c2.id FROM chapters c2
                     WHERE c2.work_id = w.id AND c2.deleted_at IS NULL AND c2.last_read_at IS NOT NULL
                     ORDER BY c2.last_read_at DESC LIMIT 1),
                    (SELECT c3.id FROM chapters c3
                     WHERE c3.work_id = w.id AND c3.deleted_at IS NULL
                     ORDER BY c3.rel_path ASC LIMIT 1)
                ) AS resume_chapter_id
            FROM works w
            JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
            WHERE {where_sql}
            GROUP BY w.id
        ),
        classified AS (
            SELECT
                sw.*,
                (sw.chapter_count - sw.read_chapter_count) AS unread_count,
                CASE
                    WHEN sw.read_chapter_count = sw.chapter_count THEN 'read'
                    WHEN sw.started_chapter_count = 0 THEN 'unread'
                    ELSE 'reading'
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
        chapter_count: row.get("chapter_count")?,
        read_chapter_count: row.get("read_chapter_count")?,
        unread_count: row.get("unread_count")?,
        read_status: row.get("read_status")?,
        last_read_at: row.get("last_read_at")?,
        first_chapter_id: row.get("first_chapter_id")?,
        resume_chapter_id: row.get("resume_chapter_id")?,
        cover_version: updated_at,
        updated_at,
    })
}

pub fn list_works(conn: &Connection, query: &WorksQuery) -> CoreResult<WorksListResponse> {
    // 1) 计数严格与当前范围同源
    let (cte_counts, params_counts) = work_scope_cte_and_params(query, true);
    let counts_sql = format!(
        "{cte_counts}
         SELECT
            COUNT(1) AS all_cnt,
            COALESCE(SUM(CASE WHEN read_status = 'unread' THEN 1 ELSE 0 END), 0) AS unread_cnt,
            COALESCE(SUM(CASE WHEN read_status = 'reading' THEN 1 ELSE 0 END), 0) AS reading_cnt,
            COALESCE(SUM(CASE WHEN read_status = 'read' THEN 1 ELSE 0 END), 0) AS read_cnt
         FROM classified"
    );
    let (all_cnt, unread_cnt, reading_cnt, read_cnt): (i64, i64, i64, i64) = conn.query_row(
        &counts_sql,
        params_from_iter(params_counts.iter()),
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;

    // 收藏计数在非 favorite_only 限定下的同源范围统计，便于展示收藏角标
    let (cte_fav, params_fav) = work_scope_cte_and_params(query, false);
    let fav_sql = format!(
        "{cte_fav}
         SELECT COALESCE(SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END), 0)
         FROM classified"
    );
    let fav_cnt: i64 =
        conn.query_row(&fav_sql, params_from_iter(params_fav.iter()), |row| row.get(0))?;

    let counts = FilterCounts {
        all: all_cnt,
        unread: unread_cnt,
        reading: reading_cnt,
        read: read_cnt,
        favorite: fav_cnt,
    };

    let status_clause = match query.status {
        ReadStatusFilter::All => "",
        ReadStatusFilter::Unread => "WHERE read_status = 'unread'",
        ReadStatusFilter::Reading => "WHERE read_status = 'reading'",
        ReadStatusFilter::Read => "WHERE read_status = 'read'",
    };

    let total = match query.status {
        ReadStatusFilter::All => counts.all,
        ReadStatusFilter::Unread => counts.unread,
        ReadStatusFilter::Reading => counts.reading,
        ReadStatusFilter::Read => counts.read,
    };

    let order_clause = match query.sort {
        WorkSort::UpdatedDesc => "ORDER BY updated_at DESC, id DESC",
        WorkSort::RecentReadDesc => {
            "ORDER BY CASE WHEN last_read_at IS NULL THEN 1 ELSE 0 END, last_read_at DESC, updated_at DESC"
        }
        WorkSort::TitleAsc => "ORDER BY LOWER(display_title) ASC, id ASC",
        WorkSort::ChaptersDesc => "ORDER BY chapter_count DESC, updated_at DESC",
        WorkSort::RatingDesc => {
            "ORDER BY CASE WHEN rating IS NULL THEN 1 ELSE 0 END, rating DESC, updated_at DESC"
        }
    };

    let limit = query.limit.unwrap_or(500).min(2000) as i64;
    let offset = query.offset.unwrap_or(0) as i64;

    let mut list_params = params_counts;
    list_params.push(Value::Integer(limit));
    list_params.push(Value::Integer(offset));

    let list_sql = format!(
        "{cte_counts}
         SELECT * FROM classified
         {status_clause}
         {order_clause}
         LIMIT ? OFFSET ?"
    );

    let mut stmt = conn.prepare(&list_sql)?;
    let items = stmt
        .query_map(params_from_iter(list_params.iter()), map_work_row)?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(WorksListResponse {
        items,
        total,
        counts,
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
            COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS display_title,
            w.artist,
            w.circle,
            w.rating,
            w.favorite,
            w.reading_mode,
            w.spread_offset,
            w.updated_at,
            COUNT(c.id) AS chapter_count,
            SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) AS read_chapter_count,
            SUM(CASE WHEN c.is_read = 1 OR c.read_page > 0 THEN 1 ELSE 0 END) AS started_chapter_count,
            MAX(c.last_read_at) AS last_read_at,
            (SELECT c1.id FROM chapters c1
             WHERE c1.work_id = w.id AND c1.deleted_at IS NULL
             ORDER BY c1.rel_path ASC LIMIT 1) AS first_chapter_id,
            COALESCE(
                (SELECT c2.id FROM chapters c2
                 WHERE c2.work_id = w.id AND c2.deleted_at IS NULL AND c2.last_read_at IS NOT NULL
                 ORDER BY c2.last_read_at DESC LIMIT 1),
                (SELECT c3.id FROM chapters c3
                 WHERE c3.work_id = w.id AND c3.deleted_at IS NULL
                 ORDER BY c3.rel_path ASC LIMIT 1)
            ) AS resume_chapter_id
        FROM works w
        JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
        WHERE w.id = ?1 AND w.deleted_at IS NULL
        GROUP BY w.id
    )
    SELECT
        sw.*,
        (sw.chapter_count - sw.read_chapter_count) AS unread_count,
        CASE
            WHEN sw.read_chapter_count = sw.chapter_count THEN 'read'
            WHEN sw.started_chapter_count = 0 THEN 'unread'
            ELSE 'reading'
        END AS read_status
    FROM scoped_works sw";

    let work = conn
        .query_row(sql, [work_id], map_work_row)
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到作品 id={work_id}")))?;

    let root_path: String = conn.query_row(
        "SELECT path FROM library_roots WHERE id = ?1",
        [work.root_id],
        |row| row.get(0),
    )?;

    let chapters = list_chapters_for_work(conn, work_id)?;
    let tags = list_tags_for_work(conn, work_id)?;
    let collection_ids = list_collection_ids_for_work(conn, work_id)?;
    Ok(WorkDetailResponse {
        work,
        root_path,
        chapters,
        tags,
        collection_ids,
    })
}

pub fn list_chapters_for_work(conn: &Connection, work_id: i64) -> CoreResult<Vec<ChapterItem>> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                c.rel_path, c.source_type, c.original_title, c.translated_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                c.page_count, c.read_page, c.is_read, c.last_read_at,
                c.file_size, c.file_mtime, c.updated_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.work_id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL",
    )?;
    let mut chapters = stmt
        .query_map([work_id], map_chapter_row)?
        .collect::<Result<Vec<_>, _>>()?;
    chapters.sort_by(|a, b| natural_cmp(&a.rel_path, &b.rel_path));
    Ok(chapters)
}

fn map_chapter_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChapterItem> {
    Ok(ChapterItem {
        id: row.get("id")?,
        sync_uid: row.get("sync_uid")?,
        work_id: row.get("work_id")?,
        root_id: row.get("root_id")?,
        work_title: row.get("work_title")?,
        rel_path: row.get("rel_path")?,
        source_type: row.get("source_type")?,
        original_title: row.get("original_title")?,
        translated_title: row.get("translated_title")?,
        display_title: row.get("display_title")?,
        page_count: row.get("page_count")?,
        read_page: row.get("read_page")?,
        is_read: row.get::<_, i64>("is_read")? != 0,
        last_read_at: row.get("last_read_at")?,
        file_size: row.get("file_size")?,
        file_mtime: row.get("file_mtime")?,
        updated_at: row.get("updated_at")?,
    })
}

pub fn list_chapters_flat(conn: &Connection, query: &WorksQuery) -> CoreResult<ChaptersListResponse> {
    let mut clauses = vec![
        "c.deleted_at IS NULL".to_string(),
        "w.deleted_at IS NULL".to_string(),
    ];
    let mut params_vec: Vec<Value> = Vec::new();

    if let Some(root_id) = query.root_id {
        clauses.push("w.root_id = ?".to_string());
        params_vec.push(Value::Integer(root_id));
    }
    if query.favorite_only {
        clauses.push("w.favorite = 1".to_string());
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
            "EXISTS (SELECT 1 FROM collection_items ci JOIN collections col ON col.id = ci.collection_id WHERE ci.work_id = w.id AND ci.collection_id = ? AND col.deleted_at IS NULL)"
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
             OR LOWER(w.original_title) LIKE ? \
             OR LOWER(COALESCE(w.translated_title, '')) LIKE ? \
             OR LOWER(c.rel_path) LIKE ?)"
                .to_string(),
        );
        for _ in 0..5 {
            params_vec.push(Value::Text(pattern.clone()));
        }
    }

    let where_sql = clauses.join(" AND ");
    let base_cte = format!(
        "WITH scoped_chapters AS (
            SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                   COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                   c.rel_path, c.source_type, c.original_title, c.translated_title,
                   COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                   c.page_count, c.read_page, c.is_read, c.last_read_at,
                   c.file_size, c.file_mtime, c.updated_at, w.favorite,
                   CASE
                       WHEN c.is_read = 1 THEN 'read'
                       WHEN c.read_page > 0 THEN 'reading'
                       ELSE 'unread'
                   END AS read_status
            FROM chapters c
            JOIN works w ON w.id = c.work_id
            WHERE {where_sql}
        )"
    );

    let counts_sql = format!(
        "{base_cte}
         SELECT
            COUNT(1),
            COALESCE(SUM(CASE WHEN read_status = 'unread' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN read_status = 'reading' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN read_status = 'read' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN favorite = 1 THEN 1 ELSE 0 END), 0)
         FROM scoped_chapters"
    );
    let (all_c, unread_c, reading_c, read_c, fav_c): (i64, i64, i64, i64, i64) = conn.query_row(
        &counts_sql,
        params_from_iter(params_vec.iter()),
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )?;

    let counts = FilterCounts {
        all: all_c,
        unread: unread_c,
        reading: reading_c,
        read: read_c,
        favorite: fav_c,
    };

    let status_clause = match query.status {
        ReadStatusFilter::All => "",
        ReadStatusFilter::Unread => "WHERE read_status = 'unread'",
        ReadStatusFilter::Reading => "WHERE read_status = 'reading'",
        ReadStatusFilter::Read => "WHERE read_status = 'read'",
    };
    let total = match query.status {
        ReadStatusFilter::All => counts.all,
        ReadStatusFilter::Unread => counts.unread,
        ReadStatusFilter::Reading => counts.reading,
        ReadStatusFilter::Read => counts.read,
    };

    let order_clause = match query.sort {
        WorkSort::UpdatedDesc => "ORDER BY updated_at DESC, id DESC",
        WorkSort::RecentReadDesc => {
            "ORDER BY CASE WHEN last_read_at IS NULL THEN 1 ELSE 0 END, last_read_at DESC, updated_at DESC"
        }
        WorkSort::TitleAsc => "ORDER BY LOWER(display_title) ASC, id ASC",
        WorkSort::ChaptersDesc => "ORDER BY page_count DESC, updated_at DESC",
        WorkSort::RatingDesc => "ORDER BY updated_at DESC, id DESC",
    };

    let limit = query.limit.unwrap_or(500).min(2000) as i64;
    let offset = query.offset.unwrap_or(0) as i64;
    params_vec.push(Value::Integer(limit));
    params_vec.push(Value::Integer(offset));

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
            MAX(w.updated_at) AS cover_version
         FROM works w
         JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
         WHERE w.deleted_at IS NULL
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
    let mut stmt = conn.prepare(
        "SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                c.rel_path, c.source_type, c.original_title, c.translated_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                c.page_count, c.read_page, c.is_read, c.last_read_at,
                c.file_size, c.file_mtime, c.updated_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL AND c.last_read_at IS NOT NULL
         ORDER BY c.last_read_at DESC
         LIMIT ?1",
    )?;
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

    let mut stmt = conn.prepare(
        "SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                c.rel_path, c.source_type, c.original_title, c.translated_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                c.page_count, c.read_page, c.is_read, c.last_read_at,
                c.file_size, c.file_mtime, c.updated_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE w.root_id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL",
    )?;
    let all_chapters = stmt
        .query_map([root_id], map_chapter_row)?
        .collect::<Result<Vec<_>, _>>()?;

    let mut work_path_to_id: HashMap<String, i64> = HashMap::new();
    {
        let mut wstmt = conn.prepare(
            "SELECT rel_path, id FROM works WHERE root_id = ?1 AND deleted_at IS NULL",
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
            "UPDATE works SET favorite = ?1, updated_at = ?2 WHERE id = ?3",
            params![i64::from(fav), now, work_id],
        )?;
    }
    if let Some(mode) = patch.reading_mode.as_deref() {
        if !matches!(mode, "smart_spread" | "single" | "webtoon") {
            return Err(CoreError::InvalidInput(format!("不支持的阅读模式: {mode}")));
        }
        conn.execute(
            "UPDATE works SET reading_mode = ?1, updated_at = ?2 WHERE id = ?3",
            params![mode, now, work_id],
        )?;
    }
    if let Some(offset) = patch.spread_offset {
        let clamped = if offset <= 0 { 0 } else { 1 };
        conn.execute(
            "UPDATE works SET spread_offset = ?1, updated_at = ?2 WHERE id = ?3",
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
            "UPDATE works SET translated_title = ?1, updated_at = ?2 WHERE id = ?3",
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

    Ok(())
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

    let item = conn.query_row(
        "SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                c.rel_path, c.source_type, c.original_title, c.translated_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                c.page_count, c.read_page, c.is_read, c.last_read_at,
                c.file_size, c.file_mtime, c.updated_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.id = ?1",
        [chapter_id],
        map_chapter_row,
    )?;
    Ok(item)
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
         LEFT JOIN works w ON w.id = wt.work_id AND w.deleted_at IS NULL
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
         LEFT JOIN collection_items ci ON ci.collection_id = c.id
         LEFT JOIN works w ON w.id = ci.work_id AND w.deleted_at IS NULL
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
         WHERE ci.work_id = ?1 AND c.deleted_at IS NULL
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
        "INSERT OR IGNORE INTO collection_items (collection_id, work_id, sort_order, added_at)
         VALUES (?1, ?2, 0, ?3)",
        params![collection_id, work_id, now],
    )?;
    Ok(())
}

pub fn remove_work_from_collection(
    conn: &Connection,
    collection_id: i64,
    work_id: i64,
) -> CoreResult<()> {
    conn.execute(
        "DELETE FROM collection_items WHERE collection_id = ?1 AND work_id = ?2",
        params![collection_id, work_id],
    )?;
    Ok(())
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

pub fn update_chapter_progress(
    conn: &Connection,
    chapter_id: i64,
    read_page: i64,
    is_read: Option<bool>,
) -> CoreResult<ChapterItem> {
    let page_count: i64 = conn
        .query_row(
            "SELECT page_count FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

    let clamped_page = read_page.max(0);
    let computed_is_read = is_read.unwrap_or_else(|| page_count > 0 && clamped_page + 1 >= page_count);
    let now = now_unix_ms();

    conn.execute(
        "UPDATE chapters
         SET read_page = ?1,
             is_read = CASE WHEN ?2 = 1 THEN 1 ELSE is_read END,
             last_read_at = ?3,
             updated_at = ?3
         WHERE id = ?4",
        params![clamped_page, i64::from(computed_is_read), now, chapter_id],
    )?;
    // 若显式传入 is_read = Some(false)，允许用户重置未读状态
    if is_read == Some(false) {
        conn.execute(
            "UPDATE chapters SET is_read = 0, updated_at = ?1 WHERE id = ?2",
            params![now, chapter_id],
        )?;
    }

    let item = conn.query_row(
        "SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                c.rel_path, c.source_type, c.original_title, c.translated_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                c.page_count, c.read_page, c.is_read, c.last_read_at,
                c.file_size, c.file_mtime, c.updated_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.id = ?1",
        [chapter_id],
        map_chapter_row,
    )?;

    Ok(item)
}

pub fn get_work_cover_target(
    conn: &Connection,
    work_id: i64,
) -> CoreResult<(Option<String>, Option<i64>)> {
    let custom: Option<Option<String>> = conn
        .query_row(
            "SELECT custom_cover_path FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(custom_cover) = custom else {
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

    Ok((custom_cover, first_chapter_id))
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
// 随机「看缘分」（1 小时持久化冷却池 + 两级等概率抽取）
// ============================================================

#[derive(Debug, Clone)]
struct RandomCandidate {
    work_id: i64,
    chapter_id: i64,
    work_title: String,
    chapter_title: String,
    read_page: i64,
    page_count: i64,
}

fn query_random_candidates(
    conn: &Connection,
    req: &RandomPickRequest,
    restrict_to_work: Option<i64>,
) -> CoreResult<Vec<RandomCandidate>> {
    if let Some(work_id) = restrict_to_work {
        let mut stmt = conn.prepare(
            "SELECT w.id, c.id,
                    COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title),
                    COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title),
                    c.read_page, c.page_count
             FROM chapters c
             JOIN works w ON w.id = c.work_id
             WHERE w.id = ?1 AND w.deleted_at IS NULL AND c.deleted_at IS NULL",
        )?;
        let rows = stmt
            .query_map([work_id], |row| {
                Ok(RandomCandidate {
                    work_id: row.get(0)?,
                    chapter_id: row.get(1)?,
                    work_title: row.get(2)?,
                    chapter_title: row.get(3)?,
                    read_page: row.get(4)?,
                    page_count: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        return Ok(rows);
    }

    let works_query = WorksQuery {
        q: req.q.clone(),
        status: req.status,
        favorite_only: req.favorite_only,
        root_id: req.root_id,
        artist: req.artist.clone(),
        tag_id: req.tag_id,
        collection_id: req.collection_id,
        min_rating: req.min_rating,
        sort: WorkSort::UpdatedDesc,
        limit: Some(5000),
        offset: Some(0),
    };
    let (cte, bind_values) = work_scope_cte_and_params(&works_query, true);
    let status_clause = match req.status {
        ReadStatusFilter::All => "",
        ReadStatusFilter::Unread => "AND cl.read_status = 'unread'",
        ReadStatusFilter::Reading => "AND cl.read_status = 'reading'",
        ReadStatusFilter::Read => "AND cl.read_status = 'read'",
    };

    let sql = format!(
        "{cte}
         SELECT cl.id, c.id, cl.display_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title),
                c.read_page, c.page_count
         FROM classified cl
         JOIN chapters c ON c.work_id = cl.id AND c.deleted_at IS NULL
         WHERE 1 = 1 {status_clause}"
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params_from_iter(bind_values.iter()), |row| {
            Ok(RandomCandidate {
                work_id: row.get(0)?,
                chapter_id: row.get(1)?,
                work_title: row.get(2)?,
                chapter_title: row.get(3)?,
                read_page: row.get(4)?,
                page_count: row.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn pick_random_chapter(
    conn: &mut Connection,
    req: &RandomPickRequest,
) -> CoreResult<RandomPickResponse> {
    let now = now_unix_ms();
    let cutoff = now - RANDOM_COOLDOWN_WINDOW_MS;

    // 清理过期冷却记录
    conn.execute("DELETE FROM random_cooldown WHERE picked_at < ?1", [cutoff])?;

    // 1) 构造候选池（详情页优先当前 work_id，若排除当前本后为空则自动回退全库）
    let mut candidates = if let Some(target_work_id) = req.work_id {
        let in_work: Vec<RandomCandidate> = query_random_candidates(conn, req, Some(target_work_id))?
            .into_iter()
            .filter(|c| Some(c.chapter_id) != req.exclude_chapter_id)
            .collect();
        if in_work.is_empty() {
            query_random_candidates(conn, req, None)?
        } else {
            in_work
        }
    } else {
        query_random_candidates(conn, req, None)?
    };

    // 永不抽到当前正在看的篇目
    candidates.retain(|c| Some(c.chapter_id) != req.exclude_chapter_id);

    // 若有多部作品可选，优先排除当前作品以提升换本体验
    if req.work_id.is_none() {
        if let Some(ex_w) = req.exclude_work_id {
            if candidates.iter().any(|c| c.work_id != ex_w) {
                candidates.retain(|c| c.work_id != ex_w);
            }
        }
    }

    if candidates.is_empty() {
        return Err(CoreError::NotFound(
            "当前筛选池内没有可随机抽取的其他作品或篇目".to_string(),
        ));
    }

    // 2) 读取持久化冷却池（最近 1 小时且最多最新 10 条）
    let mut cooled_chapters: HashSet<i64> = HashSet::new();
    let mut cooled_works: HashSet<i64> = HashSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT work_id, chapter_id FROM random_cooldown
             WHERE picked_at >= ?1
             ORDER BY picked_at DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![cutoff, RANDOM_COOLDOWN_MAX_ENTRIES], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?))
        })?;
        for pair in rows.flatten() {
            cooled_works.insert(pair.0);
            if let Some(cid) = pair.1 {
                cooled_chapters.insert(cid);
            }
        }
    }

    // 3) 应用冷却池过滤；若候选耗尽则释放整池重投
    let mut cooldown_reset = false;
    let filtered: Vec<RandomCandidate> = if req.work_id.is_some() {
        candidates
            .iter()
            .filter(|c| !cooled_chapters.contains(&c.chapter_id))
            .cloned()
            .collect()
    } else {
        candidates
            .iter()
            .filter(|c| !cooled_chapters.contains(&c.chapter_id) && !cooled_works.contains(&c.work_id))
            .cloned()
            .collect()
    };

    let active_pool = if filtered.is_empty() {
        conn.execute("DELETE FROM random_cooldown", [])?;
        cooldown_reset = true;
        candidates
    } else {
        filtered
    };

    // 4) 两级等概率抽取：先对候选 Work 等概率抽取，再在 Work 内对候选 Chapter 等概率抽取
    let mut by_work: HashMap<i64, Vec<RandomCandidate>> = HashMap::new();
    for item in active_pool {
        by_work.entry(item.work_id).or_default().push(item);
    }

    let work_ids: Vec<i64> = by_work.keys().copied().collect();
    let candidate_works = work_ids.len();

    let mut rng = rand::rng();
    let picked_work_id = *work_ids
        .choose(&mut rng)
        .ok_or_else(|| CoreError::NotFound("没有可抽取的候选作品".to_string()))?;
    let picked = by_work
        .get(&picked_work_id)
        .and_then(|chs| chs.choose(&mut rng))
        .cloned()
        .ok_or_else(|| CoreError::NotFound("没有可抽取的候选篇目".to_string()))?;

    // 5) 记录进冷却池并限制保留最新 10 条
    conn.execute(
        "INSERT INTO random_cooldown (work_id, chapter_id, picked_at) VALUES (?1, ?2, ?3)",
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
        work_id: picked.work_id,
        chapter_id: picked.chapter_id,
        work_title: picked.work_title,
        chapter_title: picked.chapter_title,
        read_page: picked.read_page,
        page_count: picked.page_count,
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

        for idx in 1..=3 {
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
                1 => (0, 0),  // unread
                2 => (3, 0),  // reading
                _ => (10, 1), // read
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
    fn filter_counts_match_visible_list_strictly() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        seed_sample_library(&db);

        let conn = db.get_conn().unwrap();
        let all = list_works(&conn, &WorksQuery::default()).unwrap();
        assert_eq!(all.counts.all, 3);
        assert_eq!(all.counts.unread, 1);
        assert_eq!(all.counts.reading, 1);
        assert_eq!(all.counts.read, 1);
        assert_eq!(all.counts.favorite, 1);
        assert_eq!(all.items.len(), 3);

        let reading = list_works(
            &conn,
            &WorksQuery {
                status: ReadStatusFilter::Reading,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(reading.total, reading.counts.reading);
        assert_eq!(reading.items.len(), 1);
        assert_eq!(reading.items[0].original_title, "Book 2");
    }

    #[test]
    fn random_cooldown_avoids_repeats_and_resets_when_exhausted() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        seed_sample_library(&db);

        let mut conn = db.get_conn().unwrap();
        let mut seen = HashSet::new();

        for _ in 0..3 {
            let pick = pick_random_chapter(&mut conn, &RandomPickRequest::default()).unwrap();
            assert!(!pick.cooldown_reset);
            assert!(seen.insert(pick.work_id), "在冷却池耗尽前不应重复抽到同一作品");
        }

        // 第 4 次池已耗尽，应自动清空冷却池并重投
        let fourth = pick_random_chapter(&mut conn, &RandomPickRequest::default()).unwrap();
        assert!(fourth.cooldown_reset);
    }
}
