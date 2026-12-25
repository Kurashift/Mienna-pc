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
    sync::{
        find_local_chapter_id, find_local_folder_id, find_local_work_id, load_sync_cover,
        normalize_rel_path, store_sync_cover,
    },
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
    #[prost(message, repeated, tag = "109")]
    pub backup_personal_lists: Vec<TachibkPersonalList>,
    #[prost(message, repeated, tag = "110")]
    pub backup_local_folders: Vec<TachibkLocalFolder>,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkLocalFolder {
    #[prost(string, tag = "1")]
    pub manga_url: String,
    #[prost(string, tag = "2")]
    pub folder_rel_path: String,
    #[prost(string, optional, tag = "3")]
    pub translated_title: Option<String>,
    #[prost(int64, optional, tag = "4")]
    pub custom_order: Option<i64>,
    #[prost(bytes = "vec", optional, tag = "5")]
    pub custom_cover: Option<Vec<u8>>,
    #[prost(string, optional, tag = "6")]
    pub cover_source_chapter_rel: Option<String>,
    #[prost(int64, optional, tag = "7")]
    pub cover_source_page_index: Option<i64>,
    #[prost(int64, tag = "8")]
    pub updated_at: i64,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkPersonalList {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(string, optional, tag = "2")]
    pub slug: Option<String>,
    #[prost(string, tag = "3")]
    pub color_key: String,
    #[prost(string, tag = "4")]
    pub icon_key: String,
    #[prost(int32, tag = "5")]
    pub sort_order: i32,
    #[prost(int64, tag = "6")]
    pub created_at: i64,
    #[prost(message, repeated, tag = "7")]
    pub items: Vec<TachibkPersonalListItem>,
}

#[derive(Clone, PartialEq, Message)]
pub struct TachibkPersonalListItem {
    #[prost(int64, tag = "1")]
    pub source_id: i64,
    #[prost(string, tag = "2")]
    pub manga_url: String,
    #[prost(string, optional, tag = "3")]
    pub chapter_url: Option<String>,
    #[prost(string, tag = "4")]
    pub note: String,
    #[prost(int64, tag = "5")]
    pub added_at: i64,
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
    pub updated_folders: usize,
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

/// 将 Mihon 1-based `last_page_read` 转为 Mienna 0-based `read_page`。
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

/// 将 Mienna 0-based `read_page` 转为 Mihon 1-based `last_page_read`。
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
        updated_folders: 0,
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
            // 严禁把 ch.last_modified_at（元数据扫描/同步时间）当成 last_read_at，
            // 否则会把所有未读篇目打上阅读时间并导致手机同步时 last_page_read 被误写成 1。
            let incoming_lra = hist_read_at.max(ch.marked_read_at);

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
                     last_opened_at = CASE WHEN ?6 IS NOT NULL THEN MAX(COALESCE(last_opened_at, 0), ?6) ELSE last_opened_at END,
                     history_hidden_at = CASE WHEN ?6 IS NOT NULL THEN NULL ELSE history_hidden_at END,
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
        if mark.list_type == 0 {
            let _ = crate::db::personal_lists::sync_chapter_flag_to_default_marks(
                &tx,
                chapter_id,
                work_id,
                true,
                marked_at.max(now),
            );
        }
        report.imported_marks += 1;
    }

    // 3.5) 导入完整自定义个人清单（BackupPersonalList, tag 109）
    for plist in &backup.backup_personal_lists {
        let clean_name = plist.name.trim();
        if clean_name.is_empty() {
            continue;
        }
        let clean_slug = plist
            .slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let color = crate::db::personal_lists::normalize_color_key(&plist.color_key);
        let icon = crate::db::personal_lists::normalize_icon_key(&plist.icon_key);

        let existing_id: Option<i64> = if let Some(ref slug) = clean_slug {
            tx.query_row(
                "SELECT id FROM personal_lists WHERE slug = ?1",
                [slug],
                |r| r.get(0),
            )
            .optional()?
        } else {
            tx.query_row(
                "SELECT id FROM personal_lists WHERE name = ?1 LIMIT 1",
                [clean_name],
                |r| r.get(0),
            )
            .optional()?
        };

        let lid = if let Some(id) = existing_id {
            tx.execute(
                "UPDATE personal_lists SET name = ?1, color_key = ?2, icon_key = ?3, deleted_at = NULL, updated_at = ?4 WHERE id = ?5",
                params![clean_name, color, icon, now, id],
            )?;
            id
        } else {
            let uid = clean_slug
                .as_deref()
                .map(|s| format!("preset:{s}"))
                .unwrap_or_else(new_sync_uid);
            let created = if plist.created_at > 0 {
                plist.created_at
            } else {
                now
            };
            tx.execute(
                "INSERT INTO personal_lists (sync_uid, slug, name, color_key, icon_key, sort_order, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)",
                params![
                    uid,
                    clean_slug,
                    clean_name,
                    color,
                    icon,
                    i64::from(plist.sort_order),
                    created,
                    now
                ],
            )?;
            tx.last_insert_rowid()
        };

        for item in &plist.items {
            if item.source_id != 0 {
                continue;
            }
            let added_at = item.added_at.max(1);
            if let Some(ref ch_url) = item.chapter_url {
                let norm_ch = normalize_rel_path(ch_url);
                if let Some((cid, wid)) = find_local_chapter_id(&tx, None, None, Some(&norm_ch))? {
                    tx.execute(
                        "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
                         VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, NULL)
                         ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                            note = CASE WHEN TRIM(excluded.note) != '' THEN excluded.note ELSE personal_list_items.note END,
                            added_at = MAX(personal_list_items.added_at, excluded.added_at),
                            updated_at = MAX(personal_list_items.updated_at, excluded.updated_at),
                            deleted_at = NULL",
                        params![lid, wid, cid, item.note.trim(), added_at, now],
                    )?;
                    let _ = crate::db::personal_lists::sync_default_marks_to_chapter_flag(
                        &tx, lid, cid, wid, true, now,
                    );
                    report.imported_marks += 1;
                }
            } else {
                let norm_work = normalize_rel_path(&item.manga_url);
                if let Some(wid) = find_local_work_id(&tx, None, Some(&norm_work))? {
                    tx.execute(
                        "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
                         VALUES (?1, ?2, NULL, 0, ?3, ?4, ?5, NULL)
                         ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                            note = CASE WHEN TRIM(excluded.note) != '' THEN excluded.note ELSE personal_list_items.note END,
                            added_at = MAX(personal_list_items.added_at, excluded.added_at),
                            updated_at = MAX(personal_list_items.updated_at, excluded.updated_at),
                            deleted_at = NULL",
                        params![lid, wid, item.note.trim(), added_at, now],
                    )?;
                    report.imported_marks += 1;
                }
            }
        }
    }

    // 3.8) 导入三层本地子文件夹元数据（BackupLocalFolder, tag 110）
    for folder in &backup.backup_local_folders {
        let norm_rel = normalize_rel_path(&folder.folder_rel_path);
        if norm_rel.is_empty() {
            continue;
        }
        let Some((folder_id, _)) = find_local_folder_id(&tx, None, Some(&norm_rel))? else {
            report.unmatched.push(TachibkUnmatchedItem {
                kind: "folder".to_string(),
                rel_path: norm_rel,
                title: folder.translated_title.clone().unwrap_or_default(),
                reason: "电脑本机书库未找到对应相对路径的子文件夹".to_string(),
            });
            continue;
        };

        let (local_trans, local_order): (Option<String>, i64) = tx.query_row(
            "SELECT translated_title, custom_order FROM chapter_folders WHERE id = ?1",
            [folder_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;

        let incoming_trans = folder
            .translated_title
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

        let merged_order = match folder.custom_order {
            Some(co) if co > 0 && local_order == 0 => co,
            _ => local_order,
        };

        let mut cover_path_opt: Option<String> = None;
        let mut cover_hash_opt: Option<String> = None;
        if let Some(ref cov_bytes) = folder.custom_cover {
            if !cov_bytes.is_empty() {
                if let Ok(hash) = store_sync_cover(thumb_cache, cov_bytes) {
                    let key = format!("folder_{folder_id}_custom");
                    let cpath = thumb_cache.cover_cache_path(&key);
                    if std::fs::write(&cpath, cov_bytes).is_ok() {
                        cover_path_opt = Some(cpath.display().to_string());
                        cover_hash_opt = Some(hash);
                        report.imported_covers += 1;
                    }
                }
            }
        }
        let cov_src_rel = folder
            .cover_source_chapter_rel
            .as_deref()
            .map(normalize_rel_path)
            .filter(|s| !s.is_empty());
        let cov_src_page = folder.cover_source_page_index.filter(|&p| p >= 0);
        let has_cov = cover_hash_opt.is_some() || (cov_src_rel.is_some() && cov_src_page.is_some());

        tx.execute(
            "UPDATE chapter_folders
             SET translated_title = ?1,
                 title_updated_at = CASE WHEN ?2 = 1 THEN ?3 ELSE title_updated_at END,
                 custom_order = ?4,
                 custom_order_updated_at = CASE WHEN ?4 != custom_order THEN ?3 ELSE custom_order_updated_at END,
                 custom_cover_path = COALESCE(?5, custom_cover_path),
                 custom_cover_hash = COALESCE(?6, custom_cover_hash),
                 cover_source_chapter_rel = COALESCE(?7, cover_source_chapter_rel),
                 cover_source_page_index = COALESCE(?8, cover_source_page_index),
                 custom_cover_updated_at = CASE WHEN ?9 = 1 THEN ?3 ELSE custom_cover_updated_at END,
                 updated_at = MAX(updated_at, ?3)
             WHERE id = ?10",
            params![
                merged_trans,
                i64::from(trans_updated),
                now,
                merged_order,
                cover_path_opt,
                cover_hash_opt,
                cov_src_rel,
                cov_src_page,
                i64::from(has_cov),
                folder_id,
            ],
        )?;
        report.updated_folders += 1;
        if trans_updated {
            report.updated_translations += 1;
        }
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
                    completed = CASE
                        WHEN excluded.state_version > state_version
                          OR (excluded.state_version = state_version AND excluded.state_actor > state_actor)
                        THEN excluded.completed
                        ELSE completed
                    END,
                    state_version = MAX(state_version, excluded.state_version),
                    state_actor = CASE
                        WHEN excluded.state_version > state_version
                          OR (excluded.state_version = state_version AND excluded.state_actor > state_actor)
                        THEN excluded.state_actor
                        ELSE state_actor
                    END,
                    hidden = CASE
                        WHEN excluded.hidden = 0 THEN 0
                        ELSE hidden
                    END,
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

            // 若该永久记录指向本地篇目，同步补齐时长桶、历史时间及显式未读投影
            if rec.source_id == 0 {
                let norm_rel = normalize_rel_path(&rec.chapter_url);
                if let Some((chapter_id, _)) =
                    find_local_chapter_id(&tx, None, None, Some(&norm_rel))?
                {
                    let (eff_comp, eff_sv): (i64, i64) = tx
                        .query_row(
                            "SELECT completed, state_version FROM reading_ledger WHERE record_key = ?1",
                            [&rec.record_key],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .unwrap_or((i64::from(rec.completed), rec.state_version));
                    if eff_sv > 0 && eff_comp == 0 {
                        // 仅把仍处于已读态的旧记录压回未读，绝不误清未读态下已翻到的在读页码
                        tx.execute(
                            "UPDATE chapters
                             SET is_read = 0,
                                 read_page = 0,
                                 marked_read_at = NULL,
                                 updated_at = MAX(updated_at, ?1)
                             WHERE id = ?2 AND is_read = 1",
                            params![now, chapter_id],
                        )?;
                    }
                    if rec.read_at > 0 && !rec.hidden {
                        tx.execute(
                            "UPDATE chapters
                             SET last_read_at = MAX(COALESCE(last_read_at, 0), ?1),
                                 last_opened_at = MAX(COALESCE(last_opened_at, 0), ?1),
                                 history_hidden_at = NULL,
                                 updated_at = MAX(updated_at, ?2)
                             WHERE id = ?3",
                            params![rec.read_at, now, chapter_id],
                        )?;
                    }
                    if rec.read_duration > 0 {
                        // 与主章节历史统一写入同一 'mihon-tachibk' 桶并取 MAX，绝不再拆出 'mihon-ledger' 引发 2x/6x 膨胀
                        tx.execute(
                            "INSERT INTO reading_duration_buckets (chapter_id, client_id, duration_ms, updated_at)
                             VALUES (?1, 'mihon-tachibk', ?2, ?3)
                             ON CONFLICT(chapter_id, client_id) DO UPDATE SET
                                duration_ms = MAX(duration_ms, excluded.duration_ms),
                                updated_at = excluded.updated_at",
                            params![chapter_id, rec.read_duration, now],
                        )?;
                    }
                }
            }
        }
    }

    tx.commit()?;
    Ok(report)
}

/// 将 Mienna 本地库全量状态导出为标准 Mihon Vienna `.tachibk`（gzip + Protobuf），可直接喂给手机恢复。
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

    // 2) 各篇目累计阅读时长（复用 O(N) 线性扫描 + mihon-* 累计桶 MAX 去重）
    let dur_map = crate::db::personal_lists::load_effective_local_durations(conn)?;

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
                // L3a 修复：绝不用 chapters.updated_at 冒充阅读历史时间，无真实阅读时间时导出 0
                history.push(TachibkHistory {
                    url: c_rel,
                    last_read: last_read_at.unwrap_or(0),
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

    // 5) 完整自定义个人清单（BackupPersonalList, tag 109）
    let mut backup_personal_lists = Vec::new();
    {
        let mut pl_stmt = conn.prepare(
            "SELECT id, slug, name, color_key, icon_key, sort_order, created_at
             FROM personal_lists
             WHERE deleted_at IS NULL
             ORDER BY sort_order ASC, id ASC",
        )?;
        type PersonalListRow = (i64, Option<String>, String, String, String, i64, i64);
        let lists: Vec<PersonalListRow> = pl_stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        for (lid, slug, name, color_key, icon_key, sort_order, created_at) in lists {
            let mut item_stmt = conn.prepare(
                "SELECT w.rel_path, c.rel_path, i.note, i.added_at
                 FROM personal_list_items i
                 JOIN works w ON w.id = i.work_id AND w.deleted_at IS NULL
                 LEFT JOIN chapters c ON c.id = i.chapter_id AND c.deleted_at IS NULL
                 WHERE i.list_id = ?1 AND i.deleted_at IS NULL
                   AND (i.chapter_id IS NULL OR c.id IS NOT NULL)",
            )?;
            let items: Vec<TachibkPersonalListItem> = item_stmt
                .query_map([lid], |r| {
                    Ok(TachibkPersonalListItem {
                        source_id: 0,
                        manga_url: r.get(0)?,
                        chapter_url: r.get(1)?,
                        note: r.get(2)?,
                        added_at: r.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            backup_personal_lists.push(TachibkPersonalList {
                name,
                slug,
                color_key,
                icon_key,
                sort_order: sort_order as i32,
                created_at,
                items,
            });
        }
    }

    // 6) 永久阅读账本（tag 108）
    let reading_ledger = {
        let mut l_stmt = conn.prepare(
            "SELECT record_key, work_key, source_id, manga_url, manga_title,
                    chapter_url, chapter_name, read_at, read_duration,
                    has_read_activity, completed, state_version, state_actor, hidden
             FROM reading_ledger",
        )?;
        let records: Vec<TachibkReadingRecord> = l_stmt
            .query_map([], |r| {
                Ok(TachibkReadingRecord {
                    record_key: r.get(0)?,
                    work_key: r.get(1)?,
                    source_id: r.get(2)?,
                    manga_url: r.get(3)?,
                    manga_title: r.get(4)?,
                    chapter_url: r.get(5)?,
                    chapter_name: r.get(6)?,
                    read_at: r.get(7)?,
                    read_duration: r.get(8)?,
                    has_read_activity: r.get::<_, i64>(9)? != 0,
                    completed: r.get::<_, i64>(10)? != 0,
                    state_version: r.get(11)?,
                    state_actor: r.get(12)?,
                    hidden: r.get::<_, i64>(13)? != 0,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        if records.is_empty() {
            None
        } else {
            Some(TachibkReadingLedger {
                schema_version: 1,
                records,
            })
        }
    };

    // 6.5) 导出三层子文件夹元数据（BackupLocalFolder, tag 110）
    let mut backup_local_folders = Vec::new();
    {
        let mut f_stmt = conn.prepare(
            "SELECT w.rel_path, f.rel_path, f.translated_title, f.custom_order,
                    f.custom_cover_hash, f.custom_cover_path, f.local_cover_path,
                    f.cover_source_chapter_rel, f.cover_source_page_index, f.updated_at
             FROM chapter_folders f
             JOIN works w ON w.id = f.work_id AND w.deleted_at IS NULL
             WHERE f.deleted_at IS NULL
             ORDER BY f.rel_path ASC",
        )?;
        let rows = f_stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<String>>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, Option<i64>>(8)?,
                r.get::<_, i64>(9)?,
            ))
        })?;
        for row in rows.flatten() {
            let (
                manga_url,
                folder_rel_path,
                translated_title,
                custom_order,
                cover_hash,
                custom_cover_path,
                local_cover_path,
                cover_source_chapter_rel,
                cover_source_page_index,
                updated_at,
            ) = row;
            let mut custom_cover = None;
            if let Some(ref h) = cover_hash {
                if let Ok(Some(bytes)) = load_sync_cover(thumb_cache, h) {
                    if !bytes.is_empty() {
                        custom_cover = Some(bytes);
                    }
                }
            }
            if custom_cover.is_none() {
                for p_opt in [&local_cover_path, &custom_cover_path] {
                    if let Some(p) = p_opt {
                        if let Ok(bytes) = std::fs::read(p) {
                            if !bytes.is_empty() {
                                custom_cover = Some(bytes);
                                break;
                            }
                        }
                    }
                }
            }
            backup_local_folders.push(TachibkLocalFolder {
                manga_url,
                folder_rel_path,
                translated_title: translated_title
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                custom_order: (custom_order > 0).then_some(custom_order),
                custom_cover,
                cover_source_chapter_rel,
                cover_source_page_index,
                updated_at,
            });
        }
    }

    let backup = TachibkBackup {
        backup_manga,
        backup_categories,
        backup_sources: vec![TachibkSource {
            name: "Local source".to_string(),
            source_id: 0,
        }],
        backup_marks,
        reading_ledger,
        backup_personal_lists,
        backup_local_folders,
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

    #[test]
    fn tachibk_roundtrips_personal_lists_tag_109() {
        let tmp_src = tempdir().unwrap();
        let tmp_dst = tempdir().unwrap();
        let db_src = Database::open(tmp_src.path().join("src.db")).unwrap();
        let db_dst = Database::open(tmp_dst.path().join("dst.db")).unwrap();
        let cache_src = ThumbnailCache::new(tmp_src.path().join("cache")).unwrap();
        let cache_dst = ThumbnailCache::new(tmp_dst.path().join("cache")).unwrap();
        let t0 = 1_700_000_000_000i64;

        for db in [&db_src, &db_dst] {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/M', 'M', 1, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistP', 0, 'ArtistP', ?3, ?3)",
                params![new_sync_uid(), rid, t0],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistP/Vol1.cbz', 'zip', 'Vol1.cbz', 15, ?3, ?3)",
                params![new_sync_uid(), wid, t0],
            )
            .unwrap();
        }

        // 在源库创建自定义清单并加入作品级与篇目级条目
        {
            let mut conn = db_src.get_conn().unwrap();
            let pl = crate::db::personal_lists::create_personal_list(
                &conn,
                "神作归档",
                Some("rose"),
                Some("star"),
            )
            .unwrap();
            crate::db::personal_lists::set_work_personal_lists(
                &mut conn,
                1,
                &[pl.id],
                Some("整作者神作"),
            )
            .unwrap();
            crate::db::personal_lists::set_chapter_personal_lists(
                &mut conn,
                1,
                &[pl.id],
                Some("必看单篇"),
            )
            .unwrap();
        }

        let exported = {
            let conn = db_src.get_conn().unwrap();
            export_tachibk_bytes(&conn, &cache_src).unwrap()
        };
        let mut dst_conn = db_dst.get_conn().unwrap();
        let report = import_tachibk_bytes(&mut dst_conn, &cache_dst, &exported).unwrap();
        assert!(report.imported_marks >= 2);

        let lists = crate::db::personal_lists::list_personal_lists(&dst_conn).unwrap();
        let imported = lists.iter().find(|l| l.name == "神作归档").unwrap();
        assert_eq!(imported.color_key, "rose");
        assert_eq!(imported.icon_key, "star");
        assert_eq!(imported.item_count, 2);
        let items = crate::db::personal_lists::list_personal_list_items(
            &dst_conn,
            Some(imported.id),
            None,
            None,
        )
        .unwrap();
        assert!(items
            .iter()
            .any(|i| i.chapter_id.is_none() && i.note == "整作者神作"));
        assert!(items
            .iter()
            .any(|i| i.chapter_id == Some(1) && i.note == "必看单篇"));
    }

    #[test]
    fn tachibk_import_no_fake_lra_no_duration_double_and_respects_explicit_unread() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("m.db")).unwrap();
        let cache = ThumbnailCache::new(dir.path().join("c")).unwrap();
        let t0 = 1_790_000_000_000i64;
        {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/r', 'r', 0, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistA', 0, 'ArtistA', ?3, ?3)",
                params![new_sync_uid(), rid, t0],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            // Book 1: completely unread locally
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistA/Unread.cbz', 'zip', 'Unread.cbz', 20, ?3, ?3)",
                params![new_sync_uid(), wid, t0],
            )
            .unwrap();
            // Book 2: previously stale-marked read locally, will receive explicit unread (state_version=10, completed=false)
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, marked_read_at, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistA/FalseRead.cbz', 'zip', 'FalseRead.cbz', 820, 819, 1, ?3, ?3, ?3)",
                params![new_sync_uid(), wid, t0],
            )
            .unwrap();
        }

        let bk = TachibkBackup {
            backup_manga: vec![TachibkManga {
                source: 0,
                url: "ArtistA".to_string(),
                title: "ArtistA".to_string(),
                chapters: vec![
                    TachibkChapter {
                        url: "ArtistA/Unread.cbz".to_string(),
                        name: "Unread".to_string(),
                        read: false,
                        last_page_read: 0,
                        total_pages: 20,
                        last_modified_at: 1_797_700_000, // metadata scan mtime must NOT become last_read_at!
                        ..Default::default()
                    },
                    TachibkChapter {
                        url: "ArtistA/FalseRead.cbz".to_string(),
                        name: "FalseRead".to_string(),
                        read: false,
                        last_page_read: 0,
                        total_pages: 820,
                        ..Default::default()
                    },
                ],
                history: vec![TachibkHistory {
                    url: "ArtistA/FalseRead.cbz".to_string(),
                    last_read: 1_797_355_403_000,
                    read_duration: 154_587,
                }],
                ..Default::default()
            }],
            reading_ledger: Some(TachibkReadingLedger {
                schema_version: 1,
                records: vec![TachibkReadingRecord {
                    record_key: "record:false_read".to_string(),
                    work_key: "work:0:7:ArtistA".to_string(),
                    source_id: 0,
                    manga_url: "ArtistA".to_string(),
                    manga_title: "ArtistA".to_string(),
                    chapter_url: "ArtistA/FalseRead.cbz".to_string(),
                    chapter_name: "FalseRead".to_string(),
                    read_at: 1_797_355_403_000,
                    read_duration: 154_587,
                    has_read_activity: true,
                    completed: false,
                    state_version: 10,
                    state_actor: "migration-fix".to_string(),
                    hidden: false,
                    ..Default::default()
                }],
            }),
            ..Default::default()
        };
        let mut raw = Vec::new();
        bk.encode(&mut raw).unwrap();
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(&raw).unwrap();
        let gz = enc.finish().unwrap();

        let mut conn = db.get_conn().unwrap();
        import_tachibk_bytes(&mut conn, &cache, &gz).unwrap();

        // 1. Unread chapter must keep last_read_at = NULL (never stamped with last_modified_at)
        let unread_lra: Option<i64> = conn
            .query_row(
                "SELECT last_read_at FROM chapters WHERE rel_path = 'ArtistA/Unread.cbz'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(unread_lra, None);

        // 2. Explicit unread must clear chapters.is_read & read_page
        let (fr_read, fr_page, fr_mr): (i64, i64, Option<i64>) = conn
            .query_row(
                "SELECT is_read, read_page, marked_read_at FROM chapters WHERE rel_path = 'ArtistA/FalseRead.cbz'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((fr_read, fr_page, fr_mr), (0, 0, None));

        // 3. Duration must NOT be doubled into two buckets ('mihon-tachibk' + 'mihon-ledger')
        let bucket_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM reading_duration_buckets",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(bucket_cnt, 1);
        let overview = crate::db::personal_lists::get_reading_overview(&conn).unwrap();
        assert_eq!(overview.total_read_duration_ms, 154_587);
    }

    #[test]
    fn tachibk_roundtrips_local_folders_tag_110() {
        let tmp_src = tempdir().unwrap();
        let tmp_dst = tempdir().unwrap();
        let db_src = Database::open(tmp_src.path().join("src.db")).unwrap();
        let db_dst = Database::open(tmp_dst.path().join("dst.db")).unwrap();
        let cache_src = ThumbnailCache::new(tmp_src.path().join("cache")).unwrap();
        let cache_dst = ThumbnailCache::new(tmp_dst.path().join("cache")).unwrap();
        let t0 = 1_700_000_000_000i64;

        for db in [&db_src, &db_dst] {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/M', 'M', 1, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistF', 0, 'ArtistF', ?3, ?3)",
                params![new_sync_uid(), rid, t0],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapter_folders (sync_uid, work_id, rel_path, original_title, created_at, updated_at)
                 VALUES (?1, ?2, 'ArtistF/MultiEp', 'MultiEp', ?3, ?3)",
                params![new_sync_uid(), wid, t0],
            )
            .unwrap();
        }

        // 在源库写入文件夹译名、自定义排序与封面
        let cov_bytes = b"RIFF\x18\x00\x00\x00WEBPfakefolderimg";
        let cov_hash = store_sync_cover(&cache_src, cov_bytes).unwrap();
        {
            let conn = db_src.get_conn().unwrap();
            conn.execute(
                "UPDATE chapter_folders
                 SET translated_title = '多话连载译名',
                     custom_order = 3,
                     custom_cover_hash = ?1,
                     cover_source_chapter_rel = 'ArtistF/MultiEp/001.cbz',
                     cover_source_page_index = 2,
                     custom_cover_updated_at = ?2,
                     updated_at = ?2
                 WHERE rel_path = 'ArtistF/MultiEp'",
                params![cov_hash, t0 + 5000],
            )
            .unwrap();
        }

        let exported = {
            let conn = db_src.get_conn().unwrap();
            export_tachibk_bytes(&conn, &cache_src).unwrap()
        };

        let mut dst_conn = db_dst.get_conn().unwrap();
        let rep = import_tachibk_bytes(&mut dst_conn, &cache_dst, &exported).unwrap();
        assert_eq!(rep.updated_folders, 1);
        assert_eq!(rep.updated_translations, 1);
        assert_eq!(rep.imported_covers, 1);

        let (trans, order, ch_rel, page_idx, hash): (
            Option<String>,
            i64,
            Option<String>,
            Option<i64>,
            Option<String>,
        ) = dst_conn
            .query_row(
                "SELECT translated_title, custom_order, cover_source_chapter_rel, cover_source_page_index, custom_cover_hash
                 FROM chapter_folders WHERE rel_path = 'ArtistF/MultiEp'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(trans.as_deref(), Some("多话连载译名"));
        assert_eq!(order, 3);
        assert_eq!(ch_rel.as_deref(), Some("ArtistF/MultiEp/001.cbz"));
        assert_eq!(page_idx, Some(2));
        assert!(hash.is_some());
    }

    #[test]
    fn tachibk_import_restores_hidden_history_visibility() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("hist_restore.db")).unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();
        let t0 = now_unix_ms() - 60_000;

        let chapter_id: i64 = {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
                 VALUES ('/lib', 'Lib', 0, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
                 VALUES ('w-hr-1', ?1, 'ArtistH', 0, 'ArtistH', ?2, ?2)",
                params![rid, t0],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapters (
                    sync_uid, work_id, rel_path, source_type, original_title,
                    page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at
                 ) VALUES ('c-hr-1', ?1, 'ArtistH/Ep1.cbz', 'zip', 'Ep1', 20, 8, 0, ?2, ?2, ?2, ?2)",
                params![wid, t0],
            )
            .unwrap();
            let cid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO reading_ledger (
                    record_key, work_key, source_id, manga_url, manga_title,
                    chapter_url, chapter_name, read_at, read_duration,
                    has_read_activity, completed, state_version, state_actor, hidden, updated_at
                 ) VALUES (
                    'local:ArtistH/Ep1.cbz', 'local:ArtistH', 0, 'ArtistH', 'ArtistH',
                    'ArtistH/Ep1.cbz', 'Ep1', ?1, 120000, 1, 0, 0, '', 0, ?1
                 )",
                [t0],
            )
            .unwrap();
            cid
        };

        // 1) 清空历史前导出标准 .tachibk 备份
        let backup_bytes = {
            let conn = db.get_conn().unwrap();
            export_tachibk_bytes(&conn, &cache).unwrap()
        };

        // 2) 清空全部历史（写入 chapters.history_hidden_at 与 reading_ledger.hidden = 1）
        {
            let mut conn = db.get_conn().unwrap();
            crate::db::personal_lists::clear_all_history(&mut conn).unwrap();
            let before = crate::db::personal_lists::list_unified_history(&conn, None, 20)
                .unwrap();
            assert!(before.items.is_empty(), "清空后统一历史应为空");
        }

        // 3) 还原备份后，chapters.history_hidden_at 应归 NULL、reading_ledger.hidden 归 0，且统一历史重新可见
        {
            let mut conn = db.get_conn().unwrap();
            import_tachibk_bytes(&mut conn, &cache, &backup_bytes).unwrap();
            let hidden_at: Option<i64> = conn
                .query_row(
                    "SELECT history_hidden_at FROM chapters WHERE id = ?1",
                    [chapter_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(hidden_at, None, "还原 .tachibk 后应清除 history_hidden_at");

            let ledger_hidden: i64 = conn
                .query_row(
                    "SELECT hidden FROM reading_ledger WHERE record_key = 'local:ArtistH/Ep1.cbz'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(ledger_hidden, 0, "还原 .tachibk 后非隐藏账本记录应恢复可见");

            let after = crate::db::personal_lists::list_unified_history(&conn, None, 20)
                .unwrap();
            assert_eq!(after.items.len(), 1, "还原后统一历史应重新显示该篇目");
        }
    }

    #[test]
    fn tachibk_import_explicit_unread_preserves_in_progress_page() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("eu_tachibk.db")).unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();
        let t0 = now_unix_ms() - 60_000;

        let (cid_prog, cid_old_read): (i64, i64) = {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
                 VALUES ('/lib', 'Lib', 0, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
                 VALUES ('w-eut-1', ?1, 'ArtistT', 0, 'ArtistT', ?2, ?2)",
                params![rid, t0],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapters (
                    sync_uid, work_id, rel_path, source_type, original_title,
                    page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at
                 ) VALUES ('c-eut-1', ?1, 'ArtistT/InProg.cbz', 'zip', 'InProg', 40, 19, 0, ?2, ?2, ?2, ?2)",
                params![wid, t0],
            )
            .unwrap();
            let c1 = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapters (
                    sync_uid, work_id, rel_path, source_type, original_title,
                    page_count, read_page, is_read, last_read_at, marked_read_at, created_at, updated_at
                 ) VALUES ('c-eut-2', ?1, 'ArtistT/OldRead.cbz', 'zip', 'OldRead', 40, 39, 1, ?2, ?2, ?2, ?2)",
                params![wid, t0],
            )
            .unwrap();
            let c2 = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO reading_ledger (
                    record_key, work_key, source_id, manga_url, manga_title,
                    chapter_url, chapter_name, read_at, read_duration,
                    has_read_activity, completed, state_version, state_actor, hidden, updated_at
                 ) VALUES (
                    'record:eut1', 'work:0:t', 0, 'ArtistT', 'ArtistT',
                    'ArtistT/InProg.cbz', 'InProg', ?1, 30000, 1, 0, 20, 'migration-fix-20261221', 0, ?1
                 )",
                [t0],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reading_ledger (
                    record_key, work_key, source_id, manga_url, manga_title,
                    chapter_url, chapter_name, read_at, read_duration,
                    has_read_activity, completed, state_version, state_actor, hidden, updated_at
                 ) VALUES (
                    'record:eut2', 'work:0:t', 0, 'ArtistT', 'ArtistT',
                    'ArtistT/OldRead.cbz', 'OldRead', ?1, 30000, 1, 0, 20, 'migration-fix-20261221', 0, ?1
                 )",
                [t0],
            )
            .unwrap();
            (c1, c2)
        };

        let bytes = {
            let conn = db.get_conn().unwrap();
            export_tachibk_bytes(&conn, &cache).unwrap()
        };

        {
            let mut conn = db.get_conn().unwrap();
            import_tachibk_bytes(&mut conn, &cache, &bytes).unwrap();
            let (r1, p1): (i64, i64) = conn
                .query_row(
                    "SELECT is_read, read_page FROM chapters WHERE id = ?1",
                    [cid_prog],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!((r1, p1), (0, 19), "显式未读且正在读的篇目导入 .tachibk 后不得清零页码");

            let (r2, p2): (i64, i64) = conn
                .query_row(
                    "SELECT is_read, read_page FROM chapters WHERE id = ?1",
                    [cid_old_read],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!((r2, p2), (0, 0), "旧已读篇目仍必须被显式未读压回未读 0 页");
        }
    }
}
