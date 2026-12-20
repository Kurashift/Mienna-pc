use std::{
    collections::HashMap,
    io::{Read, Write},
};

use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use prost::Message;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::{
    archive::cache::ThumbnailCache,
    error::{CoreError, CoreResult},
    new_sync_uid, now_unix_ms,
    sync::{find_local_chapter_id, find_local_work_id, load_sync_cover, normalize_rel_path, store_sync_cover},
};

// ============================================================
// Mihon Vienna `.tachibk` Protobuf 协议定义（100% 对齐上游与 Vienna 扩展 tag）
// ============================================================

#[derive(Clone, PartialEq, Message)]
pub struct TachibkBackup {
    #[prost(message, repeated, tag = "1")]
    pub backup_manga: Vec<TachibkManga>,
    #[prost(message, repeated, tag = "2")]
    pub backup_categories: Vec<TachibkCategory>,
    #[prost(message, repeated, tag = "101")]
    pub backup_sources: Vec<TachibkSource>,
    #[prost(message, repeated, tag = "107")]
    pub backup_marks: Vec<TachibkMarks>,
    #[prost(message, optional, tag = "108")]
    pub reading_ledger: Option<TachibkReadingLedger>,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkSource {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(int64, tag = "2")]
    pub source_id: i64,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkCategory {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(int64, tag = "2")]
    pub order: i64,
    #[prost(int64, tag = "3")]
    pub id: i64,
    #[prost(int64, tag = "100")]
    pub flags: i64,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkHistory {
    #[prost(string, tag = "1")]
    pub url: String,
    #[prost(int64, tag = "2")]
    pub last_read: i64,
    #[prost(int64, tag = "3")]
    pub read_duration: i64,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkChapter {
    #[prost(string, tag = "1")]
    pub url: String,
    #[prost(string, tag = "2")]
    pub name: String,
    #[prost(string, optional, tag = "3")]
    pub scanlator: Option<String>,
    #[prost(bool, tag = "4")]
    pub read: bool,
    #[prost(bool, tag = "5")]
    pub bookmark: bool,
    #[prost(int64, tag = "6")]
    pub last_page_read: i64,
    #[prost(int64, tag = "7")]
    pub date_fetch: i64,
    #[prost(int64, tag = "8")]
    pub date_upload: i64,
    #[prost(float, tag = "9")]
    pub chapter_number: f32,
    #[prost(int64, tag = "10")]
    pub source_order: i64,
    #[prost(int64, tag = "11")]
    pub last_modified_at: i64,
    #[prost(int64, tag = "12")]
    pub version: i64,
    #[prost(bytes = "vec", optional, tag = "13")]
    pub memo: Option<Vec<u8>>,
    #[prost(int64, tag = "14")]
    pub total_pages: i64,
    #[prost(int64, optional, tag = "15")]
    pub custom_order: Option<i64>,
    #[prost(string, optional, tag = "16")]
    pub translated_name: Option<String>,
    #[prost(bytes = "vec", optional, tag = "17")]
    pub custom_cover: Option<Vec<u8>>,
    #[prost(int64, tag = "18")]
    pub marked_read_at: i64,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkManga {
    #[prost(int64, tag = "1")]
    pub source: i64,
    #[prost(string, tag = "2")]
    pub url: String,
    #[prost(string, tag = "3")]
    pub title: String,
    #[prost(string, optional, tag = "4")]
    pub artist: Option<String>,
    #[prost(string, optional, tag = "5")]
    pub author: Option<String>,
    #[prost(string, optional, tag = "6")]
    pub description: Option<String>,
    #[prost(string, repeated, tag = "7")]
    pub genre: Vec<String>,
    #[prost(int32, tag = "8")]
    pub status: i32,
    #[prost(string, optional, tag = "9")]
    pub thumbnail_url: Option<String>,
    #[prost(int64, tag = "13")]
    pub date_added: i64,
    #[prost(int32, tag = "14")]
    pub viewer: i32,
    #[prost(message, repeated, tag = "16")]
    pub chapters: Vec<TachibkChapter>,
    #[prost(int64, repeated, tag = "17")]
    pub categories: Vec<i64>,
    #[prost(bool, tag = "100")]
    pub favorite: bool,
    #[prost(int32, tag = "101")]
    pub chapter_flags: i32,
    #[prost(int32, optional, tag = "103")]
    pub viewer_flags: Option<i32>,
    #[prost(message, repeated, tag = "104")]
    pub history: Vec<TachibkHistory>,
    #[prost(int64, tag = "106")]
    pub last_modified_at: i64,
    #[prost(int64, optional, tag = "107")]
    pub favorite_modified_at: Option<i64>,
    #[prost(int64, tag = "109")]
    pub version: i64,
    #[prost(string, tag = "110")]
    pub notes: String,
    #[prost(bool, tag = "111")]
    pub initialized: bool,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkMarks {
    #[prost(int64, tag = "1")]
    pub source_id: i64,
    #[prost(string, tag = "2")]
    pub manga_url: String,
    #[prost(string, tag = "3")]
    pub chapter_url: String,
    #[prost(string, tag = "4")]
    pub manga_title: String,
    #[prost(string, tag = "5")]
    pub chapter_name: String,
    #[prost(int64, tag = "6")]
    pub marked_at: i64,
    /// 0 = 标记（duplicates / flag），1 = 好本子（good_doujins）
    #[prost(int32, tag = "7")]
    pub list_type: i32,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkReadingLedger {
    #[prost(int32, tag = "1")]
    pub schema_version: i32,
    #[prost(message, repeated, tag = "2")]
    pub records: Vec<TachibkReadingRecord>,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkReadingRecord {
    #[prost(string, tag = "1")]
    pub record_key: String,
    #[prost(string, tag = "2")]
    pub work_key: String,
    #[prost(int64, tag = "3")]
    pub source_id: i64,
    #[prost(string, tag = "4")]
    pub manga_url: String,
    #[prost(string, tag = "5")]
    pub manga_title: String,
    #[prost(string, tag = "6")]
    pub chapter_url: String,
    #[prost(string, tag = "7")]
    pub chapter_name: String,
    #[prost(int64, tag = "8")]
    pub read_at: i64,
    #[prost(int64, tag = "9")]
    pub read_duration: i64,
    #[prost(bool, tag = "10")]
    pub has_read_activity: bool,
    #[prost(bool, tag = "11")]
    pub completed: bool,
    #[prost(int64, tag = "12")]
    pub state_version: i64,
    #[prost(string, tag = "13")]
    pub state_actor: String,
    #[prost(bool, tag = "14")]
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TachibkUnmatchedItem {
    pub kind: String,
    pub rel_path: String,
    pub title: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TachibkImportReport {
    pub local_works_in_backup: usize,
    pub skipped_online_works: usize,
    pub matched_works: usize,
    pub updated_chapters: usize,
    pub updated_translations: usize,
    pub imported_marks: usize,
    pub imported_categories: usize,
    pub imported_durations: usize,
    pub imported_covers: usize,
    pub imported_ledger_records: usize,
    pub unmatched: Vec<TachibkUnmatchedItem>,
}

fn normalize_ts_ms(raw: i64) -> i64 {
    if raw <= 0 {
        0
    } else if raw < 10_000_000_000 {
        raw * 1000
    } else {
        raw
    }
}

/// 将 Mihon 1-based `last_page_read` 转为 Mienna PC 0-based `read_page`。
fn mihon_to_mienna_page(read: bool, last_page_read: i64, total_pages: i64) -> i64 {
    if read {
        let upper = if total_pages > 0 {
            total_pages - 1
        } else {
            last_page_read - 1
        };
        return upper.max(0);
    }
    if last_page_read > 0 {
        (last_page_read - 1).max(0)
    } else {
        0
    }
}

/// 将 Mienna PC 0-based `read_page` 转为 Mihon 1-based `last_page_read`。
fn mienna_to_mihon_page(is_read: bool, read_page: i64, page_count: i64, last_read_at: Option<i64>) -> i64 {
    if is_read {
        return if page_count > 0 {
            page_count
        } else {
            (read_page + 1).max(1)
        };
    }
    let has_progress = read_page > 0 || last_read_at.unwrap_or(0) > 0;
    if !has_progress {
        return 0;
    }
    let converted = (read_page + 1).max(1);
    if page_count > 0 {
        converted.min(page_count)
    } else {
        converted
    }
}

/// 导入 Mihon / Mihon Vienna `.tachibk` 备份文件（支持 gzip 压缩或裸 Protobuf）。
/// 仅匹配 `source == 0`（本地库）条目，按精确相对路径认领，未匹配条目输出清晰差异清单。
pub fn import_tachibk_bytes(
    conn: &mut Connection,
    thumb_cache: &ThumbnailCache,
    raw_bytes: &[u8],
) -> CoreResult<TachibkImportReport> {
    let proto_bytes = if raw_bytes.len() >= 2 && raw_bytes[0] == 0x1f && raw_bytes[1] == 0x8b {
        let mut decoder = GzDecoder::new(raw_bytes);
        let mut out = Vec::new();
        decoder
            .read_to_end(&mut out)
            .map_err(|e| CoreError::InvalidInput(format!("解压 .tachibk 失败: {e}")))?;
        out
    } else {
        raw_bytes.to_vec()
    };

    let backup = TachibkBackup::decode(proto_bytes.as_slice())
        .map_err(|e| CoreError::InvalidInput(format!("解析 .tachibk Protobuf 失败: {e}")))?;

    let now = now_unix_ms();
    let mut report = TachibkImportReport {
        local_works_in_backup: 0,
        skipped_online_works: 0,
        matched_works: 0,
        updated_chapters: 0,
        updated_translations: 0,
        imported_marks: 0,
        imported_categories: 0,
        imported_durations: 0,
        imported_covers: 0,
        imported_ledger_records: 0,
        unmatched: Vec::new(),
    };

    let tx = conn.transaction()?;

    // 1) 导入分类（BackupCategory.order -> Mienna collection_id）
    let mut order_to_collection_id: HashMap<i64, i64> = HashMap::new();
    for cat in &backup.backup_categories {
        let name = cat.name.trim();
        if name.is_empty() {
            continue;
        }
        let existing: Option<i64> = tx
            .query_row(
                "SELECT id FROM collections WHERE name = ?1",
                [name],
                |r| r.get(0),
            )
            .optional()?;
        let cid = if let Some(id) = existing {
            tx.execute(
                "UPDATE collections SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
                params![now, id],
            )?;
            id
        } else {
            tx.execute(
                "INSERT INTO collections (sync_uid, name, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?4)",
                params![new_sync_uid(), name, cat.order, now],
            )?;
            report.imported_categories += 1;
            tx.last_insert_rowid()
        };
        order_to_collection_id.insert(cat.order, cid);
    }

    // 2) 导入本地漫画作品、篇目进度、译名、书签、自定义封面、分类归属与阅读历史
    for manga in &backup.backup_manga {
        if manga.source != 0 {
            report.skipped_online_works += 1;
            continue;
        }
        report.local_works_in_backup += 1;
        let norm_manga_rel = normalize_rel_path(&manga.url);

        let work_id = find_local_work_id(&tx, None, Some(&norm_manga_rel))?;
        if let Some(wid) = work_id {
            report.matched_works += 1;
            let fav_ts = normalize_ts_ms(
                manga
                    .favorite_modified_at
                    .unwrap_or(manga.last_modified_at),
            );
            let local_notes: String = tx.query_row(
                "SELECT notes FROM works WHERE id = ?1",
                [wid],
                |r| r.get(0),
            )?;
            let next_notes = if !manga.notes.trim().is_empty() && local_notes.trim().is_empty() {
                manga.notes.trim().to_string()
            } else {
                local_notes
            };
            tx.execute(
                "UPDATE works
                 SET favorite = CASE WHEN ?1 = 1 THEN 1 ELSE favorite END,
                     notes = ?2,
                     updated_at = MAX(updated_at, ?3)
                 WHERE id = ?4",
                params![i64::from(manga.favorite), next_notes, fav_ts.max(now), wid],
            )?;

            for cat_order in &manga.categories {
                if let Some(&cid) = order_to_collection_id.get(cat_order) {
                    tx.execute(
                        "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at, deleted_at)
                         VALUES (?1, ?2, 0, ?3, ?3, NULL)
                         ON CONFLICT(collection_id, work_id) DO UPDATE SET
                            deleted_at = NULL,
                            updated_at = excluded.updated_at",
                        params![cid, wid, now],
                    )?;
                }
            }
        } else {
            report.unmatched.push(TachibkUnmatchedItem {
                kind: "work".to_string(),
                rel_path: norm_manga_rel.clone(),
                title: manga.title.clone(),
                reason: "电脑本机书库未找到对应相对路径的作品目录".to_string(),
            });
        }

        // 建立该作品下 history 的 chapter_url -> (last_read, read_duration)
        let mut history_map: HashMap<String, (i64, i64)> = HashMap::new();
        for h in &manga.history {
            let key = normalize_rel_path(&h.url);
            let entry = history_map.entry(key).or_insert((0, 0));
            entry.0 = entry.0.max(h.last_read);
            entry.1 = entry.1.max(h.read_duration);
        }

        for ch in &manga.chapters {
            let norm_ch_rel = normalize_rel_path(&ch.url);
            let Some((chapter_id, _)) =
                find_local_chapter_id(&tx, None, None, Some(&norm_ch_rel))?
            else {
                // 如果父作品已匹配，单独报出缺失篇目路径
                if work_id.is_some() {
                    report.unmatched.push(TachibkUnmatchedItem {
                        kind: "chapter".to_string(),
                        rel_path: norm_ch_rel,
                        title: ch.name.clone(),
                        reason: "作品目录已匹配，但未找到该篇目路径".to_string(),
                    });
                }
                continue;
            };

            let (local_trans, local_page, local_read, local_bookmark, local_lra, local_mra): (
                Option<String>,
                i64,
                bool,
                bool,
                Option<i64>,
                Option<i64>,
            ) = tx.query_row(
                "SELECT translated_title, read_page, is_read, bookmark, last_read_at, marked_read_at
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
                    ))
                },
            )?;

            let (hist_read_at, hist_duration) = history_map
                .get(&norm_ch_rel)
                .copied()
                .unwrap_or((0, 0));

            let incoming_page = mihon_to_mienna_page(ch.read, ch.last_page_read, ch.total_pages);
            let incoming_lra = hist_read_at
                .max(ch.marked_read_at)
                .max(normalize_ts_ms(ch.last_modified_at));

            let merged_read = local_read || ch.read;
            let merged_page = if merged_read && !local_read {
                incoming_page.max(local_page)
            } else if incoming_lra > local_lra.unwrap_or(0) {
                incoming_page
            } else {
                local_page.max(incoming_page)
            };
            let merged_bookmark = local_bookmark || ch.bookmark;
            let merged_lra = match (local_lra, incoming_lra.gt(&0).then_some(incoming_lra)) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            let merged_mra = match (local_mra, ch.marked_read_at.gt(&0).then_some(ch.marked_read_at)) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };

            let incoming_trans = ch
                .translated_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let mut trans_updated = false;
            let merged_trans = match (
                local_trans.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                incoming_trans,
            ) {
                (None, Some(rt)) => {
                    trans_updated = true;
                    Some(rt.to_string())
                }
                (Some(_), _) => local_trans,
                (None, None) => None,
            };

            // 自定义篇目封面
            let mut cover_path_opt: Option<String> = None;
            let mut cover_hash_opt: Option<String> = None;
            if let Some(ref cov_bytes) = ch.custom_cover {
                if !cov_bytes.is_empty() {
                    if let Ok(hash) = store_sync_cover(thumb_cache, cov_bytes) {
                        let key = format!("ch_{chapter_id}_custom");
                        let cpath = thumb_cache.cover_cache_path(&key);
                        if std::fs::write(&cpath, cov_bytes).is_ok() {
                            cover_path_opt = Some(cpath.display().to_string());
                            cover_hash_opt = Some(hash);
                            report.imported_covers += 1;
                        }
                    }
                }
            }

            tx.execute(
                "UPDATE chapters
                 SET translated_title = ?1,
                     read_page = ?2,
                     is_read = ?3,
                     bookmark = ?4,
                     bookmark_updated_at = CASE WHEN ?4 != bookmark THEN ?5 ELSE bookmark_updated_at END,
                     last_read_at = ?6,
                     marked_read_at = ?7,
                     custom_cover_path = COALESCE(?8, custom_cover_path),
                     custom_cover_hash = COALESCE(?9, custom_cover_hash),
                     custom_cover_updated_at = CASE WHEN ?9 IS NOT NULL THEN ?5 ELSE custom_cover_updated_at END,
                     updated_at = MAX(updated_at, ?5)
                 WHERE id = ?10",
                params![
                    merged_trans,
                    merged_page,
                    i64::from(merged_read),
                    i64::from(merged_bookmark),
                    now,
                    merged_lra,
                    merged_mra,
                    cover_path_opt,
                    cover_hash_opt,
                    chapter_id,
                ],
            )?;
            report.updated_chapters += 1;
            if trans_updated {
                report.updated_translations += 1;
            }

            if hist_duration > 0 {
                tx.execute(
                    "INSERT INTO reading_duration_buckets (chapter_id, client_id, duration_ms, updated_at)
                     VALUES (?1, 'mihon-tachibk', ?2, ?3)
                     ON CONFLICT(chapter_id, client_id) DO UPDATE SET
                        duration_ms = MAX(duration_ms, excluded.duration_ms),
                        updated_at = excluded.updated_at",
                    params![chapter_id, hist_duration, now],
                )?;
                report.imported_durations += 1;
            }
        }
    }

    // 3) 导入好本子（list_type=1）与标记（list_type=0）
    for mark in &backup.backup_marks {
        if mark.source_id != 0 {
            continue;
        }
        let table = match mark.list_type {
            1 => "good_doujins",
            0 => "chapter_flags",
            _ => continue,
        };
        let norm_rel = normalize_rel_path(&mark.chapter_url);
        let Some((chapter_id, work_id)) = find_local_chapter_id(&tx, None, None, Some(&norm_rel))?
        else {
            report.unmatched.push(TachibkUnmatchedItem {
                kind: if mark.list_type == 1 {
                    "good_doujin".to_string()
                } else {
                    "flag".to_string()
                },
                rel_path: norm_rel,
                title: mark.chapter_name.clone(),
                reason: "标记指向的篇目在本机书库未找到".to_string(),
            });
            continue;
        };
        let marked_at = mark.marked_at.max(1);
        tx.execute(
            &format!(
                "INSERT INTO {table} (chapter_id, work_id, marked_at, deleted_at, updated_at)
                 VALUES (?1, ?2, ?3, NULL, ?4)
                 ON CONFLICT(chapter_id) DO UPDATE SET
                    work_id = excluded.work_id,
                    marked_at = MAX(marked_at, excluded.marked_at),
                    deleted_at = NULL,
                    updated_at = MAX(updated_at, excluded.updated_at)"
            ),
            params![chapter_id, work_id, marked_at, now],
        )?;
        report.imported_marks += 1;
    }

    // 4) 导入永久阅读时长账本（BackupReadingLedger）
    if let Some(ledger) = backup.reading_ledger {
        for rec in ledger.records {
            tx.execute(
                "INSERT INTO reading_ledger (
                    record_key, work_key, source_id, manga_url, manga_title,
                    chapter_url, chapter_name, read_at, read_duration,
                    has_read_activity, completed, state_version, state_actor, hidden, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(record_key) DO UPDATE SET
                    read_at = MAX(read_at, excluded.read_at),
                    read_duration = MAX(read_duration, excluded.read_duration),
                    has_read_activity = MAX(has_read_activity, excluded.has_read_activity),
                    completed = MAX(completed, excluded.completed),
                    updated_at = excluded.updated_at",
                params![
                    rec.record_key,
                    rec.work_key,
                    rec.source_id,
                    rec.manga_url,
                    rec.manga_title,
                    rec.chapter_url,
                    rec.chapter_name,
                    rec.read_at,
                    rec.read_duration,
                    i64::from(rec.has_read_activity),
                    i64::from(rec.completed),
                    rec.state_version,
                    rec.state_actor,
                    i64::from(rec.hidden),
                    now,
                ],
            )?;
            report.imported_ledger_records += 1;

            // 若该永久记录指向本地篇目且带时长，也同步进时长桶
            if rec.source_id == 0 && rec.read_duration > 0 {
                let norm_rel = normalize_rel_path(&rec.chapter_url);
                if let Some((chapter_id, _)) =
                    find_local_chapter_id(&tx, None, None, Some(&norm_rel))?
                {
                    tx.execute(
                        "INSERT INTO reading_duration_buckets (chapter_id, client_id, duration_ms, updated_at)
                         VALUES (?1, 'mihon-ledger', ?2, ?3)
                         ON CONFLICT(chapter_id, client_id) DO UPDATE SET
                            duration_ms = MAX(duration_ms, excluded.duration_ms),
                            updated_at = excluded.updated_at",
                        params![chapter_id, rec.read_duration, now],
                    )?;
                }
            }
        }
    }

    tx.commit()?;
    Ok(report)
}

/// 将 Mienna PC 本地库全量状态导出为标准 Mihon Vienna `.tachibk`（gzip + Protobuf），可直接喂给手机恢复。
pub fn export_tachibk_bytes(
    conn: &Connection,
    thumb_cache: &ThumbnailCache,
) -> CoreResult<Vec<u8>> {
    // 1) 分类列表
    let mut col_stmt = conn.prepare(
        "SELECT id, name, sort_order FROM collections WHERE deleted_at IS NULL ORDER BY sort_order ASC, id ASC",
    )?;
    let mut backup_categories = Vec::new();
    let mut col_id_to_order: HashMap<i64, i64> = HashMap::new();
    for (idx, row) in col_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?
        .flatten()
        .enumerate()
    {
        let order = if row.2 >= 0 { row.2 } else { idx as i64 };
        col_id_to_order.insert(row.0, order);
        backup_categories.push(TachibkCategory {
            name: row.1,
            order,
            id: row.0,
            flags: 0,
        });
    }

    // 2) 各篇目累计阅读时长（跨设备求和）
    let mut dur_map: HashMap<i64, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT chapter_id, SUM(duration_ms) FROM reading_duration_buckets GROUP BY chapter_id",
        )?;
        for pair in stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
            .flatten()
        {
            dur_map.insert(pair.0, pair.1);
        }
    }

    // 3) 作品与篇目
    let mut w_stmt = conn.prepare(
        "SELECT id, rel_path, original_title, artist, circle, favorite, notes, created_at, updated_at
         FROM works WHERE deleted_at IS NULL ORDER BY id ASC",
    )?;
    let works: Vec<(i64, String, String, Option<String>, Option<String>, bool, String, i64, i64)> =
        w_stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get::<_, i64>(5)? != 0,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

    let mut backup_manga = Vec::with_capacity(works.len());
    for (wid, rel_path, orig_title, artist, circle, favorite, notes, created_at, updated_at) in works {
        // 所属分类
        let mut cids_stmt = conn.prepare(
            "SELECT collection_id FROM collection_items WHERE work_id = ?1 AND deleted_at IS NULL",
        )?;
        let categories: Vec<i64> = cids_stmt
            .query_map([wid], |r| r.get::<_, i64>(0))?
            .flatten()
            .filter_map(|cid| col_id_to_order.get(&cid).copied())
            .collect();

        // 篇目
        let mut ch_stmt = conn.prepare(
            "SELECT id, rel_path, original_title, translated_title, page_count, read_page,
                    is_read, bookmark, last_read_at, marked_read_at, custom_cover_hash, updated_at
             FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL ORDER BY rel_path ASC",
        )?;
        let mut chapters = Vec::new();
        let mut history = Vec::new();
        let ch_rows = ch_stmt
            .query_map([wid], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)? != 0,
                    r.get::<_, i64>(7)? != 0,
                    r.get::<_, Option<i64>>(8)?,
                    r.get::<_, Option<i64>>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, i64>(11)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        for (
            idx,
            (
                cid,
                c_rel,
                c_title,
                c_trans,
                page_count,
                read_page,
                is_read,
                bookmark,
                last_read_at,
                marked_read_at,
                cover_hash,
                c_updated,
            ),
        ) in ch_rows.into_iter().enumerate()
        {
            let mihon_page = mienna_to_mihon_page(is_read, read_page, page_count, last_read_at);
            let custom_cover = cover_hash
                .as_deref()
                .and_then(|h| load_sync_cover(thumb_cache, h).ok().flatten());

            chapters.push(TachibkChapter {
                url: c_rel.clone(),
                name: c_title,
                scanlator: None,
                read: is_read,
                bookmark,
                last_page_read: mihon_page,
                date_fetch: c_updated,
                date_upload: c_updated,
                chapter_number: (idx + 1) as f32,
                source_order: idx as i64,
                last_modified_at: c_updated / 1000,
                version: 1,
                memo: None,
                total_pages: page_count,
                custom_order: None,
                translated_name: c_trans,
                custom_cover,
                marked_read_at: marked_read_at.unwrap_or(0),
            });

            let dur = dur_map.get(&cid).copied().unwrap_or(0);
            if last_read_at.unwrap_or(0) > 0 || dur > 0 {
                history.push(TachibkHistory {
                    url: c_rel,
                    last_read: last_read_at.unwrap_or(c_updated),
                    read_duration: dur,
                });
            }
        }

        backup_manga.push(TachibkManga {
            source: 0,
            url: rel_path,
            title: orig_title,
            artist: artist.clone(),
            author: circle.or(artist),
            description: None,
            genre: Vec::new(),
            status: 2, // COMPLETED
            thumbnail_url: None,
            date_added: created_at,
            viewer: 0,
            chapters,
            categories,
            favorite,
            chapter_flags: 0,
            viewer_flags: None,
            history,
            last_modified_at: updated_at / 1000,
            favorite_modified_at: Some(updated_at / 1000),
            version: 1,
            notes,
            initialized: true,
        });
    }

    // 4) 好本子 & 标记
    let mut backup_marks = Vec::new();
    for (table, list_type) in [("good_doujins", 1), ("chapter_flags", 0)] {
        let sql = format!(
            "SELECT w.rel_path, c.rel_path, w.original_title, c.original_title, m.marked_at
             FROM {table} m
             JOIN chapters c ON c.id = m.chapter_id AND c.deleted_at IS NULL
             JOIN works w ON w.id = c.work_id AND w.deleted_at IS NULL
             WHERE m.deleted_at IS NULL"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(TachibkMarks {
                    source_id: 0,
                    manga_url: r.get(0)?,
                    chapter_url: r.get(1)?,
                    manga_title: r.get(2)?,
                    chapter_name: r.get(3)?,
                    marked_at: r.get(4)?,
                    list_type,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        backup_marks.extend(rows);
    }

    let backup = TachibkBackup {
        backup_manga,
        backup_categories,
        backup_sources: vec![TachibkSource {
            name: "Local source".to_string(),
            source_id: 0,
        }],
        backup_marks,
        reading_ledger: None,
    };

    let mut proto_buf = Vec::new();
    backup
        .encode(&mut proto_buf)
        .map_err(|e| CoreError::InvalidInput(format!("编码 .tachibk 失败: {e}")))?;

    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&proto_buf)?;
    Ok(gz.finish()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use tempfile::tempdir;

    #[test]
    fn tachibk_export_and_import_roundtrips_all_local_metadata_and_reports_unmatched() {
        let tmp_src = tempdir().unwrap();
        let tmp_dst = tempdir().unwrap();
        let db_src = Database::open(tmp_src.path().join("src.db")).unwrap();
        let db_dst = Database::open(tmp_dst.path().join("dst.db")).unwrap();
        let cache_src = ThumbnailCache::new(tmp_src.path().join("cache")).unwrap();
        let cache_dst = ThumbnailCache::new(tmp_dst.path().join("cache")).unwrap();

        let t0 = 1_700_000_000_000i64;
        // 源库有两部作品，目标库只有第一部（用来测试精确认领 + 未匹配清单）
        for (db, include_second) in [(&db_src, true), (&db_dst, false)] {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/M', 'M', 1, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, favorite, notes, created_at, updated_at)
                 VALUES (?1, ?2, 'AuthorA', 0, 'AuthorA', ?3, ?4, ?5, ?5)",
                params![new_sync_uid(), rid, if include_second { 1 } else { 0 }, if include_second { "测试备注" } else { "" }, t0],
            )
            .unwrap();
            let w1 = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, translated_title, page_count, read_page, is_read, bookmark, last_read_at, marked_read_at, created_at, updated_at)
                 VALUES (?1, ?2, 'AuthorA/Ch1.cbz', 'zip', 'Ch1.cbz', ?3, 25, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                params![
                    new_sync_uid(),
                    w1,
                    if include_second { Some("第一章译名") } else { None },
                    if include_second { 24 } else { 0 },
                    if include_second { 1 } else { 0 },
                    if include_second { 1 } else { 0 },
                    if include_second { Some(t0 + 5000) } else { None },
                    if include_second { Some(t0 + 5000) } else { None },
                    t0
                ],
            )
            .unwrap();
            if include_second {
                let ch1 = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
                    params![ch1, w1, t0 + 6000],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO reading_duration_buckets (chapter_id, client_id, duration_ms, updated_at) VALUES (?1, 'pc', 95000, ?2)",
                    params![ch1, t0 + 6000],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO collections (sync_uid, name, sort_order, created_at, updated_at) VALUES (?1, '精选集', 1, ?2, ?2)",
                    params![new_sync_uid(), t0],
                )
                .unwrap();
                let col1 = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO collection_items (collection_id, work_id, sort_order, added_at, updated_at) VALUES (?1, ?2, 0, ?3, ?3)",
                    params![col1, w1, t0],
                )
                .unwrap();

                // 第二部作品只存在于源库
                conn.execute(
                    "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, favorite, created_at, updated_at)
                     VALUES (?1, ?2, 'AuthorOnlyInPhone', 0, 'AuthorOnlyInPhone', 1, ?3, ?3)",
                    params![new_sync_uid(), rid, t0],
                )
                .unwrap();
            }
        }

        let exported = {
            let conn = db_src.get_conn().unwrap();
            export_tachibk_bytes(&conn, &cache_src).unwrap()
        };
        assert!(exported.len() > 20);

        let mut dst_conn = db_dst.get_conn().unwrap();
        let report = import_tachibk_bytes(&mut dst_conn, &cache_dst, &exported).unwrap();

        assert_eq!(report.local_works_in_backup, 2);
        assert_eq!(report.matched_works, 1);
        assert_eq!(report.updated_chapters, 1);
        assert_eq!(report.updated_translations, 1);
        assert_eq!(report.imported_marks, 1);
        assert_eq!(report.imported_categories, 1);
        assert_eq!(report.imported_durations, 1);
        assert_eq!(report.unmatched.len(), 1);
        assert_eq!(report.unmatched[0].rel_path, "AuthorOnlyInPhone");

        let (trans, page, is_read, bookmark): (Option<String>, i64, i64, i64) = dst_conn
            .query_row(
                "SELECT translated_title, read_page, is_read, bookmark FROM chapters WHERE rel_path = 'AuthorA/Ch1.cbz'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(trans.as_deref(), Some("第一章译名"));
        assert_eq!(page, 24);
        assert_eq!(is_read, 1);
        assert_eq!(bookmark, 1);
    }
}
