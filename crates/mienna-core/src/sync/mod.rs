pub mod relay;

use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    archive::cache::{encode_thumbnail_webp, ThumbnailCache},
    error::{CoreError, CoreResult},
    lan::upsert_sync_client,
    new_sync_uid, now_unix_ms,
};

// ============================================================
// 内容寻址自定义封面（SHA-256 去重）
// ============================================================

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn store_sync_cover(thumb_cache: &ThumbnailCache, raw_bytes: &[u8]) -> CoreResult<String> {
    if raw_bytes.is_empty() {
        return Err(CoreError::InvalidInput("自定义封面内容为空".to_string()));
    }
    let webp = if raw_bytes.len() >= 12 && &raw_bytes[0..4] == b"RIFF" && &raw_bytes[8..12] == b"WEBP"
    {
        raw_bytes.to_vec()
    } else {
        encode_thumbnail_webp(raw_bytes, 480, 720).unwrap_or_else(|_| raw_bytes.to_vec())
    };
    let hash = sha256_hex(&webp);
    let path = thumb_cache.sync_cover_path(&hash);
    if !path.exists() {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, &webp)?;
    }
    Ok(hash)
}

pub fn load_sync_cover(thumb_cache: &ThumbnailCache, hash: &str) -> CoreResult<Option<Vec<u8>>> {
    let clean: String = hash.chars().filter(|c| c.is_ascii_hexdigit()).collect();
    if clean.len() < 16 {
        return Ok(None);
    }
    let path = thumb_cache.sync_cover_path(&clean);
    if !path.exists() {
        return Ok(None);
    }
    Ok(Some(std::fs::read(path)?))
}

// ============================================================
// Sync Protocol v2 数据模型（完全向后兼容 v1）
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkSyncRecord {
    pub sync_uid: String,
    pub rel_path: String,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub favorite: bool,
    pub rating: Option<f64>,
    #[serde(default)]
    pub notes: String,
    pub reading_mode: String,
    pub spread_offset: i64,
    #[serde(default)]
    pub hidden_at: Option<i64>,
    #[serde(default)]
    pub hidden_updated_at: i64,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub custom_cover_updated_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChapterSyncRecord {
    pub sync_uid: String,
    pub work_sync_uid: String,
    pub rel_path: String,
    pub content_hash: Option<String>,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub page_count: i64,
    pub read_page: i64,
    pub is_read: bool,
    #[serde(default)]
    pub bookmark: bool,
    #[serde(default)]
    pub bookmark_updated_at: i64,
    pub last_read_at: Option<i64>,
    #[serde(default)]
    pub marked_read_at: Option<i64>,
    #[serde(default)]
    pub last_opened_at: Option<i64>,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub custom_cover_updated_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

/// 篇目级标记（好本子 / 标记清单），携带 `deleted_at` 墓碑支持跨端取消同步。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarkSyncRecord {
    pub chapter_sync_uid: Option<String>,
    pub rel_path: Option<String>,
    /// `"good_doujin"` | `"flag"`
    pub list_type: String,
    pub marked_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

/// 书架分类 / 自定义合集定义（Categories ↔ Collections）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollectionSyncRecord {
    pub sync_uid: Option<String>,
    pub name: String,
    pub sort_order: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

/// 作品与分类的归属关系（带 `deleted_at` 墓碑）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollectionItemSyncRecord {
    pub collection_sync_uid: Option<String>,
    pub collection_name: Option<String>,
    pub work_sync_uid: Option<String>,
    pub work_rel_path: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

/// 分设备阅读时长 CRDT 累加桶（每个 `(chapter, client_id)` 独立取 max，总时长 = 求和）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DurationBucketSyncRecord {
    pub chapter_sync_uid: Option<String>,
    pub rel_path: Option<String>,
    pub client_id: String,
    pub duration_ms: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnmatchedSyncItem {
    pub kind: String,
    pub rel_path: Option<String>,
    pub sync_uid: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncChangesResponse {
    pub server_time: i64,
    pub works: Vec<WorkSyncRecord>,
    pub chapters: Vec<ChapterSyncRecord>,
    #[serde(default)]
    pub marks: Vec<MarkSyncRecord>,
    #[serde(default)]
    pub collections: Vec<CollectionSyncRecord>,
    #[serde(default)]
    pub collection_items: Vec<CollectionItemSyncRecord>,
    #[serde(default)]
    pub durations: Vec<DurationBucketSyncRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IncomingWorkSync {
    pub sync_uid: Option<String>,
    pub rel_path: Option<String>,
    pub translated_title: Option<String>,
    pub favorite: Option<bool>,
    pub rating: Option<f64>,
    #[serde(default)]
    pub notes: Option<String>,
    pub reading_mode: Option<String>,
    pub spread_offset: Option<i64>,
    #[serde(default)]
    pub hidden_at: Option<i64>,
    #[serde(default)]
    pub hidden_updated_at: Option<i64>,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub custom_cover_updated_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IncomingChapterSync {
    pub sync_uid: Option<String>,
    pub content_hash: Option<String>,
    pub rel_path: Option<String>,
    pub translated_title: Option<String>,
    pub read_page: Option<i64>,
    pub is_read: Option<bool>,
    #[serde(default)]
    pub bookmark: Option<bool>,
    #[serde(default)]
    pub bookmark_updated_at: Option<i64>,
    pub last_read_at: Option<i64>,
    #[serde(default)]
    pub marked_read_at: Option<i64>,
    #[serde(default)]
    pub last_opened_at: Option<i64>,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub custom_cover_updated_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncMergeRequest {
    pub client_id: String,
    #[serde(default = "default_client_name")]
    pub device_name: String,
    #[serde(default)]
    pub since: i64,
    #[serde(default)]
    pub works: Vec<IncomingWorkSync>,
    #[serde(default)]
    pub chapters: Vec<IncomingChapterSync>,
    #[serde(default)]
    pub marks: Vec<MarkSyncRecord>,
    #[serde(default)]
    pub collections: Vec<CollectionSyncRecord>,
    #[serde(default)]
    pub collection_items: Vec<CollectionItemSyncRecord>,
    #[serde(default)]
    pub durations: Vec<DurationBucketSyncRecord>,
}

fn default_client_name() -> String {
    "Mihon Client".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncMergeResponse {
    pub server_time: i64,
    pub applied_works: usize,
    pub applied_chapters: usize,
    #[serde(default)]
    pub applied_marks: usize,
    #[serde(default)]
    pub applied_collections: usize,
    #[serde(default)]
    pub applied_durations: usize,
    pub unmatched_works: usize,
    pub unmatched_chapters: usize,
    #[serde(default)]
    pub unmatched_details: Vec<UnmatchedSyncItem>,
    pub server_works: Vec<WorkSyncRecord>,
    pub server_chapters: Vec<ChapterSyncRecord>,
    #[serde(default)]
    pub server_marks: Vec<MarkSyncRecord>,
    #[serde(default)]
    pub server_collections: Vec<CollectionSyncRecord>,
    #[serde(default)]
    pub server_collection_items: Vec<CollectionItemSyncRecord>,
    #[serde(default)]
    pub server_durations: Vec<DurationBucketSyncRecord>,
}

pub fn normalize_rel_path(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_matches('/')
        .to_string()
}

/// 增量拉取自 `since`（Unix ms）之后发生变更的全部作品、篇目、标记、分类与阅读时长快照。
pub fn get_sync_changes(conn: &Connection, since: i64) -> CoreResult<SyncChangesResponse> {
    let server_time = now_unix_ms();

    let mut w_stmt = conn.prepare(
        "SELECT sync_uid, rel_path, original_title, translated_title,
                favorite, rating, notes, reading_mode, spread_offset,
                hidden_at, hidden_updated_at, custom_cover_hash, custom_cover_updated_at,
                updated_at, deleted_at
         FROM works
         WHERE updated_at > ?1
         ORDER BY updated_at ASC",
    )?;
    let works = w_stmt
        .query_map([since], |r| {
            Ok(WorkSyncRecord {
                sync_uid: r.get(0)?,
                rel_path: r.get(1)?,
                original_title: r.get(2)?,
                translated_title: r.get(3)?,
                favorite: r.get::<_, i64>(4)? != 0,
                rating: r.get(5)?,
                notes: r.get(6)?,
                reading_mode: r.get(7)?,
                spread_offset: r.get(8)?,
                hidden_at: r.get(9)?,
                hidden_updated_at: r.get(10)?,
                custom_cover_hash: r.get(11)?,
                custom_cover_updated_at: r.get(12)?,
                updated_at: r.get(13)?,
                deleted_at: r.get(14)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut c_stmt = conn.prepare(
        "SELECT c.sync_uid, w.sync_uid, c.rel_path, c.content_hash,
                c.original_title, c.translated_title, c.page_count,
                c.read_page, c.is_read, c.bookmark, c.bookmark_updated_at,
                c.last_read_at, c.marked_read_at, c.last_opened_at,
                c.custom_cover_hash, c.custom_cover_updated_at,
                c.updated_at, c.deleted_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.updated_at > ?1
         ORDER BY c.updated_at ASC",
    )?;
    let chapters = c_stmt
        .query_map([since], |r| {
            Ok(ChapterSyncRecord {
                sync_uid: r.get(0)?,
                work_sync_uid: r.get(1)?,
                rel_path: r.get(2)?,
                content_hash: r.get(3)?,
                original_title: r.get(4)?,
                translated_title: r.get(5)?,
                page_count: r.get(6)?,
                read_page: r.get(7)?,
                is_read: r.get::<_, i64>(8)? != 0,
                bookmark: r.get::<_, i64>(9)? != 0,
                bookmark_updated_at: r.get(10)?,
                last_read_at: r.get(11)?,
                marked_read_at: r.get(12)?,
                last_opened_at: r.get(13)?,
                custom_cover_hash: r.get(14)?,
                custom_cover_updated_at: r.get(15)?,
                updated_at: r.get(16)?,
                deleted_at: r.get(17)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 好本子 + 标记墓碑
    let mut marks = Vec::new();
    for (table, list_type) in [("good_doujins", "good_doujin"), ("chapter_flags", "flag")] {
        let sql = format!(
            "SELECT c.sync_uid, c.rel_path, m.marked_at, m.deleted_at, m.updated_at
             FROM {table} m
             JOIN chapters c ON c.id = m.chapter_id
             WHERE m.updated_at > ?1 AND c.deleted_at IS NULL
             ORDER BY m.updated_at ASC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map([since], |r| {
                Ok(MarkSyncRecord {
                    chapter_sync_uid: Some(r.get::<_, String>(0)?),
                    rel_path: Some(r.get::<_, String>(1)?),
                    list_type: list_type.to_string(),
                    marked_at: r.get(2)?,
                    deleted_at: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        marks.extend(rows);
    }

    // 分类/合集与作品归属
    let mut col_stmt = conn.prepare(
        "SELECT sync_uid, name, sort_order, deleted_at, updated_at
         FROM collections
         WHERE updated_at > ?1
         ORDER BY sort_order ASC, id ASC",
    )?;
    let collections = col_stmt
        .query_map([since], |r| {
            Ok(CollectionSyncRecord {
                sync_uid: Some(r.get::<_, String>(0)?),
                name: r.get(1)?,
                sort_order: r.get(2)?,
                deleted_at: r.get(3)?,
                updated_at: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut ci_stmt = conn.prepare(
        "SELECT col.sync_uid, col.name, w.sync_uid, w.rel_path, ci.deleted_at, ci.updated_at
         FROM collection_items ci
         JOIN collections col ON col.id = ci.collection_id
         JOIN works w ON w.id = ci.work_id
         WHERE ci.updated_at > ?1 AND w.deleted_at IS NULL
         ORDER BY ci.updated_at ASC",
    )?;
    let collection_items = ci_stmt
        .query_map([since], |r| {
            Ok(CollectionItemSyncRecord {
                collection_sync_uid: Some(r.get::<_, String>(0)?),
                collection_name: Some(r.get::<_, String>(1)?),
                work_sync_uid: Some(r.get::<_, String>(2)?),
                work_rel_path: Some(r.get::<_, String>(3)?),
                deleted_at: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 分设备阅读时长累加桶
    let mut dur_stmt = conn.prepare(
        "SELECT c.sync_uid, c.rel_path, b.client_id, b.duration_ms, b.updated_at
         FROM reading_duration_buckets b
         JOIN chapters c ON c.id = b.chapter_id
         WHERE b.updated_at > ?1 AND c.deleted_at IS NULL
         ORDER BY b.updated_at ASC",
    )?;
    let durations = dur_stmt
        .query_map([since], |r| {
            Ok(DurationBucketSyncRecord {
                chapter_sync_uid: Some(r.get::<_, String>(0)?),
                rel_path: Some(r.get::<_, String>(1)?),
                client_id: r.get(2)?,
                duration_ms: r.get(3)?,
                updated_at: r.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(SyncChangesResponse {
        server_time,
        works,
        chapters,
        marks,
        collections,
        collection_items,
        durations,
    })
}

pub(crate) fn find_local_work_id(
    conn: &Connection,
    sync_uid: Option<&str>,
    rel_path: Option<&str>,
) -> CoreResult<Option<i64>> {
    if let Some(uid) = sync_uid.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM works WHERE sync_uid = ?1 AND deleted_at IS NULL",
                [uid],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    if let Some(rel) = rel_path.map(normalize_rel_path).filter(|s| !s.is_empty()) {
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM works WHERE rel_path = ?1 AND deleted_at IS NULL LIMIT 1",
                [&rel],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

pub(crate) fn find_local_chapter_id(
    conn: &Connection,
    sync_uid: Option<&str>,
    content_hash: Option<&str>,
    rel_path: Option<&str>,
) -> CoreResult<Option<(i64, i64)>> {
    if let Some(uid) = sync_uid.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(pair) = conn
            .query_row(
                "SELECT id, work_id FROM chapters WHERE sync_uid = ?1 AND deleted_at IS NULL",
                [uid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        {
            return Ok(Some(pair));
        }
    }
    if let Some(hash) = content_hash.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(pair) = conn
            .query_row(
                "SELECT id, work_id FROM chapters WHERE content_hash = ?1 AND deleted_at IS NULL LIMIT 1",
                [hash],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        {
            return Ok(Some(pair));
        }
    }
    if let Some(rel) = rel_path.map(normalize_rel_path).filter(|s| !s.is_empty()) {
        if let Some(pair) = conn
            .query_row(
                "SELECT id, work_id FROM chapters WHERE rel_path = ?1 AND deleted_at IS NULL LIMIT 1",
                [&rel],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        {
            return Ok(Some(pair));
        }
    }
    Ok(None)
}

/// 手机 ↔ 电脑增量双向同步合并（单事务确定性冲突消解 + 清晰未匹配路径报告）。
pub fn merge_sync_changes(
    conn: &mut Connection,
    req: &SyncMergeRequest,
) -> CoreResult<SyncMergeResponse> {
    let now = now_unix_ms();
    let mut applied_works = 0usize;
    let mut applied_chapters = 0usize;
    let mut applied_marks = 0usize;
    let mut applied_collections = 0usize;
    let mut applied_durations = 0usize;
    let mut unmatched_works = 0usize;
    let mut unmatched_chapters = 0usize;
    let mut unmatched_details: Vec<UnmatchedSyncItem> = Vec::new();

    let tx = conn.transaction()?;

    // 1) 合并作品级状态（收藏、评分、译名、备注、阅读偏好、隐藏、自定义封面哈希）
    for inc in &req.works {
        let Some(work_id) =
            find_local_work_id(&tx, inc.sync_uid.as_deref(), inc.rel_path.as_deref())?
        else {
            unmatched_works += 1;
            unmatched_details.push(UnmatchedSyncItem {
                kind: "work".to_string(),
                rel_path: inc.rel_path.clone(),
                sync_uid: inc.sync_uid.clone(),
                reason: "本机书库未找到对应相对路径或 sync_uid 的作品".to_string(),
            });
            continue;
        };

        let (
            local_trans,
            local_fav,
            local_rating,
            local_notes,
            local_mode,
            local_offset,
            local_hidden_at,
            local_hidden_updated,
            local_cover_hash,
            local_cover_updated,
            local_updated,
        ): (
            Option<String>,
            bool,
            Option<f64>,
            String,
            String,
            i64,
            Option<i64>,
            i64,
            Option<String>,
            i64,
            i64,
        ) = tx.query_row(
            "SELECT translated_title, favorite, rating, notes, reading_mode, spread_offset,
                    hidden_at, hidden_updated_at, custom_cover_hash, custom_cover_updated_at, updated_at
             FROM works WHERE id = ?1",
            [work_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get::<_, i64>(1)? != 0,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                ))
            },
        )?;

        let remote_newer = inc.updated_at > local_updated;
        let mut changed = false;

        let merged_trans = match (
            local_trans.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            inc.translated_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            (None, Some(rt)) => {
                changed = true;
                Some(rt.to_string())
            }
            (Some(lt), Some(rt)) if remote_newer && lt != rt => {
                changed = true;
                Some(rt.to_string())
            }
            _ => local_trans,
        };

        let merged_fav = match inc.favorite {
            Some(rf) if remote_newer && rf != local_fav => {
                changed = true;
                rf
            }
            _ => local_fav,
        };

        let merged_rating = match inc.rating {
            Some(rr) if (0.5..=5.0).contains(&rr) && (local_rating.is_none() || remote_newer) => {
                let snapped = (rr * 2.0).round() / 2.0;
                if local_rating != Some(snapped) {
                    changed = true;
                }
                Some(snapped)
            }
            _ => local_rating,
        };

        let merged_notes = match inc.notes.as_deref().map(str::trim) {
            Some(rn) if !rn.is_empty() && (local_notes.trim().is_empty() || remote_newer) => {
                if rn != local_notes {
                    changed = true;
                }
                rn.to_string()
            }
            Some("") if remote_newer && !local_notes.is_empty() => {
                changed = true;
                String::new()
            }
            _ => local_notes,
        };

        let merged_mode = match inc.reading_mode.as_deref() {
            Some(m)
                if remote_newer
                    && matches!(m, "smart_spread" | "single" | "webtoon")
                    && m != local_mode =>
            {
                changed = true;
                m.to_string()
            }
            _ => local_mode,
        };

        let merged_offset = match inc.spread_offset {
            Some(o) if remote_newer => {
                let clamped = if o <= 0 { 0 } else { 1 };
                if clamped != local_offset {
                    changed = true;
                }
                clamped
            }
            _ => local_offset,
        };

        let (merged_hidden_at, merged_hidden_updated) = match inc.hidden_updated_at {
            Some(rts) if rts > local_hidden_updated && inc.hidden_at != local_hidden_at => {
                changed = true;
                (inc.hidden_at, rts)
            }
            _ => (local_hidden_at, local_hidden_updated),
        };

        let (merged_cover_hash, merged_cover_updated) = match (
            inc.custom_cover_hash
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            inc.custom_cover_updated_at.unwrap_or(0),
        ) {
            (Some(rh), rts)
                if rts > local_cover_updated && local_cover_hash.as_deref() != Some(rh) =>
            {
                changed = true;
                (Some(rh.to_string()), rts)
            }
            _ => (local_cover_hash, local_cover_updated),
        };

        if changed {
            let new_ts = local_updated.max(inc.updated_at).max(now);
            tx.execute(
                "UPDATE works
                 SET translated_title = ?1,
                     favorite = ?2,
                     rating = ?3,
                     notes = ?4,
                     reading_mode = ?5,
                     spread_offset = ?6,
                     hidden_at = ?7,
                     hidden_updated_at = ?8,
                     custom_cover_hash = ?9,
                     custom_cover_updated_at = ?10,
                     updated_at = ?11
                 WHERE id = ?12",
                params![
                    merged_trans,
                    i64::from(merged_fav),
                    merged_rating,
                    merged_notes,
                    merged_mode,
                    merged_offset,
                    merged_hidden_at,
                    merged_hidden_updated,
                    merged_cover_hash,
                    merged_cover_updated,
                    new_ts,
                    work_id
                ],
            )?;
            applied_works += 1;
        }
    }

    // 2) 合并篇目级进度、译名、书签、时间戳与自定义封面哈希
    for inc in &req.chapters {
        let Some((chapter_id, _work_id)) = find_local_chapter_id(
            &tx,
            inc.sync_uid.as_deref(),
            inc.content_hash.as_deref(),
            inc.rel_path.as_deref(),
        )?
        else {
            unmatched_chapters += 1;
            unmatched_details.push(UnmatchedSyncItem {
                kind: "chapter".to_string(),
                rel_path: inc.rel_path.clone(),
                sync_uid: inc.sync_uid.clone(),
                reason: "本机书库未找到对应相对路径、content_hash 或 sync_uid 的篇目".to_string(),
            });
            continue;
        };

        let (
            local_trans,
            local_read_page,
            local_is_read,
            local_bookmark,
            local_bookmark_updated,
            local_last_read,
            local_marked_read,
            local_last_opened,
            local_cover_hash,
            local_cover_updated,
            local_updated,
        ): (
            Option<String>,
            i64,
            bool,
            bool,
            i64,
            Option<i64>,
            Option<i64>,
            Option<i64>,
            Option<String>,
            i64,
            i64,
        ) = tx.query_row(
            "SELECT translated_title, read_page, is_read, bookmark, bookmark_updated_at,
                    last_read_at, marked_read_at, last_opened_at,
                    custom_cover_hash, custom_cover_updated_at, updated_at
             FROM chapters WHERE id = ?1",
            [chapter_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)? != 0,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                ))
            },
        )?;

        let remote_newer = inc.updated_at > local_updated;
        let mut changed = false;

        let merged_trans = match (
            local_trans.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            inc.translated_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            (None, Some(rt)) => {
                changed = true;
                Some(rt.to_string())
            }
            (Some(lt), Some(rt)) if remote_newer && lt != rt => {
                changed = true;
                Some(rt.to_string())
            }
            _ => local_trans,
        };

        let local_lra = local_last_read.unwrap_or(0);
        let remote_lra = inc.last_read_at.unwrap_or(0);
        let merged_last_read = match (local_last_read, inc.last_read_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let merged_marked_read = match (local_marked_read, inc.marked_read_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let merged_last_opened = match (local_last_opened, inc.last_opened_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };

        let mut merged_read_page = local_read_page;
        if let Some(rp) = inc.read_page.map(|p| p.max(0)) {
            if (remote_lra > local_lra || (remote_lra == local_lra && rp > local_read_page))
                && rp != local_read_page
            {
                merged_read_page = rp;
                changed = true;
            }
        }

        let mut merged_is_read = local_is_read;
        if let Some(rir) = inc.is_read {
            if rir && !local_is_read {
                merged_is_read = true;
                changed = true;
            } else if !rir && local_is_read && remote_newer && remote_lra > local_lra {
                merged_is_read = false;
                changed = true;
            }
        }

        let (merged_bookmark, merged_bookmark_updated) = match (
            inc.bookmark,
            inc.bookmark_updated_at.unwrap_or(inc.updated_at),
        ) {
            (Some(rb), rts) if rts > local_bookmark_updated && rb != local_bookmark => {
                changed = true;
                (rb, rts)
            }
            _ => (local_bookmark, local_bookmark_updated),
        };

        let (merged_cover_hash, merged_cover_updated) = match (
            inc.custom_cover_hash
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            inc.custom_cover_updated_at.unwrap_or(0),
        ) {
            (Some(rh), rts)
                if rts > local_cover_updated && local_cover_hash.as_deref() != Some(rh) =>
            {
                changed = true;
                (Some(rh.to_string()), rts)
            }
            _ => (local_cover_hash, local_cover_updated),
        };

        if merged_last_read != local_last_read
            || merged_marked_read != local_marked_read
            || merged_last_opened != local_last_opened
        {
            changed = true;
        }

        if changed {
            let new_ts = local_updated.max(inc.updated_at).max(now);
            tx.execute(
                "UPDATE chapters
                 SET translated_title = ?1,
                     read_page = ?2,
                     is_read = ?3,
                     bookmark = ?4,
                     bookmark_updated_at = ?5,
                     last_read_at = ?6,
                     marked_read_at = ?7,
                     last_opened_at = ?8,
                     custom_cover_hash = ?9,
                     custom_cover_updated_at = ?10,
                     updated_at = ?11
                 WHERE id = ?12",
                params![
                    merged_trans,
                    merged_read_page,
                    i64::from(merged_is_read),
                    i64::from(merged_bookmark),
                    merged_bookmark_updated,
                    merged_last_read,
                    merged_marked_read,
                    merged_last_opened,
                    merged_cover_hash,
                    merged_cover_updated,
                    new_ts,
                    chapter_id
                ],
            )?;
            applied_chapters += 1;
        }
    }

    // 3) 合并好本子与标记（带删除墓碑 LWW）
    for mark in &req.marks {
        let table = match mark.list_type.as_str() {
            "good_doujin" => "good_doujins",
            "flag" => "chapter_flags",
            _ => continue,
        };
        let Some((chapter_id, work_id)) = find_local_chapter_id(
            &tx,
            mark.chapter_sync_uid.as_deref(),
            None,
            mark.rel_path.as_deref(),
        )?
        else {
            unmatched_details.push(UnmatchedSyncItem {
                kind: format!("mark:{}", mark.list_type),
                rel_path: mark.rel_path.clone(),
                sync_uid: mark.chapter_sync_uid.clone(),
                reason: "标记指向的篇目在本机书库未找到".to_string(),
            });
            continue;
        };

        let existing_updated: Option<i64> = tx
            .query_row(
                &format!("SELECT updated_at FROM {table} WHERE chapter_id = ?1"),
                [chapter_id],
                |r| r.get(0),
            )
            .optional()?;

        if existing_updated.is_none_or(|local_ts| mark.updated_at > local_ts) {
            tx.execute(
                &format!(
                    "INSERT INTO {table} (chapter_id, work_id, marked_at, deleted_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(chapter_id) DO UPDATE SET
                        work_id = excluded.work_id,
                        marked_at = excluded.marked_at,
                        deleted_at = excluded.deleted_at,
                        updated_at = excluded.updated_at"
                ),
                params![
                    chapter_id,
                    work_id,
                    mark.marked_at.max(1),
                    mark.deleted_at,
                    mark.updated_at.max(now),
                ],
            )?;
            applied_marks += 1;
        }
    }

    // 4) 合并分类 / 合集定义与作品归属
    let mut col_id_by_uid: HashMap<String, i64> = HashMap::new();
    let mut col_id_by_name: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = tx.prepare("SELECT id, sync_uid, name FROM collections")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for row in rows.flatten() {
            col_id_by_uid.insert(row.1, row.0);
            col_id_by_name.insert(row.2, row.0);
        }
    }

    for col in &req.collections {
        let clean_name = col.name.trim();
        if clean_name.is_empty() {
            continue;
        }
        let existing_id = col
            .sync_uid
            .as_deref()
            .and_then(|u| col_id_by_uid.get(u).copied())
            .or_else(|| col_id_by_name.get(clean_name).copied());

        if let Some(cid) = existing_id {
            let local_ts: i64 = tx.query_row(
                "SELECT updated_at FROM collections WHERE id = ?1",
                [cid],
                |r| r.get(0),
            )?;
            if col.updated_at > local_ts {
                tx.execute(
                    "UPDATE collections
                     SET name = ?1, sort_order = ?2, deleted_at = ?3, updated_at = ?4
                     WHERE id = ?5",
                    params![
                        clean_name,
                        col.sort_order,
                        col.deleted_at,
                        col.updated_at,
                        cid
                    ],
                )?;
                applied_collections += 1;
            }
        } else if col.deleted_at.is_none() {
            let uid = col
                .sync_uid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(new_sync_uid);
            tx.execute(
                "INSERT INTO collections (sync_uid, name, sort_order, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?4, NULL)",
                params![uid, clean_name, col.sort_order, col.updated_at.max(now)],
            )?;
            let new_id = tx.last_insert_rowid();
            col_id_by_uid.insert(uid, new_id);
            col_id_by_name.insert(clean_name.to_string(), new_id);
            applied_collections += 1;
        }
    }

    for ci in &req.collection_items {
        let Some(cid) = ci
            .collection_sync_uid
            .as_deref()
            .and_then(|u| col_id_by_uid.get(u).copied())
            .or_else(|| {
                ci.collection_name
                    .as_deref()
                    .map(str::trim)
                    .and_then(|n| col_id_by_name.get(n).copied())
            })
        else {
            continue;
        };
        let Some(work_id) = find_local_work_id(
            &tx,
            ci.work_sync_uid.as_deref(),
            ci.work_rel_path.as_deref(),
        )?
        else {
            unmatched_details.push(UnmatchedSyncItem {
                kind: "collection_item".to_string(),
                rel_path: ci.work_rel_path.clone(),
                sync_uid: ci.work_sync_uid.clone(),
                reason: "分类归属指向的作品在本机书库未找到".to_string(),
            });
            continue;
        };

        let existing_ts: Option<i64> = tx
            .query_row(
                "SELECT updated_at FROM collection_items WHERE collection_id = ?1 AND work_id = ?2",
                params![cid, work_id],
                |r| r.get(0),
            )
            .optional()?;
        if existing_ts.is_none_or(|lts| ci.updated_at > lts) {
            tx.execute(
                "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at, deleted_at)
                 VALUES (?1, ?2, 0, ?3, ?3, ?4)
                 ON CONFLICT(collection_id, work_id) DO UPDATE SET
                    updated_at = excluded.updated_at,
                    deleted_at = excluded.deleted_at",
                params![cid, work_id, ci.updated_at.max(now), ci.deleted_at],
            )?;
            applied_collections += 1;
        }
    }

    // 5) 合并分设备阅读时长累加桶（CRDT max）
    for bucket in &req.durations {
        let client = bucket.client_id.trim();
        if client.is_empty() || bucket.duration_ms <= 0 {
            continue;
        }
        let Some((chapter_id, _)) = find_local_chapter_id(
            &tx,
            bucket.chapter_sync_uid.as_deref(),
            None,
            bucket.rel_path.as_deref(),
        )?
        else {
            continue;
        };
        let existing_dur: Option<i64> = tx
            .query_row(
                "SELECT duration_ms FROM reading_duration_buckets WHERE chapter_id = ?1 AND client_id = ?2",
                params![chapter_id, client],
                |r| r.get(0),
            )
            .optional()?;
        if existing_dur.is_none_or(|d| bucket.duration_ms > d) {
            tx.execute(
                "INSERT INTO reading_duration_buckets (chapter_id, client_id, duration_ms, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(chapter_id, client_id) DO UPDATE SET
                    duration_ms = MAX(duration_ms, excluded.duration_ms),
                    updated_at = MAX(updated_at, excluded.updated_at)",
                params![chapter_id, client, bucket.duration_ms, bucket.updated_at.max(now)],
            )?;
            applied_durations += 1;
        }
    }

    if !req.client_id.trim().is_empty() {
        upsert_sync_client(&tx, &req.client_id, &req.device_name, Some(now))?;
    }

    tx.commit()?;

    // 返回自 since 以来服务端全部最新状态供对端增量回写
    let delta = get_sync_changes(conn, req.since)?;

    Ok(SyncMergeResponse {
        server_time: delta.server_time,
        applied_works,
        applied_chapters,
        applied_marks,
        applied_collections,
        applied_durations,
        unmatched_works,
        unmatched_chapters,
        unmatched_details,
        server_works: delta.works,
        server_chapters: delta.chapters,
        server_marks: delta.marks,
        server_collections: delta.collections,
        server_collection_items: delta.collection_items,
        server_durations: delta.durations,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::Database, new_sync_uid};
    use tempfile::tempdir;

    #[test]
    fn merges_bidirectional_progress_favorite_and_translation_safely() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let t0 = 1_700_000_000_000i64;

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [t0],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();

        let w_uid = new_sync_uid();
        let c_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, translated_title, favorite, created_at, updated_at)
             VALUES (?1, ?2, 'BookA.cbz', 1, 'BookA', '电脑端译名', 0, ?3, ?3)",
            params![w_uid, root_id, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, content_hash, original_title, page_count, read_page, is_read, last_read_at, created_at, updated_at)
             VALUES (?1, ?2, 'BookA.cbz', 'zip', 'hash_abc123', 'BookA', 30, 5, 0, ?3, ?3, ?3)",
            params![c_uid, wid, t0],
        )
        .unwrap();

        let resp = merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "android-mihon-1".to_string(),
                device_name: "Pixel 9".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid.clone()),
                    rel_path: None,
                    translated_title: Some("".to_string()),
                    favorite: Some(true),
                    rating: Some(5.0),
                    notes: Some("神作收藏".to_string()),
                    updated_at: t0 + 5000,
                    ..Default::default()
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: None,
                    content_hash: Some("hash_abc123".to_string()),
                    rel_path: None,
                    translated_title: Some("手机端篇目译名".to_string()),
                    read_page: Some(22),
                    is_read: Some(false),
                    bookmark: Some(true),
                    bookmark_updated_at: Some(t0 + 5000),
                    last_read_at: Some(t0 + 5000),
                    updated_at: t0 + 5000,
                    ..Default::default()
                }],
                marks: vec![MarkSyncRecord {
                    chapter_sync_uid: Some(c_uid.clone()),
                    rel_path: Some("BookA.cbz".to_string()),
                    list_type: "good_doujin".to_string(),
                    marked_at: t0 + 5000,
                    deleted_at: None,
                    updated_at: t0 + 5000,
                }],
                collections: vec![CollectionSyncRecord {
                    sync_uid: Some("col-uid-1".to_string()),
                    name: "必看精选".to_string(),
                    sort_order: 1,
                    deleted_at: None,
                    updated_at: t0 + 5000,
                }],
                collection_items: vec![CollectionItemSyncRecord {
                    collection_sync_uid: Some("col-uid-1".to_string()),
                    collection_name: Some("必看精选".to_string()),
                    work_sync_uid: Some(w_uid.clone()),
                    work_rel_path: Some("BookA.cbz".to_string()),
                    deleted_at: None,
                    updated_at: t0 + 5000,
                }],
                durations: vec![DurationBucketSyncRecord {
                    chapter_sync_uid: Some(c_uid.clone()),
                    rel_path: Some("BookA.cbz".to_string()),
                    client_id: "android-mihon-1".to_string(),
                    duration_ms: 120_000,
                    updated_at: t0 + 5000,
                }],
            },
        )
        .unwrap();

        assert_eq!(resp.applied_works, 1);
        assert_eq!(resp.applied_chapters, 1);
        assert_eq!(resp.applied_marks, 1);
        assert_eq!(resp.applied_collections, 2);
        assert_eq!(resp.applied_durations, 1);
        assert_eq!(
            resp.server_works[0].translated_title.as_deref(),
            Some("电脑端译名")
        );
        assert_eq!(resp.server_works[0].notes, "神作收藏");
        assert!(resp.server_works[0].favorite);
        assert_eq!(resp.server_works[0].rating, Some(5.0));
        assert_eq!(resp.server_chapters[0].read_page, 22);
        assert!(resp.server_chapters[0].bookmark);
        assert_eq!(resp.server_marks.len(), 1);
        assert_eq!(resp.server_durations[0].duration_ms, 120_000);

        // 验证删除墓碑生效：取消好本子标记
        let resp2 = merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "android-mihon-1".to_string(),
                device_name: "Pixel 9".to_string(),
                since: 0,
                works: vec![],
                chapters: vec![],
                marks: vec![MarkSyncRecord {
                    chapter_sync_uid: Some(c_uid),
                    rel_path: Some("BookA.cbz".to_string()),
                    list_type: "good_doujin".to_string(),
                    marked_at: t0 + 5000,
                    deleted_at: Some(t0 + 9_999_999_999_999),
                    updated_at: t0 + 9_999_999_999_999,
                }],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
            },
        )
        .unwrap();
        assert_eq!(resp2.applied_marks, 1);
        assert!(resp2.server_marks[0].deleted_at.is_some());
    }
}
