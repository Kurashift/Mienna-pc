use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    error::CoreResult,
    lan::upsert_sync_client,
    now_unix_ms,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkSyncRecord {
    pub sync_uid: String,
    pub rel_path: String,
    pub original_title: String,
    pub translated_title: Option<String>,
    pub favorite: bool,
    pub rating: Option<f64>,
    pub reading_mode: String,
    pub spread_offset: i64,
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
    pub last_read_at: Option<i64>,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncChangesResponse {
    pub server_time: i64,
    pub works: Vec<WorkSyncRecord>,
    pub chapters: Vec<ChapterSyncRecord>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IncomingWorkSync {
    pub sync_uid: Option<String>,
    pub rel_path: Option<String>,
    pub translated_title: Option<String>,
    pub favorite: Option<bool>,
    pub rating: Option<f64>,
    pub reading_mode: Option<String>,
    pub spread_offset: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct IncomingChapterSync {
    pub sync_uid: Option<String>,
    pub content_hash: Option<String>,
    pub rel_path: Option<String>,
    pub translated_title: Option<String>,
    pub read_page: Option<i64>,
    pub is_read: Option<bool>,
    pub last_read_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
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
}

fn default_client_name() -> String {
    "Mihon Client".to_string()
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncMergeResponse {
    pub server_time: i64,
    pub applied_works: usize,
    pub applied_chapters: usize,
    pub unmatched_works: usize,
    pub unmatched_chapters: usize,
    pub server_works: Vec<WorkSyncRecord>,
    pub server_chapters: Vec<ChapterSyncRecord>,
}

/// 增量拉取自 `since`（Unix ms）之后发生变更的全部作品与篇目状态快照。
pub fn get_sync_changes(conn: &Connection, since: i64) -> CoreResult<SyncChangesResponse> {
    let server_time = now_unix_ms();

    let mut w_stmt = conn.prepare(
        "SELECT sync_uid, rel_path, original_title, translated_title,
                favorite, rating, reading_mode, spread_offset, updated_at, deleted_at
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
                reading_mode: r.get(6)?,
                spread_offset: r.get(7)?,
                updated_at: r.get(8)?,
                deleted_at: r.get(9)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut c_stmt = conn.prepare(
        "SELECT c.sync_uid, w.sync_uid, c.rel_path, c.content_hash,
                c.original_title, c.translated_title, c.page_count,
                c.read_page, c.is_read, c.last_read_at, c.updated_at, c.deleted_at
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
                last_read_at: r.get(9)?,
                updated_at: r.get(10)?,
                deleted_at: r.get(11)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(SyncChangesResponse {
        server_time,
        works,
        chapters,
    })
}

fn find_local_work_id(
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
    if let Some(rel) = rel_path.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = rel.trim_start_matches('/').replace('\\', "/");
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM works WHERE rel_path = ?1 AND deleted_at IS NULL LIMIT 1",
                [normalized],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

fn find_local_chapter_id(
    conn: &Connection,
    sync_uid: Option<&str>,
    content_hash: Option<&str>,
    rel_path: Option<&str>,
) -> CoreResult<Option<i64>> {
    if let Some(uid) = sync_uid.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM chapters WHERE sync_uid = ?1 AND deleted_at IS NULL",
                [uid],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    if let Some(hash) = content_hash.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM chapters WHERE content_hash = ?1 AND deleted_at IS NULL LIMIT 1",
                [hash],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    if let Some(rel) = rel_path.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = rel.trim_start_matches('/').replace('\\', "/");
        if let Some(id) = conn
            .query_row(
                "SELECT id FROM chapters WHERE rel_path = ?1 AND deleted_at IS NULL LIMIT 1",
                [normalized],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// 手机 ↔ 电脑增量双向同步合并（单事务确定性冲突消解，返回服务端增量回写集合）。
pub fn merge_sync_changes(
    conn: &mut Connection,
    req: &SyncMergeRequest,
) -> CoreResult<SyncMergeResponse> {
    let now = now_unix_ms();
    let mut applied_works = 0usize;
    let mut applied_chapters = 0usize;
    let mut unmatched_works = 0usize;
    let mut unmatched_chapters = 0usize;

    let tx = conn.transaction()?;

    // 1) 合并作品级状态（收藏、评分、译名、阅读偏好）
    for inc in &req.works {
        let Some(work_id) =
            find_local_work_id(&tx, inc.sync_uid.as_deref(), inc.rel_path.as_deref())?
        else {
            unmatched_works += 1;
            continue;
        };

        let (local_trans, local_fav, local_rating, local_mode, local_offset, local_updated): (
            Option<String>,
            bool,
            Option<f64>,
            String,
            i64,
            i64,
        ) = tx.query_row(
            "SELECT translated_title, favorite, rating, reading_mode, spread_offset, updated_at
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
                ))
            },
        )?;

        let remote_newer = inc.updated_at > local_updated;
        let mut changed = false;

        // 译名：非空优先 + LWW；远端空值绝不抹除本地已有译名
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

        if changed {
            let new_ts = local_updated.max(inc.updated_at).max(now);
            tx.execute(
                "UPDATE works
                 SET translated_title = ?1,
                     favorite = ?2,
                     rating = ?3,
                     reading_mode = ?4,
                     spread_offset = ?5,
                     updated_at = ?6
                 WHERE id = ?7",
                params![
                    merged_trans,
                    i64::from(merged_fav),
                    merged_rating,
                    merged_mode,
                    merged_offset,
                    new_ts,
                    work_id
                ],
            )?;
            applied_works += 1;
        }
    }

    // 2) 合并篇目级进度与译名
    for inc in &req.chapters {
        let Some(chapter_id) = find_local_chapter_id(
            &tx,
            inc.sync_uid.as_deref(),
            inc.content_hash.as_deref(),
            inc.rel_path.as_deref(),
        )?
        else {
            unmatched_chapters += 1;
            continue;
        };

        let (local_trans, local_read_page, local_is_read, local_last_read, local_updated): (
            Option<String>,
            i64,
            bool,
            Option<i64>,
            i64,
        ) = tx.query_row(
            "SELECT translated_title, read_page, is_read, last_read_at, updated_at
             FROM chapters WHERE id = ?1",
            [chapter_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get(3)?,
                    r.get(4)?,
                ))
            },
        )?;

        let remote_newer = inc.updated_at > local_updated;
        let mut changed = false;

        // 译名非空优先 + LWW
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

        // 进度合并：优先采纳 last_read_at 更新的一方；相同时间取较大页码防进度倒退
        let local_lra = local_last_read.unwrap_or(0);
        let remote_lra = inc.last_read_at.unwrap_or(0);
        let merged_last_read = match (local_last_read, inc.last_read_at) {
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

        if merged_last_read != local_last_read {
            changed = true;
        }

        if changed {
            let new_ts = local_updated.max(inc.updated_at).max(now);
            tx.execute(
                "UPDATE chapters
                 SET translated_title = ?1,
                     read_page = ?2,
                     is_read = ?3,
                     last_read_at = ?4,
                     updated_at = ?5
                 WHERE id = ?6",
                params![
                    merged_trans,
                    merged_read_page,
                    i64::from(merged_is_read),
                    merged_last_read,
                    new_ts,
                    chapter_id
                ],
            )?;
            applied_chapters += 1;
        }
    }

    if !req.client_id.trim().is_empty() {
        upsert_sync_client(&tx, &req.client_id, &req.device_name, Some(now))?;
    }

    tx.commit()?;

    // 返回自 since 以来服务端全部最新状态供手机端增量回写
    let delta = get_sync_changes(conn, req.since)?;

    Ok(SyncMergeResponse {
        server_time: delta.server_time,
        applied_works,
        applied_chapters,
        unmatched_works,
        unmatched_chapters,
        server_works: delta.works,
        server_chapters: delta.chapters,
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

        // 手机端以 content_hash 认领同一篇目，推送更新的阅读页码(22)、收藏=true、评分=5.0，且空译名不应覆盖电脑端译名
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
                    reading_mode: None,
                    spread_offset: None,
                    updated_at: t0 + 5000,
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: None,
                    content_hash: Some("hash_abc123".to_string()),
                    rel_path: None,
                    translated_title: Some("手机端篇目译名".to_string()),
                    read_page: Some(22),
                    is_read: Some(false),
                    last_read_at: Some(t0 + 5000),
                    updated_at: t0 + 5000,
                }],
            },
        )
        .unwrap();

        assert_eq!(resp.applied_works, 1);
        assert_eq!(resp.applied_chapters, 1);
        assert_eq!(resp.server_works.len(), 1);
        assert_eq!(
            resp.server_works[0].translated_title.as_deref(),
            Some("电脑端译名")
        );
        assert!(resp.server_works[0].favorite);
        assert_eq!(resp.server_works[0].rating, Some(5.0));
        assert_eq!(resp.server_chapters[0].read_page, 22);
        assert_eq!(
            resp.server_chapters[0].translated_title.as_deref(),
            Some("手机端篇目译名")
        );
    }
}
