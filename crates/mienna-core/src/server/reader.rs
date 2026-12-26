use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    archive::{
        cache::{encode_thumbnail_webp, ArchiveMemoryCache, ThumbnailCache},
        compute_content_hash, delete_chapter_pages, file_mtime_secs, local_cover,
        probe_chapter_pages, read_page_bytes, PageMeta, SourceType,
    },
    db::queries::{self, ChapterItem},
    error::{CoreError, CoreResult},
    now_unix_ms,
    server::AppState,
};

const MAX_COVER_UNDO_ENTRIES: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoverUndoTarget {
    Work(i64),
    Folder(i64),
}

#[derive(Debug, Clone)]
pub struct CoverUndoSnapshot {
    pub target: CoverUndoTarget,
    pub custom_cover_hash: Option<String>,
    pub custom_cover_path: Option<String>,
    pub cover_source_chapter_rel: Option<String>,
    pub cover_source_page_index: Option<i64>,
    pub local_cover_bytes: Option<Vec<u8>>,
    pub prev_custom_cover_updated_at: i64,
}

/// 进程内封面替换撤销快照池（FIFO 上限 20 条），支撑「拖卡片换封面」一键无损撤销。
pub struct CoverUndoStore {
    seq: AtomicU64,
    entries: Mutex<VecDeque<(String, CoverUndoSnapshot)>>,
}

impl Default for CoverUndoStore {
    fn default() -> Self {
        Self::new()
    }
}

impl CoverUndoStore {
    pub fn new() -> Self {
        Self {
            seq: AtomicU64::new(1),
            entries: Mutex::new(VecDeque::new()),
        }
    }

    pub fn insert(&self, snapshot: CoverUndoSnapshot) -> String {
        let id = self.seq.fetch_add(1, Ordering::Relaxed);
        let token = format!("cu-{}-{id}", now_unix_ms());
        if let Ok(mut guard) = self.entries.lock() {
            while guard.len() >= MAX_COVER_UNDO_ENTRIES {
                guard.pop_front();
            }
            guard.push_back((token.clone(), snapshot));
        }
        token
    }

    pub fn take(&self, token: &str, expected: CoverUndoTarget) -> Option<CoverUndoSnapshot> {
        let mut guard = self.entries.lock().ok()?;
        let pos = guard
            .iter()
            .position(|(t, snap)| t == token && snap.target == expected)?;
        guard.remove(pos).map(|(_, snap)| snap)
    }
}

#[derive(Debug, Deserialize)]
pub struct RestoreCoverRequest {
    pub undo_token: String,
}

#[derive(Debug, Serialize)]
pub struct PageItemResponse {
    pub index: usize,
    pub entry_name: String,
    pub width: u32,
    pub height: u32,
    pub is_landscape: bool,
}

#[derive(Debug, Serialize)]
pub struct ChapterPagesResponse {
    pub chapter: ChapterItem,
    pub work_reading_mode: String,
    pub work_spread_offset: i64,
    pub work_favorite: bool,
    pub in_personal_lists: bool,
    pub can_delete_pages: bool,
    pub work_chapters: Vec<ChapterItem>,
    pub pages: Vec<PageItemResponse>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteChapterPagesRequest {
    pub entry_names: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct DeleteChapterPagesResponse {
    pub chapter: ChapterItem,
    pub pages: Vec<PageItemResponse>,
    pub can_delete_pages: bool,
    pub deleted_count: usize,
}

#[derive(Debug, Deserialize)]
pub struct PageImageQuery {
    #[serde(default, deserialize_with = "deserialize_flexible_bool")]
    pub thumb: bool,
    /// 移动端适配缩放最大宽度（如 1080 / 1280 / 1600），限制范围 240..=4096
    pub max_width: Option<u32>,
    /// 可选输出格式：webp / jpeg / original
    pub format: Option<String>,
}

fn deserialize_flexible_bool<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = String::deserialize(deserializer)?;
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" | "" => Ok(false),
        other => Err(serde::de::Error::custom(format!(
            "无效的布尔查询参数: {other}"
        ))),
    }
}

#[derive(Debug, Deserialize)]
pub struct ProgressUpdateRequest {
    #[serde(default)]
    pub read_page: i64,
    pub is_read: Option<bool>,
    pub completed: Option<bool>,
    pub session_duration_ms: Option<i64>,
    #[serde(default)]
    pub duration_only: bool,
    pub expected_read_page: Option<i64>,
    pub expected_is_read: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ProgressUpdateResponse {
    #[serde(flatten)]
    pub chapter: ChapterItem,
    #[serde(default)]
    pub stale_rejected: bool,
}

#[derive(Debug, Deserialize)]
pub struct SetCoverRequest {
    pub page_index: usize,
    #[serde(default = "default_cover_target")]
    pub target: String,
}

fn default_cover_target() -> String {
    "work".to_string()
}

/// 供桌面端原图导出等原生能力复用：直接零落盘读取指定页原始字节流。
pub fn read_chapter_page_raw(
    state: &AppState,
    chapter_id: i64,
    page_index: usize,
) -> CoreResult<Vec<u8>> {
    let pages = ensure_chapter_pages(state, chapter_id)?;
    let page = pages
        .get(page_index)
        .ok_or_else(|| CoreError::NotFound(format!("页码 {page_index} 超出范围")))?;
    let loc = {
        let conn = state.db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };
    let (raw, _) = read_page_bytes(
        &loc.abs_path,
        loc.source_type,
        page_index,
        &page.entry_name,
        &state.archive_cache,
    )?;
    Ok(raw)
}

/// 读取或按需探测篇目的全部页尺寸元数据，并持久化到 `page_meta_cache`。
fn ensure_chapter_pages(state: &AppState, chapter_id: i64) -> CoreResult<Vec<PageMeta>> {
    let cached = {
        let conn = state.db.get_conn()?;
        queries::get_cached_page_meta(&conn, chapter_id)?
    };
    if !cached.is_empty() {
        return Ok(cached);
    }

    let loc = {
        let conn = state.db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };
    let pages = probe_chapter_pages(&loc.abs_path, loc.source_type, &state.archive_cache)?;

    let mut conn = state.db.get_conn()?;
    queries::save_page_meta_cache(&mut conn, chapter_id, &pages)?;
    Ok(pages)
}

pub async fn get_chapter_pages_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<ChapterPagesResponse>> {
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let pages = ensure_chapter_pages(&st, chapter_id)?;
        let conn = st.db.get_conn()?;
        let loc = queries::get_chapter_disk_location(&conn, chapter_id)?;
        let work_detail = queries::get_work_detail(&conn, loc.work_id)?;
        let work_chapters = work_detail.chapters;
        let chapter = work_chapters
            .iter()
            .find(|c| c.id == chapter_id)
            .cloned()
            .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

        let page_items = pages
            .into_iter()
            .map(|p| {
                let is_landscape = p.height > 0 && (p.width as f64) > (p.height as f64) * 1.05;
                PageItemResponse {
                    index: p.page_index,
                    entry_name: p.entry_name,
                    width: p.width,
                    height: p.height,
                    is_landscape,
                }
            })
            .collect();

        let in_personal_lists = crate::db::personal_lists::is_chapter_or_work_in_personal_lists(
            &conn,
            loc.work_id,
            chapter_id,
        )?;

        Ok::<_, CoreError>(ChapterPagesResponse {
            chapter,
            work_reading_mode: work_detail.work.reading_mode,
            work_spread_offset: work_detail.work.spread_offset,
            work_favorite: work_detail.work.favorite,
            in_personal_lists,
            can_delete_pages: loc.source_type.supports_page_deletion(),
            work_chapters,
            pages: page_items,
        })
    })
    .await??;

    Ok(Json(resp))
}

/// 对齐手机端 `ReaderPageDeletionProgress.kt`：删页后按被删页的原始索引精确回退阅读进度与封面源页索引。
fn compute_adjusted_progress_after_deletion(
    old_read_page: i64,
    is_read: bool,
    old_cover_page: Option<i64>,
    removed_indexes: &[usize],
    new_count: i64,
) -> (i64, Option<i64>) {
    if new_count <= 0 {
        return (0, None);
    }
    let max_idx = new_count - 1;
    let new_read_page = if is_read {
        max_idx
    } else {
        let removed_before = removed_indexes
            .iter()
            .filter(|&&idx| (idx as i64) < old_read_page)
            .count() as i64;
        (old_read_page - removed_before).clamp(0, max_idx)
    };
    let new_cover_page = old_cover_page.and_then(|cp| {
        if cp < 0 || removed_indexes.iter().any(|&idx| (idx as i64) == cp) {
            None
        } else {
            let removed_before = removed_indexes
                .iter()
                .filter(|&&idx| (idx as i64) < cp)
                .count() as i64;
            Some((cp - removed_before).clamp(0, max_idx))
        }
    });
    (new_read_page, new_cover_page)
}

/// 原子删除指定篇目中的 1 张或多张图片页，并刷新页面元数据缓存、页数与精确回退阅读进度/封面源页。
pub async fn delete_chapter_pages_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<DeleteChapterPagesRequest>,
) -> CoreResult<Json<DeleteChapterPagesResponse>> {
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let loc = {
            let conn = st.db.get_conn()?;
            queries::get_chapter_disk_location(&conn, chapter_id)?
        };

        // 在删页前记录原始页表，计算被删条目的 0-based 原始索引以精准回退进度与封面源页
        let before_pages = ensure_chapter_pages(&st, chapter_id).unwrap_or_default();
        let target_names: std::collections::HashSet<&str> =
            req.entry_names.iter().map(|s| s.as_str()).collect();
        let removed_indexes: Vec<usize> = before_pages
            .iter()
            .filter(|p| target_names.contains(p.entry_name.as_str()))
            .map(|p| p.page_index)
            .collect();

        let deleted_count = delete_chapter_pages(
            &loc.abs_path,
            loc.source_type,
            &req.entry_names,
            &st.archive_cache,
        )?;

        let pages = probe_chapter_pages(&loc.abs_path, loc.source_type, &st.archive_cache)?;
        let new_count = pages.len() as i64;
        let new_hash = compute_content_hash(&loc.abs_path, loc.source_type).ok();
        let disk_mtime = file_mtime_secs(&loc.abs_path);
        let new_mtime = disk_mtime.max(loc.file_mtime.saturating_add(1));
        let new_size: i64 = match loc.source_type {
            SourceType::Dir => pages
                .iter()
                .filter_map(|p| std::fs::metadata(loc.abs_path.join(&p.entry_name)).ok())
                .map(|m| m.len() as i64)
                .sum(),
            _ => std::fs::metadata(&loc.abs_path)
                .map(|m| m.len() as i64)
                .unwrap_or(0),
        };
        let now = now_unix_ms();

        let mut conn = st.db.get_conn()?;
        let (old_read_page, old_is_read, old_cover_page): (i64, bool, Option<i64>) = conn
            .query_row(
                "SELECT read_page, is_read, cover_source_page_index
                 FROM chapters
                 WHERE id = ?1 AND deleted_at IS NULL",
                [chapter_id],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?)),
            )
            .unwrap_or((0, false, None));
        let (new_read_page, new_cover_page) = compute_adjusted_progress_after_deletion(
            old_read_page,
            old_is_read,
            old_cover_page,
            &removed_indexes,
            new_count,
        );

        queries::save_page_meta_cache(&mut conn, chapter_id, &pages)?;
        conn.execute(
            "UPDATE chapters
             SET page_count = ?1,
                 read_page = ?2,
                 file_size = ?3,
                 file_mtime = ?4,
                 content_hash = COALESCE(?5, content_hash),
                 cover_source_page_index = ?6,
                 updated_at = ?7
             WHERE id = ?8 AND deleted_at IS NULL",
            rusqlite::params![
                new_count,
                new_read_page,
                new_size,
                new_mtime,
                new_hash,
                new_cover_page,
                now,
                chapter_id
            ],
        )?;
        st.sync.mark_dirty();

        let work_detail = queries::get_work_detail(&conn, loc.work_id)?;
        let chapter = work_detail
            .chapters
            .into_iter()
            .find(|c| c.id == chapter_id)
            .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;
        let page_items = pages
            .into_iter()
            .map(|p| {
                let is_landscape = p.height > 0 && (p.width as f64) > (p.height as f64) * 1.05;
                PageItemResponse {
                    index: p.page_index,
                    entry_name: p.entry_name,
                    width: p.width,
                    height: p.height,
                    is_landscape,
                }
            })
            .collect();

        Ok::<_, CoreError>(DeleteChapterPagesResponse {
            chapter,
            pages: page_items,
            can_delete_pages: loc.source_type.supports_page_deletion(),
            deleted_count,
        })
    })
    .await??;

    Ok(Json(resp))
}

pub async fn get_chapter_page_image_handler(
    State(state): State<Arc<AppState>>,
    Path((chapter_id, page_index)): Path<(i64, usize)>,
    Query(query): Query<PageImageQuery>,
) -> CoreResult<Response> {
    let st = Arc::clone(&state);
    let (bytes, content_type) = tokio::task::spawn_blocking(move || {
        let pages = ensure_chapter_pages(&st, chapter_id)?;
        let page = pages
            .get(page_index)
            .ok_or_else(|| CoreError::NotFound(format!("页码 {page_index} 超出范围")))?;

        let loc = {
            let conn = st.db.get_conn()?;
            queries::get_chapter_disk_location(&conn, chapter_id)?
        };

        if query.thumb {
            let cache_path = st
                .thumb_cache
                .page_thumb_cache_path(chapter_id, loc.file_mtime, page_index);
            let webp = st.thumb_cache.get_or_generate(&cache_path, 200, 300, || {
                let (raw, _) = read_page_bytes(
                    &loc.abs_path,
                    loc.source_type,
                    page_index,
                    &page.entry_name,
                    &st.archive_cache,
                )?;
                Ok(raw)
            })?;
            Ok::<_, CoreError>((webp, "image/webp"))
        } else if let Some(req_w) = query.max_width {
            let clamped_w = req_w.clamp(240, 4096);
            let requested_fmt = query
                .format
                .as_deref()
                .unwrap_or("webp")
                .to_ascii_lowercase();
            // 若原图已足够小且未指定必须转码，直接返回原图零解码开销
            if page.width > 0 && page.width <= clamped_w && requested_fmt == "original" {
                read_page_bytes(
                    &loc.abs_path,
                    loc.source_type,
                    page_index,
                    &page.entry_name,
                    &st.archive_cache,
                )
            } else {
                let (img_fmt, ext, mime) = match requested_fmt.as_str() {
                    "jpeg" | "jpg" => (image::ImageFormat::Jpeg, "jpg", "image/jpeg"),
                    _ => (image::ImageFormat::WebP, "webp", "image/webp"),
                };
                let cache_path = st.thumb_cache.scaled_page_cache_path(
                    chapter_id,
                    loc.file_mtime,
                    page_index,
                    clamped_w,
                    ext,
                );
                let scaled = st.thumb_cache.get_or_generate_scaled(
                    &cache_path,
                    clamped_w,
                    img_fmt,
                    || {
                        let (raw, _) = read_page_bytes(
                            &loc.abs_path,
                            loc.source_type,
                            page_index,
                            &page.entry_name,
                            &st.archive_cache,
                        )?;
                        Ok(raw)
                    },
                )?;
                Ok::<_, CoreError>((scaled, mime))
            }
        } else {
            read_page_bytes(
                &loc.abs_path,
                loc.source_type,
                page_index,
                &page.entry_name,
                &st.archive_cache,
            )
        }
    })
    .await??;

    Ok(image_response(bytes, content_type, "public, max-age=86400"))
}

pub async fn get_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<ChapterItem>> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::get_chapter_item(&conn, chapter_id)
    })
    .await??;
    Ok(Json(item))
}

pub async fn open_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<ChapterItem>> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::touch_chapter_opened(&conn, chapter_id)
    })
    .await??;
    Ok(Json(updated))
}

pub async fn update_progress_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<ProgressUpdateRequest>,
) -> CoreResult<Json<ProgressUpdateResponse>> {
    let db = state.db.clone();
    let result = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::update_chapter_progress_with_guard(
            &conn,
            chapter_id,
            req.read_page,
            req.is_read,
            req.completed,
            req.session_duration_ms,
            queries::ProgressWriteGuard {
                duration_only: req.duration_only,
                expected_read_page: req.expected_read_page,
                expected_is_read: req.expected_is_read,
            },
        )
    })
    .await??;
    Ok(Json(ProgressUpdateResponse {
        chapter: result.chapter,
        stale_rejected: result.stale_rejected,
    }))
}

pub async fn set_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<SetCoverRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let pages = ensure_chapter_pages(&st, chapter_id)?;
        let page = pages
            .get(req.page_index)
            .ok_or_else(|| CoreError::NotFound(format!("页码 {} 超出范围", req.page_index)))?;
        let loc = {
            let conn = st.db.get_conn()?;
            queries::get_chapter_disk_location(&conn, chapter_id)?
        };
        let (raw, _) = read_page_bytes(
            &loc.abs_path,
            loc.source_type,
            req.page_index,
            &page.entry_name,
            &st.archive_cache,
        )?;

        let webp = encode_thumbnail_webp(&raw, 480, 720)?;

        match req.target.as_str() {
            "folder" => {
                let ts = now_unix_ms();
                let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
                let (folder_id, folder_dir) = {
                    let conn = st.db.get_conn()?;
                    let ch_item = queries::get_chapter_item(&conn, chapter_id)?;
                    let fid = ch_item.folder_id.ok_or_else(|| {
                        CoreError::InvalidInput("当前篇目不属于子文件夹，无法设为文件夹封面".to_string())
                    })?;
                    let dir = queries::get_folder_cover_dir(&conn, fid)?;
                    (fid, dir)
                };
                let local_written = match folder_dir {
                    Some(ref dir) => match local_cover::write_work_local_cover(dir, &raw) {
                        Ok((p, mtime_ms)) => Some((p.display().to_string(), mtime_ms)),
                        Err(err) => {
                            tracing::warn!(
                                folder_id = folder_id,
                                error = %err,
                                "写入子文件夹 cover.jpg 失败，已回退内部缓存"
                            );
                            None
                        }
                    },
                    None => None,
                };
                let conn = st.db.get_conn()?;
                if let Some((ref cover_path, cover_mtime)) = local_written {
                    conn.execute(
                        "UPDATE chapter_folders
                         SET custom_cover_hash = ?1,
                             custom_cover_path = NULL,
                             cover_source_chapter_rel = ?2,
                             cover_source_page_index = ?3,
                             local_cover_path = ?4,
                             local_cover_mtime = ?5,
                             custom_cover_updated_at = ?6,
                             updated_at = ?6
                         WHERE id = ?7 AND deleted_at IS NULL",
                        rusqlite::params![
                            hash,
                            &loc.rel_path,
                            req.page_index as i64,
                            cover_path,
                            cover_mtime,
                            ts,
                            folder_id
                        ],
                    )?;
                } else {
                    conn.execute(
                        "UPDATE chapter_folders
                         SET custom_cover_hash = ?1,
                             custom_cover_path = NULL,
                             cover_source_chapter_rel = ?2,
                             cover_source_page_index = ?3,
                             custom_cover_updated_at = ?4,
                             updated_at = ?4
                         WHERE id = ?5 AND deleted_at IS NULL",
                        rusqlite::params![
                            hash,
                            &loc.rel_path,
                            req.page_index as i64,
                            ts,
                            folder_id
                        ],
                    )?;
                }
                st.sync.mark_dirty();
                Ok::<_, CoreError>(serde_json::json!({
                    "target": "folder",
                    "folder_id": folder_id,
                    "cover_hash": hash,
                    "local_cover_written": local_written.is_some(),
                    "updated_at": ts
                }))
            }
            "chapter" => {
                let key = format!("ch_{chapter_id}_custom");
                let path = st.thumb_cache.cover_cache_path(&key);
                std::fs::write(&path, &webp)?;
                let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
                let now = now_unix_ms();
                let conn = st.db.get_conn()?;
                conn.execute(
                    "UPDATE chapters
                     SET custom_cover_path = ?1,
                         custom_cover_hash = ?2,
                         cover_source_page_index = ?3,
                         custom_cover_updated_at = ?4,
                         updated_at = ?4
                     WHERE id = ?5",
                    rusqlite::params![
                        path.display().to_string(),
                        hash,
                        req.page_index as i64,
                        now,
                        chapter_id
                    ],
                )?;
                st.sync.mark_dirty();
                Ok::<_, CoreError>(serde_json::json!({
                    "target": "chapter",
                    "chapter_id": chapter_id,
                    "cover_hash": hash,
                    "updated_at": now
                }))
            }
            _ => {
                let ts = now_unix_ms();
                let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
                let work_dir = {
                    let conn = st.db.get_conn()?;
                    queries::get_work_cover_dir(&conn, loc.work_id)?
                };
                let local_written = match work_dir {
                    Some(ref dir) => match local_cover::write_work_local_cover(dir, &raw) {
                        Ok((p, mtime_ms)) => Some((p.display().to_string(), mtime_ms)),
                        Err(err) => {
                            tracing::warn!(
                                work_id = loc.work_id,
                                error = %err,
                                "写入作品目录 cover.jpg 失败，已回退内部缓存"
                            );
                            None
                        }
                    },
                    None => None,
                };
                let conn = st.db.get_conn()?;
                if let Some((ref cover_path, cover_mtime)) = local_written {
                    conn.execute(
                        "UPDATE works
                         SET custom_cover_hash = ?1,
                             custom_cover_path = NULL,
                             cover_source_chapter_rel = ?2,
                             cover_source_page_index = ?3,
                             local_cover_path = ?4,
                             local_cover_mtime = ?5,
                             custom_cover_updated_at = ?6,
                             updated_at = ?6
                         WHERE id = ?7",
                        rusqlite::params![
                            hash,
                            &loc.rel_path,
                            req.page_index as i64,
                            cover_path,
                            cover_mtime,
                            ts,
                            loc.work_id
                        ],
                    )?;
                } else {
                    conn.execute(
                        "UPDATE works
                         SET custom_cover_hash = ?1,
                             custom_cover_path = NULL,
                             cover_source_chapter_rel = ?2,
                             cover_source_page_index = ?3,
                             custom_cover_updated_at = ?4,
                             updated_at = ?4
                         WHERE id = ?5",
                        rusqlite::params![
                            hash,
                            &loc.rel_path,
                            req.page_index as i64,
                            ts,
                            loc.work_id
                        ],
                    )?;
                }
                st.sync.mark_dirty();
                Ok::<_, CoreError>(serde_json::json!({
                    "target": "work",
                    "work_id": loc.work_id,
                    "cover_hash": hash,
                    "local_cover_written": local_written.is_some(),
                    "updated_at": ts
                }))
            }
        }
    })
    .await??;

    Ok(Json(result))
}

fn resolve_uploaded_cover_bytes(body: &[u8]) -> CoreResult<Vec<u8>> {
    if body.is_empty() {
        return Err(CoreError::InvalidInput("封面图片内容为空".to_string()));
    }
    // 允许本机桌面端拖放文件时直接传入 {"file_path":"..."}（避免 Tauri 原生拖放无法读取 WebView File 对象）
    if body.first() == Some(&b'{') {
        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(body) {
            if let Some(fp) = val.get("file_path").and_then(|v| v.as_str()) {
                let p = std::path::PathBuf::from(fp.trim());
                if !p.exists() || !p.is_file() {
                    return Err(CoreError::NotFound(format!("图片文件不存在: {}", p.display())));
                }
                let meta = std::fs::metadata(&p)?;
                if meta.len() == 0 || meta.len() > 32 * 1024 * 1024 {
                    return Err(CoreError::InvalidInput(
                        "封面图片大小需在 1B 至 32MB 之间".to_string(),
                    ));
                }
                return Ok(std::fs::read(&p)?);
            }
        }
    }
    Ok(body.to_vec())
}

/// 桌面端直接上传/拖拽本地图片替换作品主封面（同步写入作品目录 cover.jpg 与跨端同步寻址池）。
pub async fn upload_work_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    body: Bytes,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let raw_bytes = resolve_uploaded_cover_bytes(&body)?;
        let webp = encode_thumbnail_webp(&raw_bytes, 480, 720)?;
        let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
        let work_dir = {
            let conn = st.db.get_conn()?;
            queries::get_work_cover_dir(&conn, work_id)?
        };
        let local_written = match work_dir {
            Some(ref dir) => match local_cover::write_work_local_cover(dir, &raw_bytes) {
                Ok((p, mtime_ms)) => Some((p.display().to_string(), mtime_ms)),
                Err(err) => {
                    tracing::warn!(
                        work_id = work_id,
                        error = %err,
                        "上传封面写入作品目录 cover.jpg 失败，已回退内部缓存"
                    );
                    None
                }
            },
            None => None,
        };
        let now = now_unix_ms();
        let conn = st.db.get_conn()?;
        let affected = if let Some((ref cover_path, cover_mtime)) = local_written {
            conn.execute(
                "UPDATE works
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = NULL,
                     cover_source_page_index = NULL,
                     local_cover_path = ?2,
                     local_cover_mtime = ?3,
                     custom_cover_updated_at = ?4,
                     updated_at = ?4
                 WHERE id = ?5 AND deleted_at IS NULL",
                rusqlite::params![&hash, cover_path, cover_mtime, now, work_id],
            )?
        } else {
            conn.execute(
                "UPDATE works
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = NULL,
                     cover_source_page_index = NULL,
                     custom_cover_updated_at = ?2,
                     updated_at = ?2
                 WHERE id = ?3 AND deleted_at IS NULL",
                rusqlite::params![&hash, now, work_id],
            )?
        };
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
        }
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "work",
            "work_id": work_id,
            "cover_hash": hash,
            "local_cover_written": local_written.is_some(),
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
pub struct SetWorkCoverFromChapterRequest {
    pub chapter_id: i64,
}

/// 一键将指定篇目的当前有效封面设为所属作品的主封面（支持右键一键设置与拖放篇目到主封面替换，同步写回目录 cover.jpg 与跨端同步）。
pub async fn set_work_cover_from_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<SetWorkCoverFromChapterRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let chapter_id = req.chapter_id;
    let result = tokio::task::spawn_blocking(move || {
        let (loc, ch_info, work_dir, prev_snapshot) = {
            let conn = st.db.get_conn()?;
            let loc = queries::get_chapter_disk_location(&conn, chapter_id)?;
            if loc.work_id != work_id {
                return Err(CoreError::InvalidInput(format!(
                    "篇目 id={chapter_id} 不属于作品 id={work_id}"
                )));
            }
            let ch_info = queries::get_chapter_cover_info(&conn, chapter_id)?;
            let work_dir = queries::get_work_cover_dir(&conn, work_id)?;
            let prev_row: (
                Option<String>,
                Option<String>,
                Option<String>,
                Option<i64>,
                i64,
            ) = conn.query_row(
                "SELECT custom_cover_hash, custom_cover_path, cover_source_chapter_rel,
                        cover_source_page_index, COALESCE(custom_cover_updated_at, 0)
                 FROM works WHERE id = ?1 AND deleted_at IS NULL",
                [work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
            let prev_local_bytes = work_dir
                .as_ref()
                .and_then(|dir| local_cover::find_work_local_cover(dir))
                .and_then(|(p, _)| std::fs::read(p).ok())
                .filter(|b| !b.is_empty());
            let prev_snapshot = CoverUndoSnapshot {
                target: CoverUndoTarget::Work(work_id),
                custom_cover_hash: prev_row.0,
                custom_cover_path: prev_row.1,
                cover_source_chapter_rel: prev_row.2,
                cover_source_page_index: prev_row.3,
                local_cover_bytes: prev_local_bytes,
                prev_custom_cover_updated_at: prev_row.4,
            };
            (loc, ch_info, work_dir, prev_snapshot)
        };

        // 沿用篇目 5 级封面解析优先级（自定义哈希 / 页指针 / 历史自定义 / 默认首图）
        let webp = load_chapter_cover_webp(&st, chapter_id)?;
        let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;

        // 若篇目本身源自归档内某页（默认第 0 页或页指针），同时写入零字节页指针便于手机端零流量直出；
        // 并优先读取原图高清字节用于落盘作品目录 cover.jpg。
        let has_uploaded_override = ch_info.cover_source_page_index.is_none()
            && (ch_info.custom_cover_hash.is_some() || ch_info.custom_cover_path.is_some());
        let (source_rel, source_page): (Option<String>, Option<i64>) = if has_uploaded_override {
            (None, None)
        } else {
            (
                Some(loc.rel_path.clone()),
                Some(ch_info.cover_source_page_index.unwrap_or(0)),
            )
        };

        let local_written = match work_dir {
            Some(ref dir) => {
                let raw_for_disk = if let Some(pidx) = source_page.filter(|&p| p >= 0) {
                    read_chapter_page_raw(&st, chapter_id, pidx as usize)
                        .ok()
                        .filter(|b| !b.is_empty())
                } else {
                    None
                };
                let disk_bytes = raw_for_disk.as_deref().unwrap_or(&webp);
                match local_cover::write_work_local_cover(dir, disk_bytes) {
                    Ok((p, mtime_ms)) => Some((p.display().to_string(), mtime_ms)),
                    Err(err) => {
                        tracing::warn!(
                            work_id = work_id,
                            error = %err,
                            "篇目设为作品主封面写入 cover.jpg 失败，已回退内部缓存"
                        );
                        None
                    }
                }
            }
            None => None,
        };

        let now = now_unix_ms().max(prev_snapshot.prev_custom_cover_updated_at + 1);
        let conn = st.db.get_conn()?;
        let affected = if let Some((ref cover_path, cover_mtime)) = local_written {
            conn.execute(
                "UPDATE works
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = ?2,
                     cover_source_page_index = ?3,
                     local_cover_path = ?4,
                     local_cover_mtime = ?5,
                     custom_cover_updated_at = ?6,
                     updated_at = ?6
                 WHERE id = ?7 AND deleted_at IS NULL",
                rusqlite::params![
                    &hash,
                    source_rel,
                    source_page,
                    cover_path,
                    cover_mtime,
                    now,
                    work_id
                ],
            )?
        } else {
            conn.execute(
                "UPDATE works
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = ?2,
                     cover_source_page_index = ?3,
                     custom_cover_updated_at = ?4,
                     updated_at = ?4
                 WHERE id = ?5 AND deleted_at IS NULL",
                rusqlite::params![&hash, source_rel, source_page, now, work_id],
            )?
        };
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
        }
        let undo_token = st.cover_undo.insert(prev_snapshot);
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "work",
            "work_id": work_id,
            "chapter_id": chapter_id,
            "cover_hash": hash,
            "local_cover_written": local_written.is_some(),
            "undo_token": undo_token,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 撤销刚执行的作品主封面替换：精准恢复换之前的自定义封面或还原回默认封面，并单调推进 LWW 时间戳。
pub async fn restore_work_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<RestoreCoverRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let undo_token = req.undo_token;
    let result = tokio::task::spawn_blocking(move || {
        let snapshot = st
            .cover_undo
            .take(&undo_token, CoverUndoTarget::Work(work_id))
            .ok_or_else(|| CoreError::NotFound("封面撤销快照已过期或不存在".to_string()))?;

        let (work_dir, current_updated_at) = {
            let conn = st.db.get_conn()?;
            let dir = queries::get_work_cover_dir(&conn, work_id)?;
            let cur_ts: i64 = conn.query_row(
                "SELECT COALESCE(custom_cover_updated_at, 0) FROM works WHERE id = ?1 AND deleted_at IS NULL",
                [work_id],
                |r| r.get(0),
            )?;
            (dir, cur_ts)
        };

        let restored_local = match (&work_dir, &snapshot.local_cover_bytes) {
            (Some(dir), Some(bytes)) => {
                let (p, mtime) = local_cover::write_work_local_cover(dir, bytes)?;
                Some((p.display().to_string(), mtime))
            }
            (Some(dir), None) => {
                let _ = local_cover::remove_work_local_cover(dir);
                None
            }
            (None, _) => None,
        };

        let now = now_unix_ms()
            .max(current_updated_at + 1)
            .max(snapshot.prev_custom_cover_updated_at + 1);
        let conn = st.db.get_conn()?;
        let (local_path, local_mtime) = match restored_local {
            Some((p, m)) => (Some(p), m),
            None => (None, 0i64),
        };
        let affected = conn.execute(
            "UPDATE works
             SET custom_cover_hash = ?1,
                 custom_cover_path = ?2,
                 cover_source_chapter_rel = ?3,
                 cover_source_page_index = ?4,
                 local_cover_path = ?5,
                 local_cover_mtime = ?6,
                 custom_cover_updated_at = ?7,
                 updated_at = ?7
             WHERE id = ?8 AND deleted_at IS NULL",
            rusqlite::params![
                snapshot.custom_cover_hash,
                snapshot.custom_cover_path,
                snapshot.cover_source_chapter_rel,
                snapshot.cover_source_page_index,
                local_path,
                local_mtime,
                now,
                work_id,
            ],
        )?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
        }
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "work",
            "work_id": work_id,
            "restored": true,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 还原作品封面为默认（安全将目录 cover.* 移入回收站并清空自定义字段，回退至首篇封面，支持 5 秒撤销）。
pub async fn reset_work_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let (work_dir, prev_snapshot, had_custom) = {
            let conn = st.db.get_conn()?;
            let dir = queries::get_work_cover_dir(&conn, work_id)?;
            let prev_row: (
                Option<String>,
                Option<String>,
                Option<String>,
                Option<i64>,
                i64,
            ) = conn.query_row(
                "SELECT custom_cover_hash, custom_cover_path, cover_source_chapter_rel,
                        cover_source_page_index, COALESCE(custom_cover_updated_at, 0)
                 FROM works WHERE id = ?1 AND deleted_at IS NULL",
                [work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
            let prev_local_bytes = dir
                .as_ref()
                .and_then(|d| local_cover::find_work_local_cover(d))
                .and_then(|(p, _)| std::fs::read(p).ok())
                .filter(|b| !b.is_empty());
            let had_custom = prev_row.0.is_some()
                || prev_row.1.is_some()
                || prev_row.2.is_some()
                || prev_row.3.is_some()
                || prev_local_bytes.is_some();
            let snapshot = CoverUndoSnapshot {
                target: CoverUndoTarget::Work(work_id),
                custom_cover_hash: prev_row.0,
                custom_cover_path: prev_row.1,
                cover_source_chapter_rel: prev_row.2,
                cover_source_page_index: prev_row.3,
                local_cover_bytes: prev_local_bytes,
                prev_custom_cover_updated_at: prev_row.4,
            };
            (dir, snapshot, had_custom)
        };
        let removed_local = match work_dir {
            Some(ref dir) => match local_cover::remove_work_local_cover(dir) {
                Ok(n) => n,
                Err(err) => {
                    tracing::warn!(
                        work_id = work_id,
                        error = %err,
                        "还原默认封面时移除目录 cover.* 失败"
                    );
                    0
                }
            },
            None => 0,
        };
        let now = now_unix_ms().max(prev_snapshot.prev_custom_cover_updated_at + 1);
        let conn = st.db.get_conn()?;
        let affected = conn.execute(
            "UPDATE works
             SET custom_cover_hash = NULL,
                 custom_cover_path = NULL,
                 cover_source_chapter_rel = NULL,
                 cover_source_page_index = NULL,
                 local_cover_path = NULL,
                 local_cover_mtime = 0,
                 custom_cover_updated_at = ?1,
                 updated_at = ?1
             WHERE id = ?2 AND deleted_at IS NULL",
            rusqlite::params![now, work_id],
        )?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
        }
        let undo_token = if had_custom {
            Some(st.cover_undo.insert(prev_snapshot))
        } else {
            None
        };
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "work",
            "work_id": work_id,
            "reset": true,
            "removed_local_covers": removed_local,
            "undo_token": undo_token,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 桌面端直接上传/拖拽本地图片替换单篇封面。
pub async fn upload_chapter_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    body: Bytes,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let raw_bytes = resolve_uploaded_cover_bytes(&body)?;
        let webp = encode_thumbnail_webp(&raw_bytes, 480, 720)?;
        let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
        let now = now_unix_ms();
        let conn = st.db.get_conn()?;
        let affected = conn.execute(
            "UPDATE chapters
             SET custom_cover_hash = ?1,
                 custom_cover_path = NULL,
                 cover_source_page_index = NULL,
                 custom_cover_updated_at = ?2,
                 updated_at = ?2
             WHERE id = ?3 AND deleted_at IS NULL",
            rusqlite::params![&hash, now, chapter_id],
        )?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到篇目 id={chapter_id}")));
        }
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "chapter",
            "chapter_id": chapter_id,
            "cover_hash": hash,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 还原篇目封面为默认第 1 页（同步清理旧版 `ch_{id}_custom` 缓存文件）。
pub async fn reset_chapter_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let now = now_unix_ms();
        let conn = st.db.get_conn()?;
        let affected = conn.execute(
            "UPDATE chapters
             SET custom_cover_hash = NULL,
                 custom_cover_path = NULL,
                 cover_source_page_index = NULL,
                 custom_cover_updated_at = ?1,
                 updated_at = ?1
             WHERE id = ?2 AND deleted_at IS NULL",
            rusqlite::params![now, chapter_id],
        )?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到篇目 id={chapter_id}")));
        }
        let legacy_path = st
            .thumb_cache
            .cover_cache_path(&format!("ch_{chapter_id}_custom"));
        if legacy_path.exists() {
            let _ = std::fs::remove_file(&legacy_path);
        }
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "chapter",
            "chapter_id": chapter_id,
            "reset": true,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

pub async fn get_work_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Response> {
    let st = Arc::clone(&state);
    let bytes = tokio::task::spawn_blocking(move || {
        let info = {
            let conn = st.db.get_conn()?;
            queries::get_work_cover_info(&conn, work_id)?
        };

        // 0) 外部改动自动感知：若用户在资源管理器或通过外部同步更新了目录中的 cover.*，
        //    立即以文件夹最新 cover.* 为准，同步刷新内部同步缓存与数据库指纹。
        if let Some(ref local_cover) = info.local_cover_path {
            let p = std::path::PathBuf::from(local_cover);
            if p.exists() && p.is_file() {
                let disk_mtime_ms = local_cover::file_mtime_ms(&p);
                let external_newer = disk_mtime_ms > 0
                    && ((info.local_cover_mtime > 0 && disk_mtime_ms > info.local_cover_mtime)
                        || (info.local_cover_mtime == 0
                            && info.custom_cover_updated_at > 0
                            && disk_mtime_ms > info.custom_cover_updated_at + 1000));
                if external_newer {
                    if let Ok(raw) = std::fs::read(&p) {
                        if let Ok(webp) = encode_thumbnail_webp(&raw, 480, 720) {
                            if !webp.is_empty() {
                                if let Ok(new_hash) =
                                    crate::sync::store_sync_cover(&st.thumb_cache, &webp)
                                {
                                    let now = now_unix_ms();
                                    if let Ok(conn) = st.db.get_conn() {
                                        let _ = conn.execute(
                                            "UPDATE works
                                             SET custom_cover_hash = ?1,
                                                 custom_cover_path = NULL,
                                                 cover_source_chapter_rel = NULL,
                                                 cover_source_page_index = NULL,
                                                 local_cover_mtime = ?2,
                                                 custom_cover_updated_at = ?3,
                                                 updated_at = ?3
                                             WHERE id = ?4 AND deleted_at IS NULL",
                                            rusqlite::params![
                                                &new_hash,
                                                disk_mtime_ms,
                                                now,
                                                work_id
                                            ],
                                        );
                                        st.sync.mark_dirty();
                                    }
                                }
                                return Ok(webp);
                            }
                        }
                    }
                }
            }
        }

        // 1) 跨端同步或本机落盘的自定义封面哈希（sync_covers/<hash>.webp）
        if let Some(ref hash) = info.custom_cover_hash {
            if let Ok(Some(bytes)) = crate::sync::load_sync_cover(&st.thumb_cache, hash) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }

        // 2) 零字节页指针（直接从本地同款篇目提取对应页并写入缩略图缓存）
        if let (Some(ch_rel), Some(page_idx)) = (
            info.cover_source_chapter_rel.as_ref(),
            info.cover_source_page_index.filter(|&p| p >= 0),
        ) {
            let target_ch = {
                let conn = st.db.get_conn()?;
                queries::find_chapter_id_by_rel_path(&conn, work_id, ch_rel)?
            };
            if let Some(ch_id) = target_ch {
                if let Ok(webp) = load_chapter_page_cover_webp(&st, ch_id, page_idx as usize) {
                    if !webp.is_empty() {
                        return Ok(webp);
                    }
                }
            }
        }

        // 3) 本机历史自定义封面路径
        if let Some(custom) = info.custom_cover_path {
            let p = std::path::PathBuf::from(custom);
            if p.exists() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if !bytes.is_empty() {
                        return Ok(bytes);
                    }
                }
            }
        }

        // 4) Mihon Local Source 作品目录根下自带的 cover.* 文件
        if let Some(local_cover) = info.local_cover_path {
            let p = std::path::PathBuf::from(&local_cover);
            if p.exists() && p.is_file() {
                let mtime_ms = local_cover::file_mtime_ms(&p);
                let cache_key = format!("work_local_{work_id}_{mtime_ms}");
                let cache_path = st.thumb_cache.cover_cache_path(&cache_key);
                if let Ok(webp) = st.thumb_cache.get_or_generate(&cache_path, 380, 570, || {
                    let raw = std::fs::read(&p)?;
                    Ok(raw)
                }) {
                    if !webp.is_empty() {
                        return Ok(webp);
                    }
                }
            }
        }

        // 5) 兜底：首篇封面
        let chapter_id = info
            .first_chapter_id
            .ok_or_else(|| CoreError::NotFound(format!("作品 id={work_id} 没有可用篇目封面")))?;
        load_chapter_cover_webp(&st, chapter_id)
    })
    .await??;

    Ok(image_response(bytes, "image/webp", "public, max-age=3600"))
}

/// 获取多话子文件夹封面（5 级优先级，与作品封面同源：外部 cover.* 感知 → sync_covers → 页指针 → 磁盘 cover.* → 首话封面）。
pub async fn get_folder_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
) -> CoreResult<Response> {
    let st = Arc::clone(&state);
    let bytes = tokio::task::spawn_blocking(move || {
        let info = {
            let conn = st.db.get_conn()?;
            queries::get_folder_cover_info(&conn, folder_id)?
        };

        // 0) 外部改动自动感知：子文件夹 cover.* 被外部更新时自动刷新同步缓存
        if let Some(ref local_cover) = info.local_cover_path {
            let p = std::path::PathBuf::from(local_cover);
            if p.exists() && p.is_file() {
                let disk_mtime_ms = local_cover::file_mtime_ms(&p);
                let external_newer = disk_mtime_ms > 0
                    && ((info.local_cover_mtime > 0 && disk_mtime_ms > info.local_cover_mtime)
                        || (info.local_cover_mtime == 0
                            && info.custom_cover_updated_at > 0
                            && disk_mtime_ms > info.custom_cover_updated_at + 1000));
                if external_newer {
                    if let Ok(raw) = std::fs::read(&p) {
                        if let Ok(webp) = encode_thumbnail_webp(&raw, 480, 720) {
                            if !webp.is_empty() {
                                if let Ok(new_hash) =
                                    crate::sync::store_sync_cover(&st.thumb_cache, &webp)
                                {
                                    let now = now_unix_ms();
                                    if let Ok(conn) = st.db.get_conn() {
                                        let _ = conn.execute(
                                            "UPDATE chapter_folders
                                             SET custom_cover_hash = ?1,
                                                 custom_cover_path = NULL,
                                                 cover_source_chapter_rel = NULL,
                                                 cover_source_page_index = NULL,
                                                 local_cover_mtime = ?2,
                                                 custom_cover_updated_at = ?3,
                                                 updated_at = ?3
                                             WHERE id = ?4 AND deleted_at IS NULL",
                                            rusqlite::params![
                                                &new_hash,
                                                disk_mtime_ms,
                                                now,
                                                folder_id
                                            ],
                                        );
                                        st.sync.mark_dirty();
                                    }
                                }
                                return Ok(webp);
                            }
                        }
                    }
                }
            }
        }

        // 1) 跨端同步自定义封面哈希
        if let Some(ref hash) = info.custom_cover_hash {
            if let Ok(Some(bytes)) = crate::sync::load_sync_cover(&st.thumb_cache, hash) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }

        // 2) 零字节页指针
        if let (Some(ch_rel), Some(page_idx)) = (
            info.cover_source_chapter_rel.as_ref(),
            info.cover_source_page_index.filter(|&p| p >= 0),
        ) {
            let target_ch = {
                let conn = st.db.get_conn()?;
                queries::find_chapter_id_by_rel_path(&conn, info.work_id, ch_rel)?
            };
            if let Some(ch_id) = target_ch {
                if let Ok(webp) = load_chapter_page_cover_webp(&st, ch_id, page_idx as usize) {
                    if !webp.is_empty() {
                        return Ok(webp);
                    }
                }
            }
        }

        // 3) 本地历史自定义封面路径
        if let Some(custom) = info.custom_cover_path {
            let p = std::path::PathBuf::from(custom);
            if p.exists() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if !bytes.is_empty() {
                        return Ok(bytes);
                    }
                }
            }
        }

        // 4) 子文件夹内自带的 cover.* 文件
        if let Some(local_cover) = info.local_cover_path {
            let p = std::path::PathBuf::from(&local_cover);
            if p.exists() && p.is_file() {
                let mtime_ms = local_cover::file_mtime_ms(&p);
                let cache_key = format!("folder_local_{folder_id}_{mtime_ms}");
                let cache_path = st.thumb_cache.cover_cache_path(&cache_key);
                if let Ok(webp) = st.thumb_cache.get_or_generate(&cache_path, 380, 570, || {
                    let raw = std::fs::read(&p)?;
                    Ok(raw)
                }) {
                    if !webp.is_empty() {
                        return Ok(webp);
                    }
                }
            }
        }

        // 5) 兜底：该文件夹首话封面
        let chapter_id = info
            .first_chapter_id
            .ok_or_else(|| CoreError::NotFound(format!("文件夹 id={folder_id} 没有可用分话封面")))?;
        load_chapter_cover_webp(&st, chapter_id)
    })
    .await??;

    Ok(image_response(bytes, "image/webp", "public, max-age=3600"))
}

/// 上传/拖放本地图片替换子文件夹封面（同步落盘 `<作者>/<作品目录>/cover.jpg`）。
pub async fn upload_folder_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    body: Bytes,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let raw_bytes = resolve_uploaded_cover_bytes(&body)?;
        let webp = encode_thumbnail_webp(&raw_bytes, 480, 720)?;
        let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
        let folder_dir = {
            let conn = st.db.get_conn()?;
            queries::get_folder_cover_dir(&conn, folder_id)?
        };
        let local_written = match folder_dir {
            Some(ref dir) => match local_cover::write_work_local_cover(dir, &raw_bytes) {
                Ok((p, mtime_ms)) => Some((p.display().to_string(), mtime_ms)),
                Err(err) => {
                    tracing::warn!(
                        folder_id = folder_id,
                        error = %err,
                        "上传文件夹封面写入 cover.jpg 失败，已回退内部缓存"
                    );
                    None
                }
            },
            None => None,
        };
        let now = now_unix_ms();
        let conn = st.db.get_conn()?;
        let affected = if let Some((ref cover_path, cover_mtime)) = local_written {
            conn.execute(
                "UPDATE chapter_folders
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = NULL,
                     cover_source_page_index = NULL,
                     local_cover_path = ?2,
                     local_cover_mtime = ?3,
                     custom_cover_updated_at = ?4,
                     updated_at = ?4
                 WHERE id = ?5 AND deleted_at IS NULL",
                rusqlite::params![&hash, cover_path, cover_mtime, now, folder_id],
            )?
        } else {
            conn.execute(
                "UPDATE chapter_folders
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = NULL,
                     cover_source_page_index = NULL,
                     custom_cover_updated_at = ?2,
                     updated_at = ?2
                 WHERE id = ?3 AND deleted_at IS NULL",
                rusqlite::params![&hash, now, folder_id],
            )?
        };
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
        }
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "folder",
            "folder_id": folder_id,
            "cover_hash": hash,
            "local_cover_written": local_written.is_some(),
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 一键将文件夹内指定分话的当前封面设为文件夹主封面（落盘 `<作者>/<作品目录>/cover.jpg`）。
pub async fn set_folder_cover_from_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<SetWorkCoverFromChapterRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let chapter_id = req.chapter_id;
    let result = tokio::task::spawn_blocking(move || {
        let (loc, ch_info, folder_dir, prev_snapshot) = {
            let conn = st.db.get_conn()?;
            let ch_item = queries::get_chapter_item(&conn, chapter_id)?;
            if ch_item.folder_id != Some(folder_id) {
                return Err(CoreError::InvalidInput(format!(
                    "篇目 id={chapter_id} 不属于文件夹 id={folder_id}"
                )));
            }
            let loc = queries::get_chapter_disk_location(&conn, chapter_id)?;
            let ch_info = queries::get_chapter_cover_info(&conn, chapter_id)?;
            let folder_dir = queries::get_folder_cover_dir(&conn, folder_id)?;
            let prev_row: (
                Option<String>,
                Option<String>,
                Option<String>,
                Option<i64>,
                i64,
            ) = conn.query_row(
                "SELECT custom_cover_hash, custom_cover_path, cover_source_chapter_rel,
                        cover_source_page_index, COALESCE(custom_cover_updated_at, 0)
                 FROM chapter_folders WHERE id = ?1 AND deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
            let prev_local_bytes = folder_dir
                .as_ref()
                .and_then(|dir| local_cover::find_work_local_cover(dir))
                .and_then(|(p, _)| std::fs::read(p).ok())
                .filter(|b| !b.is_empty());
            let prev_snapshot = CoverUndoSnapshot {
                target: CoverUndoTarget::Folder(folder_id),
                custom_cover_hash: prev_row.0,
                custom_cover_path: prev_row.1,
                cover_source_chapter_rel: prev_row.2,
                cover_source_page_index: prev_row.3,
                local_cover_bytes: prev_local_bytes,
                prev_custom_cover_updated_at: prev_row.4,
            };
            (loc, ch_info, folder_dir, prev_snapshot)
        };

        let webp = load_chapter_cover_webp(&st, chapter_id)?;
        let hash = crate::sync::store_sync_cover(&st.thumb_cache, &webp)?;
        let has_uploaded_override = ch_info.cover_source_page_index.is_none()
            && (ch_info.custom_cover_hash.is_some() || ch_info.custom_cover_path.is_some());
        let (source_rel, source_page): (Option<String>, Option<i64>) = if has_uploaded_override {
            (None, None)
        } else {
            (
                Some(loc.rel_path.clone()),
                Some(ch_info.cover_source_page_index.unwrap_or(0)),
            )
        };

        let local_written = match folder_dir {
            Some(ref dir) => {
                let raw_for_disk = if let Some(pidx) = source_page.filter(|&p| p >= 0) {
                    read_chapter_page_raw(&st, chapter_id, pidx as usize)
                        .ok()
                        .filter(|b| !b.is_empty())
                } else {
                    None
                };
                let disk_bytes = raw_for_disk.as_deref().unwrap_or(&webp);
                match local_cover::write_work_local_cover(dir, disk_bytes) {
                    Ok((p, mtime_ms)) => Some((p.display().to_string(), mtime_ms)),
                    Err(err) => {
                        tracing::warn!(
                            folder_id = folder_id,
                            error = %err,
                            "分话设为文件夹封面写入 cover.jpg 失败，已回退内部缓存"
                        );
                        None
                    }
                }
            }
            None => None,
        };

        let now = now_unix_ms().max(prev_snapshot.prev_custom_cover_updated_at + 1);
        let conn = st.db.get_conn()?;
        let affected = if let Some((ref cover_path, cover_mtime)) = local_written {
            conn.execute(
                "UPDATE chapter_folders
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = ?2,
                     cover_source_page_index = ?3,
                     local_cover_path = ?4,
                     local_cover_mtime = ?5,
                     custom_cover_updated_at = ?6,
                     updated_at = ?6
                 WHERE id = ?7 AND deleted_at IS NULL",
                rusqlite::params![
                    &hash,
                    source_rel,
                    source_page,
                    cover_path,
                    cover_mtime,
                    now,
                    folder_id
                ],
            )?
        } else {
            conn.execute(
                "UPDATE chapter_folders
                 SET custom_cover_hash = ?1,
                     custom_cover_path = NULL,
                     cover_source_chapter_rel = ?2,
                     cover_source_page_index = ?3,
                     custom_cover_updated_at = ?4,
                     updated_at = ?4
                 WHERE id = ?5 AND deleted_at IS NULL",
                rusqlite::params![&hash, source_rel, source_page, now, folder_id],
            )?
        };
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
        }
        let undo_token = st.cover_undo.insert(prev_snapshot);
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "folder",
            "folder_id": folder_id,
            "chapter_id": chapter_id,
            "cover_hash": hash,
            "local_cover_written": local_written.is_some(),
            "undo_token": undo_token,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 撤销刚执行的合集封面替换：精准恢复换之前的自定义封面或还原默认封面，并单调推进 LWW 时间戳。
pub async fn restore_folder_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<RestoreCoverRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let undo_token = req.undo_token;
    let result = tokio::task::spawn_blocking(move || {
        let snapshot = st
            .cover_undo
            .take(&undo_token, CoverUndoTarget::Folder(folder_id))
            .ok_or_else(|| CoreError::NotFound("合集封面撤销快照已过期或不存在".to_string()))?;

        let (folder_dir, current_updated_at) = {
            let conn = st.db.get_conn()?;
            let dir = queries::get_folder_cover_dir(&conn, folder_id)?;
            let cur_ts: i64 = conn.query_row(
                "SELECT COALESCE(custom_cover_updated_at, 0) FROM chapter_folders WHERE id = ?1 AND deleted_at IS NULL",
                [folder_id],
                |r| r.get(0),
            )?;
            (dir, cur_ts)
        };

        let restored_local = match (&folder_dir, &snapshot.local_cover_bytes) {
            (Some(dir), Some(bytes)) => {
                let (p, mtime) = local_cover::write_work_local_cover(dir, bytes)?;
                Some((p.display().to_string(), mtime))
            }
            (Some(dir), None) => {
                let _ = local_cover::remove_work_local_cover(dir);
                None
            }
            (None, _) => None,
        };

        let now = now_unix_ms()
            .max(current_updated_at + 1)
            .max(snapshot.prev_custom_cover_updated_at + 1);
        let conn = st.db.get_conn()?;
        let (local_path, local_mtime) = match restored_local {
            Some((p, m)) => (Some(p), m),
            None => (None, 0i64),
        };
        let affected = conn.execute(
            "UPDATE chapter_folders
             SET custom_cover_hash = ?1,
                 custom_cover_path = ?2,
                 cover_source_chapter_rel = ?3,
                 cover_source_page_index = ?4,
                 local_cover_path = ?5,
                 local_cover_mtime = ?6,
                 custom_cover_updated_at = ?7,
                 updated_at = ?7
             WHERE id = ?8 AND deleted_at IS NULL",
            rusqlite::params![
                snapshot.custom_cover_hash,
                snapshot.custom_cover_path,
                snapshot.cover_source_chapter_rel,
                snapshot.cover_source_page_index,
                local_path,
                local_mtime,
                now,
                folder_id,
            ],
        )?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
        }
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "folder",
            "folder_id": folder_id,
            "restored": true,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

/// 还原文件夹封面为默认（移入回收站目录 cover.* 并清空自定义字段，回退首话封面，支持 5 秒撤销）。
pub async fn reset_folder_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let st = Arc::clone(&state);
    let result = tokio::task::spawn_blocking(move || {
        let (folder_dir, prev_snapshot, had_custom) = {
            let conn = st.db.get_conn()?;
            let dir = queries::get_folder_cover_dir(&conn, folder_id)?;
            let prev_row: (
                Option<String>,
                Option<String>,
                Option<String>,
                Option<i64>,
                i64,
            ) = conn.query_row(
                "SELECT custom_cover_hash, custom_cover_path, cover_source_chapter_rel,
                        cover_source_page_index, COALESCE(custom_cover_updated_at, 0)
                 FROM chapter_folders WHERE id = ?1 AND deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )?;
            let prev_local_bytes = dir
                .as_ref()
                .and_then(|d| local_cover::find_work_local_cover(d))
                .and_then(|(p, _)| std::fs::read(p).ok())
                .filter(|b| !b.is_empty());
            let had_custom = prev_row.0.is_some()
                || prev_row.1.is_some()
                || prev_row.2.is_some()
                || prev_row.3.is_some()
                || prev_local_bytes.is_some();
            let snapshot = CoverUndoSnapshot {
                target: CoverUndoTarget::Folder(folder_id),
                custom_cover_hash: prev_row.0,
                custom_cover_path: prev_row.1,
                cover_source_chapter_rel: prev_row.2,
                cover_source_page_index: prev_row.3,
                local_cover_bytes: prev_local_bytes,
                prev_custom_cover_updated_at: prev_row.4,
            };
            (dir, snapshot, had_custom)
        };
        let removed_local = match folder_dir {
            Some(ref dir) => match local_cover::remove_work_local_cover(dir) {
                Ok(n) => n,
                Err(err) => {
                    tracing::warn!(
                        folder_id = folder_id,
                        error = %err,
                        "还原文件夹封面时移除 cover.* 失败"
                    );
                    0
                }
            },
            None => 0,
        };
        let now = now_unix_ms().max(prev_snapshot.prev_custom_cover_updated_at + 1);
        let conn = st.db.get_conn()?;
        let affected = conn.execute(
            "UPDATE chapter_folders
             SET custom_cover_hash = NULL,
                 custom_cover_path = NULL,
                 cover_source_chapter_rel = NULL,
                 cover_source_page_index = NULL,
                 local_cover_path = NULL,
                 local_cover_mtime = 0,
                 custom_cover_updated_at = ?1,
                 updated_at = ?1
             WHERE id = ?2 AND deleted_at IS NULL",
            rusqlite::params![now, folder_id],
        )?;
        if affected == 0 {
            return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}")));
        }
        let undo_token = if had_custom {
            Some(st.cover_undo.insert(prev_snapshot))
        } else {
            None
        };
        st.sync.mark_dirty();
        Ok::<_, CoreError>(serde_json::json!({
            "target": "folder",
            "folder_id": folder_id,
            "reset": true,
            "removed_local_covers": removed_local,
            "undo_token": undo_token,
            "updated_at": now
        }))
    })
    .await??;
    Ok(Json(result))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MaterializeWorkCoverOutcome {
    Written,
    Removed,
    AlreadySynced,
    SkippedNoDir,
    NoSourceBytes,
}

/// 根据数据库当前作品主封面状态，将其同步落盘到作品独立目录的 `cover.jpg`（或显式还原时移除 `cover.*`）。
///
/// - 孤立单文件压缩包无独立作品目录时返回 `SkippedNoDir`（绝不拆包）；
/// - 优先从页指针读取原图高清字节，其次回退 `sync_covers/<hash>.webp` 与旧 `custom_cover_path`；
/// - 幂等：若磁盘 `cover.*` 的 `mtime_ms` 与 `local_cover_mtime` 已一致且非强制重写，返回 `AlreadySynced`。
pub fn materialize_work_local_cover_from_db(
    conn: &rusqlite::Connection,
    thumb_cache: &ThumbnailCache,
    archive_cache: &ArchiveMemoryCache,
    work_id: i64,
    force_overwrite: bool,
) -> CoreResult<MaterializeWorkCoverOutcome> {
    let Some(work_dir) = queries::get_work_cover_dir(conn, work_id)? else {
        return Ok(MaterializeWorkCoverOutcome::SkippedNoDir);
    };
    let info = queries::get_work_cover_info(conn, work_id)?;
    let has_custom = info.custom_cover_hash.is_some()
        || info.custom_cover_path.is_some()
        || (info.cover_source_chapter_rel.is_some()
            && info.cover_source_page_index.is_some_and(|p| p >= 0));

    if !has_custom {
        if info.custom_cover_updated_at > 0 {
            let removed = local_cover::remove_work_local_cover(&work_dir)?;
            if removed > 0 || info.local_cover_path.is_some() || info.local_cover_mtime != 0 {
                conn.execute(
                    "UPDATE works
                     SET local_cover_path = NULL, local_cover_mtime = 0
                     WHERE id = ?1 AND deleted_at IS NULL",
                    [work_id],
                )?;
                return Ok(MaterializeWorkCoverOutcome::Removed);
            }
        }
        return Ok(MaterializeWorkCoverOutcome::AlreadySynced);
    }

    if !force_overwrite && info.local_cover_mtime > 0 {
        if let Some(ref lp) = info.local_cover_path {
            let p = std::path::PathBuf::from(lp);
            if p.exists() && p.is_file() && local_cover::file_mtime_ms(&p) == info.local_cover_mtime
            {
                return Ok(MaterializeWorkCoverOutcome::AlreadySynced);
            }
        }
    }

    // 1) 优先从页指针读取原图高清字节
    let mut source_bytes: Option<Vec<u8>> = None;
    if let (Some(ch_rel), Some(page_idx)) = (
        info.cover_source_chapter_rel.as_deref(),
        info.cover_source_page_index.filter(|&p| p >= 0),
    ) {
        if let Ok(Some(ch_id)) = queries::find_chapter_id_by_rel_path(conn, work_id, ch_rel) {
            if let Ok(loc) = queries::get_chapter_disk_location(conn, ch_id) {
                if let Ok(pages) = probe_chapter_pages(&loc.abs_path, loc.source_type, archive_cache)
                {
                    if let Some(page) = pages.get(page_idx as usize) {
                        if let Ok((raw, _)) = read_page_bytes(
                            &loc.abs_path,
                            loc.source_type,
                            page.page_index,
                            &page.entry_name,
                            archive_cache,
                        ) {
                            if !raw.is_empty() {
                                source_bytes = Some(raw);
                            }
                        }
                    }
                }
            }
        }
    }

    // 2) 回退 sync_covers/<hash>.webp
    if source_bytes.is_none() {
        if let Some(ref hash) = info.custom_cover_hash {
            if let Ok(Some(bytes)) = crate::sync::load_sync_cover(thumb_cache, hash) {
                if !bytes.is_empty() {
                    source_bytes = Some(bytes);
                }
            }
        }
    }

    // 3) 回退历史 custom_cover_path
    if source_bytes.is_none() {
        if let Some(ref cp) = info.custom_cover_path {
            let p = std::path::PathBuf::from(cp);
            if p.exists() && p.is_file() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if !bytes.is_empty() {
                        source_bytes = Some(bytes);
                    }
                }
            }
        }
    }

    let Some(raw) = source_bytes else {
        return Ok(MaterializeWorkCoverOutcome::NoSourceBytes);
    };

    let (written_path, mtime_ms) = local_cover::write_work_local_cover(&work_dir, &raw)?;
    conn.execute(
        "UPDATE works
         SET local_cover_path = ?1, local_cover_mtime = ?2
         WHERE id = ?3 AND deleted_at IS NULL",
        rusqlite::params![written_path.display().to_string(), mtime_ms, work_id],
    )?;
    Ok(MaterializeWorkCoverOutcome::Written)
}

/// 根据数据库当前子文件夹自定义封面状态，将其同步落盘到 `<作者>/<作品目录>/cover.jpg`（或显式还原时移除 `cover.*`）。
pub fn materialize_folder_local_cover_from_db(
    conn: &rusqlite::Connection,
    thumb_cache: &ThumbnailCache,
    archive_cache: &ArchiveMemoryCache,
    folder_id: i64,
    force_overwrite: bool,
) -> CoreResult<MaterializeWorkCoverOutcome> {
    let Some(folder_dir) = queries::get_folder_cover_dir(conn, folder_id)? else {
        return Ok(MaterializeWorkCoverOutcome::SkippedNoDir);
    };
    let info = queries::get_folder_cover_info(conn, folder_id)?;
    let has_custom = info.custom_cover_hash.is_some()
        || info.custom_cover_path.is_some()
        || (info.cover_source_chapter_rel.is_some()
            && info.cover_source_page_index.is_some_and(|p| p >= 0));

    if !has_custom {
        if info.custom_cover_updated_at > 0 {
            let removed = local_cover::remove_work_local_cover(&folder_dir)?;
            if removed > 0 || info.local_cover_path.is_some() || info.local_cover_mtime != 0 {
                conn.execute(
                    "UPDATE chapter_folders
                     SET local_cover_path = NULL, local_cover_mtime = 0
                     WHERE id = ?1 AND deleted_at IS NULL",
                    [folder_id],
                )?;
                return Ok(MaterializeWorkCoverOutcome::Removed);
            }
        }
        return Ok(MaterializeWorkCoverOutcome::AlreadySynced);
    }

    if !force_overwrite && info.local_cover_mtime > 0 {
        if let Some(ref lp) = info.local_cover_path {
            let p = std::path::PathBuf::from(lp);
            if p.exists() && p.is_file() && local_cover::file_mtime_ms(&p) == info.local_cover_mtime
            {
                return Ok(MaterializeWorkCoverOutcome::AlreadySynced);
            }
        }
    }

    let mut source_bytes: Option<Vec<u8>> = None;
    if let (Some(ch_rel), Some(page_idx)) = (
        info.cover_source_chapter_rel.as_deref(),
        info.cover_source_page_index.filter(|&p| p >= 0),
    ) {
        if let Ok(Some(ch_id)) = queries::find_chapter_id_by_rel_path(conn, info.work_id, ch_rel) {
            if let Ok(loc) = queries::get_chapter_disk_location(conn, ch_id) {
                if let Ok(pages) = probe_chapter_pages(&loc.abs_path, loc.source_type, archive_cache)
                {
                    if let Some(page) = pages.get(page_idx as usize) {
                        if let Ok((raw, _)) = read_page_bytes(
                            &loc.abs_path,
                            loc.source_type,
                            page.page_index,
                            &page.entry_name,
                            archive_cache,
                        ) {
                            if !raw.is_empty() {
                                source_bytes = Some(raw);
                            }
                        }
                    }
                }
            }
        }
    }

    if source_bytes.is_none() {
        if let Some(ref hash) = info.custom_cover_hash {
            if let Ok(Some(bytes)) = crate::sync::load_sync_cover(thumb_cache, hash) {
                if !bytes.is_empty() {
                    source_bytes = Some(bytes);
                }
            }
        }
    }

    if source_bytes.is_none() {
        if let Some(ref cp) = info.custom_cover_path {
            let p = std::path::PathBuf::from(cp);
            if p.exists() && p.is_file() {
                if let Ok(bytes) = std::fs::read(&p) {
                    if !bytes.is_empty() {
                        source_bytes = Some(bytes);
                    }
                }
            }
        }
    }

    let Some(raw) = source_bytes else {
        return Ok(MaterializeWorkCoverOutcome::NoSourceBytes);
    };

    let (written_path, mtime_ms) = local_cover::write_work_local_cover(&folder_dir, &raw)?;
    conn.execute(
        "UPDATE chapter_folders
         SET local_cover_path = ?1, local_cover_mtime = ?2
         WHERE id = ?3 AND deleted_at IS NULL",
        rusqlite::params![written_path.display().to_string(), mtime_ms, folder_id],
    )?;
    Ok(MaterializeWorkCoverOutcome::Written)
}

#[derive(Debug, Serialize)]
pub struct MaterializeWorkCoversReport {
    pub total_custom_works: usize,
    pub written: usize,
    pub already_synced: usize,
    pub skipped_no_dir: usize,
    pub missing_source: usize,
    pub failed: usize,
    pub failures: Vec<String>,
}

/// 将尚未落盘的作品自定义主封面静默写回各自作品目录的 `cover.jpg`（幂等，已一致直接跳过，孤立单包绝不拆包）。
pub fn materialize_pending_work_covers(state: &AppState) -> CoreResult<MaterializeWorkCoversReport> {
    let conn = state.db.get_conn()?;
    let mut stmt = conn.prepare(
        "SELECT id, COALESCE(NULLIF(TRIM(translated_title), ''), original_title)
         FROM works
         WHERE deleted_at IS NULL
           AND (
                custom_cover_hash IS NOT NULL
                OR custom_cover_path IS NOT NULL
                OR (cover_source_chapter_rel IS NOT NULL AND cover_source_page_index >= 0)
           )
         ORDER BY id ASC",
    )?;
    let work_rows: Vec<(i64, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;

    let mut report = MaterializeWorkCoversReport {
        total_custom_works: work_rows.len(),
        written: 0,
        already_synced: 0,
        skipped_no_dir: 0,
        missing_source: 0,
        failed: 0,
        failures: Vec::new(),
    };

    for (work_id, title) in work_rows {
        match materialize_work_local_cover_from_db(
            &conn,
            &state.thumb_cache,
            &state.archive_cache,
            work_id,
            false,
        ) {
            Ok(MaterializeWorkCoverOutcome::Written | MaterializeWorkCoverOutcome::Removed) => {
                report.written += 1;
            }
            Ok(MaterializeWorkCoverOutcome::AlreadySynced) => {
                report.already_synced += 1;
            }
            Ok(MaterializeWorkCoverOutcome::SkippedNoDir) => {
                report.skipped_no_dir += 1;
            }
            Ok(MaterializeWorkCoverOutcome::NoSourceBytes) => {
                report.missing_source += 1;
            }
            Err(err) => {
                report.failed += 1;
                if report.failures.len() < 20 {
                    report.failures.push(format!("{title}: {err}"));
                }
            }
        }
    }
    Ok(report)
}

/// 将全库已设置的存量自定义作品主封面一次性写回各自作品目录的 `cover.jpg`（孤立单文件压缩包自动跳过、绝不拆包）。
pub async fn materialize_work_covers_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<MaterializeWorkCoversReport>> {
    let st = Arc::clone(&state);
    let report = tokio::task::spawn_blocking(move || materialize_pending_work_covers(&st))
        .await??;

    Ok(Json(report))
}

pub async fn get_chapter_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Response> {
    let st = Arc::clone(&state);
    let bytes = tokio::task::spawn_blocking(move || load_chapter_cover_webp(&st, chapter_id))
        .await??;

    Ok(image_response(bytes, "image/webp", "public, max-age=3600"))
}

struct PreparedChapterDownload {
    bytes: Vec<u8>,
    content_type: &'static str,
    download_filename: String,
    rel_path: String,
    source_type: &'static str,
}

fn percent_encode_utf8(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/');
        if is_unreserved {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn archive_content_type(source_type: SourceType, path: &std::path::Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match (source_type, ext.as_deref()) {
        (SourceType::Dir, _) => "application/vnd.comicbook+zip",
        (SourceType::Zip, Some("cbz")) => "application/vnd.comicbook+zip",
        (SourceType::Zip, _) => "application/zip",
        (SourceType::Rar, _) => "application/vnd.comicbook-rar",
        (SourceType::SevenZ, _) => "application/x-7z-compressed",
        (SourceType::Tar, _) => "application/x-tar",
        (SourceType::Pdf, _) => "application/pdf",
        (SourceType::Epub, _) => "application/epub+zip",
    }
}

fn pack_directory_to_cbz_bytes(
    dir_path: &std::path::Path,
    pages: &[PageMeta],
    cache: &ArchiveMemoryCache,
) -> CoreResult<Vec<u8>> {
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    if pages.is_empty() {
        return Err(CoreError::NotFound("目录篇目内没有可打包的图片页".to_string()));
    }
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = zip::ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (idx, page) in pages.iter().enumerate() {
            let (raw, _) = read_page_bytes(dir_path, SourceType::Dir, page.page_index, &page.entry_name, cache)?;
            let ext = std::path::Path::new(&page.entry_name)
                .extension()
                .and_then(|e| e.to_str())
                .filter(|s| !s.is_empty() && s.len() <= 8)
                .unwrap_or("jpg");
            let entry_name = format!("{:04}.{}", idx + 1, ext.to_ascii_lowercase());
            writer
                .start_file(entry_name, opts)
                .map_err(|e| CoreError::Archive(format!("打包 CBZ 条目失败: {e}")))?;
            writer.write_all(&raw)?;
        }
        writer
            .finish()
            .map_err(|e| CoreError::Archive(format!("完成 CBZ 归档失败: {e}")))?;
    }
    Ok(cursor.into_inner())
}

fn prepare_chapter_download(
    state: &AppState,
    chapter_id: i64,
) -> CoreResult<PreparedChapterDownload> {
    let loc = {
        let conn = state.db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };
    let root_canon = std::fs::canonicalize(&loc.root_path).map_err(|e| {
        CoreError::NotFound(format!("书库根目录不可访问: {} ({e})", loc.root_path.display()))
    })?;
    let abs_canon = std::fs::canonicalize(&loc.abs_path).map_err(|e| {
        CoreError::NotFound(format!("篇目文件不存在或不可访问: {} ({e})", loc.abs_path.display()))
    })?;
    if !abs_canon.starts_with(&root_canon) {
        return Err(CoreError::InvalidInput(
            "篇目路径超出已注册书库根目录范围".to_string(),
        ));
    }

    let norm_rel = loc.rel_path.replace('\\', "/").trim_matches('/').to_string();
    if loc.source_type == SourceType::Dir {
        let pages = ensure_chapter_pages(state, chapter_id)?;
        let bytes = pack_directory_to_cbz_bytes(&abs_canon, &pages, &state.archive_cache)?;
        let base_name = abs_canon
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("chapter");
        let filename = if base_name.to_ascii_lowercase().ends_with(".cbz") {
            base_name.to_string()
        } else {
            format!("{base_name}.cbz")
        };
        let target_rel = if norm_rel.to_ascii_lowercase().ends_with(".cbz") {
            norm_rel
        } else {
            format!("{norm_rel}.cbz")
        };
        return Ok(PreparedChapterDownload {
            bytes,
            content_type: "application/vnd.comicbook+zip",
            download_filename: filename,
            rel_path: target_rel,
            source_type: "cbz",
        });
    }

    if !abs_canon.is_file() {
        return Err(CoreError::NotFound(format!(
            "篇目文件不存在: {}",
            abs_canon.display()
        )));
    }
    let bytes = std::fs::read(&abs_canon)?;
    let filename = abs_canon
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("chapter.cbz")
        .to_string();
    let content_type = archive_content_type(loc.source_type, &abs_canon);
    Ok(PreparedChapterDownload {
        bytes,
        content_type,
        download_filename: filename,
        rel_path: norm_rel,
        source_type: loc.source_type.as_str(),
    })
}

/// 局域网直传原始篇目压缩包（若为松散图片目录则按自然页序无压缩打包为 `.cbz`），
/// 供手机端「下载并保存到本地藏库」保留原画质与相同 `rel_path`。
pub async fn download_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Response> {
    let st = Arc::clone(&state);
    let prepared = tokio::task::spawn_blocking(move || prepare_chapter_download(&st, chapter_id))
        .await??;

    let content_len = prepared.bytes.len();
    let mut resp = (StatusCode::OK, prepared.bytes).into_response();
    let headers = resp.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(prepared.content_type),
    );
    if let Ok(len_val) = HeaderValue::from_str(&content_len.to_string()) {
        headers.insert(header::CONTENT_LENGTH, len_val);
    }
    let encoded_name = percent_encode_utf8(&prepared.download_filename);
    let disposition = format!("attachment; filename=\"chapter\"; filename*=UTF-8''{encoded_name}");
    if let Ok(disp_val) = HeaderValue::from_str(&disposition) {
        headers.insert(header::CONTENT_DISPOSITION, disp_val);
    }
    let encoded_rel = percent_encode_utf8(&prepared.rel_path);
    if let Ok(rel_val) = HeaderValue::from_str(&encoded_rel) {
        headers.insert(
            header::HeaderName::from_static("x-mienna-rel-path"),
            rel_val,
        );
    }
    headers.insert(
        header::HeaderName::from_static("x-mienna-source-type"),
        HeaderValue::from_static(prepared.source_type),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    Ok(resp)
}

fn load_chapter_page_cover_webp(
    state: &AppState,
    chapter_id: i64,
    page_index: usize,
) -> CoreResult<Vec<u8>> {
    let loc = {
        let conn = state.db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };
    let hash_tag = loc
        .content_hash
        .as_deref()
        .map(|h| &h[..h.len().min(12)])
        .unwrap_or("nohash");
    let cache_key = if page_index == 0 {
        format!("ch_{chapter_id}_{}_{hash_tag}", loc.file_mtime)
    } else {
        format!("ch_{chapter_id}_{}_{hash_tag}_p{page_index}", loc.file_mtime)
    };
    let cache_path = state.thumb_cache.cover_cache_path(&cache_key);

    state
        .thumb_cache
        .get_or_generate(&cache_path, 380, 570, || {
            let pages = ensure_chapter_pages(state, chapter_id)?;
            let target = pages
                .get(page_index)
                .or_else(|| pages.first())
                .ok_or_else(|| CoreError::NotFound(format!("篇目 id={chapter_id} 内没有图片页")))?;
            let (raw, _) = read_page_bytes(
                &loc.abs_path,
                loc.source_type,
                target.page_index,
                &target.entry_name,
                &state.archive_cache,
            )?;
            Ok(raw)
        })
}

fn load_chapter_cover_webp(state: &AppState, chapter_id: i64) -> CoreResult<Vec<u8>> {
    let ch_info = {
        let conn = state.db.get_conn()?;
        queries::get_chapter_cover_info(&conn, chapter_id)?
    };

    // 1) 跨端同步或本机落盘的自定义封面哈希（sync_covers/<hash>.webp）
    if let Some(ref hash) = ch_info.custom_cover_hash {
        if let Ok(Some(bytes)) = crate::sync::load_sync_cover(&state.thumb_cache, hash) {
            if !bytes.is_empty() {
                return Ok(bytes);
            }
        }
    }

    // 2) 零字节页指针（直接提取本地篇目对应页）
    if let Some(page_idx) = ch_info.cover_source_page_index.filter(|&p| p >= 0) {
        if let Ok(webp) = load_chapter_page_cover_webp(state, chapter_id, page_idx as usize) {
            if !webp.is_empty() {
                return Ok(webp);
            }
        }
    }

    // 3) 本机自定义封面路径
    if let Some(ref custom) = ch_info.custom_cover_path {
        let p = std::path::PathBuf::from(custom);
        if p.exists() {
            if let Ok(bytes) = std::fs::read(&p) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }
    }

    // 4) 兼容旧版 ch_{id}_custom 文件（仅在无更新同步元数据时）
    if ch_info.custom_cover_hash.is_none() && ch_info.cover_source_page_index.is_none() {
        let custom_ch_cover = state
            .thumb_cache
            .cover_cache_path(&format!("ch_{chapter_id}_custom"));
        if custom_ch_cover.exists() {
            if let Ok(bytes) = std::fs::read(&custom_ch_cover) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }
    }

    // 5) 默认第 1 页
    load_chapter_page_cover_webp(state, chapter_id, 0)
}

fn image_response(bytes: Vec<u8>, content_type: &'static str, cache_control: &'static str) -> Response {
    let mut resp = (StatusCode::OK, bytes).into_response();
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    resp
}

#[cfg(test)]
mod tests {
    use super::{
        archive_content_type, compute_adjusted_progress_after_deletion,
        pack_directory_to_cbz_bytes, percent_encode_utf8,
    };
    use crate::archive::{cache::ArchiveMemoryCache, PageMeta, SourceType};

    #[test]
    fn percent_encode_and_archive_content_type_work() {
        assert_eq!(
            percent_encode_utf8("Nyuu Koubou/测试 01.cbz"),
            "Nyuu%20Koubou/%E6%B5%8B%E8%AF%95%2001.cbz"
        );
        assert_eq!(
            archive_content_type(SourceType::Zip, std::path::Path::new("a.cbz")),
            "application/vnd.comicbook+zip"
        );
        assert_eq!(
            archive_content_type(SourceType::Pdf, std::path::Path::new("a.pdf")),
            "application/pdf"
        );
    }

    #[test]
    fn pack_directory_to_cbz_produces_valid_stored_archive() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("01.jpg"), b"\xFF\xD8\xFF\xE0page1").expect("write p1");
        std::fs::write(dir.path().join("02.png"), b"\x89PNGpage2").expect("write p2");
        let pages = vec![
            PageMeta {
                page_index: 0,
                entry_name: "01.jpg".to_string(),
                width: 10,
                height: 10,
            },
            PageMeta {
                page_index: 1,
                entry_name: "02.png".to_string(),
                width: 10,
                height: 10,
            },
        ];
        let cache = ArchiveMemoryCache::new(4);
        let cbz = pack_directory_to_cbz_bytes(dir.path(), &pages, &cache).expect("pack cbz");
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(cbz)).expect("open zip");
        assert_eq!(archive.len(), 2);
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut archive.by_name("0001.jpg").expect("0001"), &mut buf)
            .expect("read");
        assert_eq!(buf, b"\xFF\xD8\xFF\xE0page1");
        buf.clear();
        std::io::Read::read_to_end(&mut archive.by_name("0002.png").expect("0002"), &mut buf)
            .expect("read");
        assert_eq!(buf, b"\x89PNGpage2");
    }

    #[test]
    fn delete_pages_adjusts_read_page_and_cover_source_index() {
        // 20 页看到第 10 页（idx=9），删除前 3 页（0,1,2），剩余 17 页：进度应精确回退至 idx=6，封面源页 idx=5 应前移至 2
        let (rp, cp) = compute_adjusted_progress_after_deletion(9, false, Some(5), &[0, 1, 2], 17);
        assert_eq!(rp, 6);
        assert_eq!(cp, Some(2));

        // 删除当前页之后的页（12,15），未读进度 idx=9 与封面源页 idx=4 均不动
        let (rp2, cp2) = compute_adjusted_progress_after_deletion(9, false, Some(4), &[12, 15], 18);
        assert_eq!(rp2, 9);
        assert_eq!(cp2, Some(4));

        // 删除的正好是封面源页（idx=4），封面源页应清空为 None
        let (rp3, cp3) = compute_adjusted_progress_after_deletion(9, false, Some(4), &[2, 4], 18);
        assert_eq!(rp3, 7);
        assert_eq!(cp3, None);

        // 已读篇目删页后始终保持新末页（new_count - 1）
        let (rp4, cp4) = compute_adjusted_progress_after_deletion(19, true, Some(0), &[1, 2], 18);
        assert_eq!(rp4, 17);
        assert_eq!(cp4, Some(0));
    }
}
