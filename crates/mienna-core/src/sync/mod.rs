pub mod relay;
pub mod scheduler;

use std::collections::HashMap;

/// 允许的最大时钟超前容差（5 分钟）：超过此阈值的远端未来时间戳将被钳位到当前时间，避免错误时钟锁死 LWW。
pub const MAX_FUTURE_SKEW_MS: i64 = 5 * 60 * 1000;

/// 钳位异常超前时间戳（保留 0 或负值原样，仅压平明显超前的未来时间）。
#[inline]
pub fn clamp_remote_ts(ts: i64, now: i64) -> i64 {
    if ts > now.saturating_add(MAX_FUTURE_SKEW_MS) {
        now
    } else {
        ts
    }
}

#[inline]
fn clamp_opt_remote_ts(ts: Option<i64>, now: i64) -> Option<i64> {
    ts.map(|v| clamp_remote_ts(v, now))
}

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

/// 按调用方声明的 SHA-256 哈希落盘同步封面：若远端传入 JPEG/PNG 等非 WebP 字节，
/// 仍按 `expected_hash` 命名落盘（内容转码为轻量 WebP），避免 DB 中的 `custom_cover_hash` 寻址落空。
pub fn store_sync_cover_for_hash(
    thumb_cache: &ThumbnailCache,
    expected_hash: &str,
    raw_bytes: &[u8],
) -> CoreResult<String> {
    if raw_bytes.is_empty() {
        return Err(CoreError::InvalidInput("自定义封面内容为空".to_string()));
    }
    let clean: String = expected_hash
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect::<String>()
        .to_ascii_lowercase();
    if clean.len() < 16 {
        return store_sync_cover(thumb_cache, raw_bytes);
    }
    let webp = if raw_bytes.len() >= 12 && &raw_bytes[0..4] == b"RIFF" && &raw_bytes[8..12] == b"WEBP"
    {
        raw_bytes.to_vec()
    } else {
        encode_thumbnail_webp(raw_bytes, 480, 720).unwrap_or_else(|_| raw_bytes.to_vec())
    };
    let path = thumb_cache.sync_cover_path(&clean);
    if !path.exists() {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, &webp)?;
    }
    Ok(clean)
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
    pub cover_source_chapter_rel: Option<String>,
    #[serde(default)]
    pub cover_source_page_index: Option<i64>,
    #[serde(default)]
    pub custom_cover_updated_at: i64,
    #[serde(default)]
    pub date_added: i64,
    #[serde(default)]
    pub title_updated_at: i64,
    #[serde(default)]
    pub favorite_updated_at: i64,
    #[serde(default)]
    pub notes_updated_at: i64,
    #[serde(default)]
    pub reader_prefs_updated_at: i64,
    #[serde(default)]
    pub chapter_sort_mode: Option<String>,
    #[serde(default)]
    pub chapter_sort_dir: Option<String>,
    #[serde(default)]
    pub chapter_display_mode: Option<String>,
    #[serde(default)]
    pub chapter_prefs_updated_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
}

/// 三层本地子文件夹（多话作品壳）增量同步记录（可选扩展字段，100% 向后兼容旧版客户端）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderSyncRecord {
    pub sync_uid: String,
    pub work_sync_uid: String,
    pub rel_path: String,
    pub original_title: String,
    pub translated_title: Option<String>,
    #[serde(default)]
    pub title_updated_at: i64,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub cover_source_chapter_rel: Option<String>,
    #[serde(default)]
    pub cover_source_page_index: Option<i64>,
    #[serde(default)]
    pub custom_cover_updated_at: i64,
    #[serde(default)]
    pub custom_order: i64,
    #[serde(default)]
    pub custom_order_updated_at: i64,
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
    pub history_hidden_at: Option<i64>,
    #[serde(default)]
    pub history_visibility_updated_at: i64,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub cover_source_page_index: Option<i64>,
    #[serde(default)]
    pub custom_cover_updated_at: i64,
    #[serde(default)]
    pub custom_order: i64,
    #[serde(default)]
    pub custom_order_updated_at: i64,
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
    #[serde(default)]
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

/// 自定义个人清单定义（100% 对齐 Mihon `PersonalListStore`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonalListSyncRecord {
    pub sync_uid: Option<String>,
    pub slug: Option<String>,
    pub name: String,
    #[serde(default = "default_list_color")]
    pub color_key: String,
    #[serde(default = "default_list_icon")]
    pub icon_key: String,
    #[serde(default)]
    pub sort_order: i64,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

fn default_list_color() -> String {
    "amber".to_string()
}

fn default_list_icon() -> String {
    "flag".to_string()
}

fn default_true() -> bool {
    true
}

/// 自定义个人清单条目（同时支持作品级 `chapter_* == None` 与篇目级 + 备注 + 删除墓碑）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonalListItemSyncRecord {
    pub list_sync_uid: Option<String>,
    pub list_slug: Option<String>,
    pub list_name: Option<String>,
    pub work_sync_uid: Option<String>,
    pub work_rel_path: Option<String>,
    pub chapter_sync_uid: Option<String>,
    pub chapter_rel_path: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub added_at: i64,
    #[serde(default)]
    pub deleted_at: Option<i64>,
    pub updated_at: i64,
}

/// 永久阅读账本同步记录（覆盖手机线上源、已删除文件及跨端历史可见性）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingLedgerSyncRecord {
    pub record_key: String,
    pub work_key: String,
    #[serde(default)]
    pub source_id: i64,
    pub manga_url: String,
    pub manga_title: String,
    pub chapter_url: String,
    pub chapter_name: String,
    #[serde(default)]
    pub read_at: i64,
    #[serde(default)]
    pub read_duration: i64,
    #[serde(default = "default_true")]
    pub has_read_activity: bool,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub state_version: i64,
    #[serde(default)]
    pub state_actor: String,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub visibility_updated_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

/// 作品级随机冷却同步记录（1 小时 / 50 部窗口）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RandomCooldownSyncRecord {
    pub work_sync_uid: Option<String>,
    pub work_rel_path: Option<String>,
    pub picked_at: i64,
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
    #[serde(default)]
    pub folders: Vec<FolderSyncRecord>,
    pub chapters: Vec<ChapterSyncRecord>,
    #[serde(default)]
    pub marks: Vec<MarkSyncRecord>,
    #[serde(default)]
    pub collections: Vec<CollectionSyncRecord>,
    #[serde(default)]
    pub collection_items: Vec<CollectionItemSyncRecord>,
    #[serde(default)]
    pub durations: Vec<DurationBucketSyncRecord>,
    #[serde(default)]
    pub personal_lists: Vec<PersonalListSyncRecord>,
    #[serde(default)]
    pub personal_list_items: Vec<PersonalListItemSyncRecord>,
    #[serde(default)]
    pub ledger_records: Vec<ReadingLedgerSyncRecord>,
    #[serde(default)]
    pub random_cooldowns: Vec<RandomCooldownSyncRecord>,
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
    pub cover_source_chapter_rel: Option<String>,
    #[serde(default)]
    pub cover_source_page_index: Option<i64>,
    #[serde(default)]
    pub custom_cover_updated_at: Option<i64>,
    #[serde(default)]
    pub date_added: Option<i64>,
    #[serde(default)]
    pub title_updated_at: Option<i64>,
    #[serde(default)]
    pub favorite_updated_at: Option<i64>,
    #[serde(default)]
    pub notes_updated_at: Option<i64>,
    #[serde(default)]
    pub reader_prefs_updated_at: Option<i64>,
    #[serde(default)]
    pub chapter_sort_mode: Option<String>,
    #[serde(default)]
    pub chapter_sort_dir: Option<String>,
    #[serde(default)]
    pub chapter_display_mode: Option<String>,
    #[serde(default)]
    pub chapter_prefs_updated_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IncomingFolderSync {
    pub sync_uid: Option<String>,
    pub rel_path: Option<String>,
    pub translated_title: Option<String>,
    #[serde(default)]
    pub title_updated_at: Option<i64>,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub cover_source_chapter_rel: Option<String>,
    #[serde(default)]
    pub cover_source_page_index: Option<i64>,
    #[serde(default)]
    pub custom_cover_updated_at: Option<i64>,
    #[serde(default)]
    pub custom_order: Option<i64>,
    #[serde(default)]
    pub custom_order_updated_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IncomingChapterSync {
    pub sync_uid: Option<String>,
    pub content_hash: Option<String>,
    pub rel_path: Option<String>,
    pub translated_title: Option<String>,
    #[serde(default)]
    pub page_count: Option<i64>,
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
    pub history_hidden_at: Option<i64>,
    #[serde(default)]
    pub history_visibility_updated_at: Option<i64>,
    #[serde(default)]
    pub custom_cover_hash: Option<String>,
    #[serde(default)]
    pub cover_source_page_index: Option<i64>,
    #[serde(default)]
    pub custom_cover_updated_at: Option<i64>,
    #[serde(default)]
    pub custom_order: Option<i64>,
    #[serde(default)]
    pub custom_order_updated_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SyncMergeRequest {
    pub client_id: String,
    #[serde(default = "default_client_name")]
    pub device_name: String,
    #[serde(default)]
    pub since: i64,
    #[serde(default)]
    pub works: Vec<IncomingWorkSync>,
    #[serde(default)]
    pub folders: Vec<IncomingFolderSync>,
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
    #[serde(default)]
    pub personal_lists: Vec<PersonalListSyncRecord>,
    #[serde(default)]
    pub personal_list_items: Vec<PersonalListItemSyncRecord>,
    #[serde(default)]
    pub ledger_records: Vec<ReadingLedgerSyncRecord>,
    #[serde(default)]
    pub random_cooldowns: Vec<RandomCooldownSyncRecord>,
}

fn default_client_name() -> String {
    "Mihon Client".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncMergeResponse {
    pub server_time: i64,
    pub applied_works: usize,
    #[serde(default)]
    pub applied_folders: usize,
    pub applied_chapters: usize,
    #[serde(default)]
    pub applied_marks: usize,
    #[serde(default)]
    pub applied_collections: usize,
    #[serde(default)]
    pub applied_durations: usize,
    #[serde(default)]
    pub applied_personal_lists: usize,
    #[serde(default)]
    pub applied_ledger_records: usize,
    #[serde(default)]
    pub applied_cooldowns: usize,
    pub unmatched_works: usize,
    #[serde(default)]
    pub unmatched_folders: usize,
    pub unmatched_chapters: usize,
    #[serde(default)]
    pub unmatched_details: Vec<UnmatchedSyncItem>,
    pub server_works: Vec<WorkSyncRecord>,
    #[serde(default)]
    pub server_folders: Vec<FolderSyncRecord>,
    pub server_chapters: Vec<ChapterSyncRecord>,
    #[serde(default)]
    pub server_marks: Vec<MarkSyncRecord>,
    #[serde(default)]
    pub server_collections: Vec<CollectionSyncRecord>,
    #[serde(default)]
    pub server_collection_items: Vec<CollectionItemSyncRecord>,
    #[serde(default)]
    pub server_durations: Vec<DurationBucketSyncRecord>,
    #[serde(default)]
    pub server_personal_lists: Vec<PersonalListSyncRecord>,
    #[serde(default)]
    pub server_personal_list_items: Vec<PersonalListItemSyncRecord>,
    #[serde(default)]
    pub server_ledger_records: Vec<ReadingLedgerSyncRecord>,
    #[serde(default)]
    pub server_random_cooldowns: Vec<RandomCooldownSyncRecord>,
    /// 本次合流中被远端更新或还原了作品主封面的本地 `work_id` 列表（仅进程内用于落盘目录 `cover.jpg`，不序列化到网络协议）。
    #[serde(skip)]
    pub cover_changed_work_ids: Vec<i64>,
    /// 本次合流中被远端更新或还原了子文件夹封面的本地 `folder_id` 列表（仅进程内用于落盘 `<作者>/<作品目录>/cover.jpg`）。
    #[serde(skip)]
    pub cover_changed_folder_ids: Vec<i64>,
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
                hidden_at, hidden_updated_at,
                custom_cover_hash, cover_source_chapter_rel, cover_source_page_index, custom_cover_updated_at,
                COALESCE(NULLIF(date_added, 0), created_at),
                title_updated_at, favorite_updated_at, notes_updated_at, reader_prefs_updated_at,
                chapter_sort_mode, chapter_sort_dir, chapter_display_mode, chapter_prefs_updated_at,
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
                cover_source_chapter_rel: r.get(12)?,
                cover_source_page_index: r.get(13)?,
                custom_cover_updated_at: r.get(14)?,
                date_added: r.get(15)?,
                title_updated_at: r.get(16)?,
                favorite_updated_at: r.get(17)?,
                notes_updated_at: r.get(18)?,
                reader_prefs_updated_at: r.get(19)?,
                chapter_sort_mode: Some(r.get::<_, String>(20)?),
                chapter_sort_dir: Some(r.get::<_, String>(21)?),
                chapter_display_mode: Some(r.get::<_, String>(22)?),
                chapter_prefs_updated_at: r.get(23)?,
                updated_at: r.get(24)?,
                deleted_at: r.get(25)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut f_stmt = conn.prepare(
        "SELECT f.sync_uid, w.sync_uid, f.rel_path, f.original_title, f.translated_title,
                f.title_updated_at,
                f.custom_cover_hash, f.cover_source_chapter_rel, f.cover_source_page_index, f.custom_cover_updated_at,
                f.custom_order, f.custom_order_updated_at,
                f.updated_at, f.deleted_at
         FROM chapter_folders f
         JOIN works w ON w.id = f.work_id
         WHERE f.updated_at > ?1
         ORDER BY f.updated_at ASC",
    )?;
    let folders = f_stmt
        .query_map([since], |r| {
            Ok(FolderSyncRecord {
                sync_uid: r.get(0)?,
                work_sync_uid: r.get(1)?,
                rel_path: r.get(2)?,
                original_title: r.get(3)?,
                translated_title: r.get(4)?,
                title_updated_at: r.get(5)?,
                custom_cover_hash: r.get(6)?,
                cover_source_chapter_rel: r.get(7)?,
                cover_source_page_index: r.get(8)?,
                custom_cover_updated_at: r.get(9)?,
                custom_order: r.get(10)?,
                custom_order_updated_at: r.get(11)?,
                updated_at: r.get(12)?,
                deleted_at: r.get(13)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut c_stmt = conn.prepare(
        "SELECT c.sync_uid, w.sync_uid, c.rel_path, c.content_hash,
                c.original_title, c.translated_title, c.page_count,
                c.read_page, c.is_read, c.bookmark, c.bookmark_updated_at,
                c.last_read_at, c.marked_read_at, c.last_opened_at,
                c.history_hidden_at, c.history_visibility_updated_at,
                c.custom_cover_hash, c.cover_source_page_index, c.custom_cover_updated_at,
                c.custom_order, c.custom_order_updated_at,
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
                history_hidden_at: r.get(14)?,
                history_visibility_updated_at: r.get(15)?,
                custom_cover_hash: r.get(16)?,
                cover_source_page_index: r.get(17)?,
                custom_cover_updated_at: r.get(18)?,
                custom_order: r.get(19)?,
                custom_order_updated_at: r.get(20)?,
                updated_at: r.get(21)?,
                deleted_at: r.get(22)?,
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

    // 自定义个人清单定义与条目（含作品级/篇目级与墓碑）
    let mut pl_stmt = conn.prepare(
        "SELECT sync_uid, slug, name, color_key, icon_key, sort_order, created_at, deleted_at, updated_at
         FROM personal_lists
         WHERE updated_at > ?1
         ORDER BY sort_order ASC, id ASC",
    )?;
    let personal_lists = pl_stmt
        .query_map([since], |r| {
            Ok(PersonalListSyncRecord {
                sync_uid: Some(r.get::<_, String>(0)?),
                slug: r.get(1)?,
                name: r.get(2)?,
                color_key: r.get(3)?,
                icon_key: r.get(4)?,
                sort_order: r.get(5)?,
                created_at: r.get(6)?,
                deleted_at: r.get(7)?,
                updated_at: r.get(8)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut pli_stmt = conn.prepare(
        "SELECT pl.sync_uid, pl.slug, pl.name,
                w.sync_uid, w.rel_path,
                c.sync_uid, c.rel_path,
                pli.note, pli.added_at, pli.deleted_at, pli.updated_at
         FROM personal_list_items pli
         JOIN personal_lists pl ON pl.id = pli.list_id
         JOIN works w ON w.id = pli.work_id
         LEFT JOIN chapters c ON c.id = pli.chapter_id
         WHERE pli.updated_at > ?1 AND w.deleted_at IS NULL
         ORDER BY pli.updated_at ASC",
    )?;
    let personal_list_items = pli_stmt
        .query_map([since], |r| {
            Ok(PersonalListItemSyncRecord {
                list_sync_uid: Some(r.get::<_, String>(0)?),
                list_slug: r.get(1)?,
                list_name: Some(r.get::<_, String>(2)?),
                work_sync_uid: Some(r.get::<_, String>(3)?),
                work_rel_path: Some(r.get::<_, String>(4)?),
                chapter_sync_uid: r.get(5)?,
                chapter_rel_path: r.get(6)?,
                note: r.get(7)?,
                added_at: r.get(8)?,
                deleted_at: r.get(9)?,
                updated_at: r.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 永久阅读账本记录
    let mut ledger_stmt = conn.prepare(
        "SELECT record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor,
                hidden, visibility_updated_at, updated_at
         FROM reading_ledger
         WHERE updated_at > ?1
         ORDER BY updated_at ASC",
    )?;
    let ledger_records = ledger_stmt
        .query_map([since], |r| {
            Ok(ReadingLedgerSyncRecord {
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
                visibility_updated_at: r.get(14)?,
                updated_at: r.get(15)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 随机冷却池（仅同步 1 小时窗口内最新的 50 条）
    let cooldown_cutoff = server_time - 60 * 60 * 1000;
    let mut cd_stmt = conn.prepare(
        "SELECT w.sync_uid, w.rel_path, rc.picked_at
         FROM random_cooldown rc
         JOIN works w ON w.id = rc.work_id
         WHERE rc.picked_at >= ?1 AND w.deleted_at IS NULL
         ORDER BY rc.picked_at DESC
         LIMIT 50",
    )?;
    let random_cooldowns = cd_stmt
        .query_map([cooldown_cutoff], |r| {
            Ok(RandomCooldownSyncRecord {
                work_sync_uid: Some(r.get::<_, String>(0)?),
                work_rel_path: Some(r.get::<_, String>(1)?),
                picked_at: r.get(2)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(SyncChangesResponse {
        server_time,
        works,
        folders,
        chapters,
        marks,
        collections,
        collection_items,
        durations,
        personal_lists,
        personal_list_items,
        ledger_records,
        random_cooldowns,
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

pub(crate) fn find_local_folder_id(
    conn: &Connection,
    sync_uid: Option<&str>,
    rel_path: Option<&str>,
) -> CoreResult<Option<(i64, i64)>> {
    if let Some(uid) = sync_uid.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(pair) = conn
            .query_row(
                "SELECT id, work_id FROM chapter_folders WHERE sync_uid = ?1 AND deleted_at IS NULL",
                [uid],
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
                "SELECT id, work_id FROM chapter_folders WHERE rel_path = ?1 AND deleted_at IS NULL LIMIT 1",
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
    let mut applied_folders = 0usize;
    let mut applied_chapters = 0usize;
    let mut applied_marks = 0usize;
    let mut applied_collections = 0usize;
    let mut applied_durations = 0usize;
    let mut applied_personal_lists = 0usize;
    let mut applied_ledger_records = 0usize;
    let mut applied_cooldowns = 0usize;
    let mut unmatched_works = 0usize;
    let mut unmatched_folders = 0usize;
    let mut unmatched_chapters = 0usize;
    let mut unmatched_details: Vec<UnmatchedSyncItem> = Vec::new();
    let mut cover_changed_work_ids: Vec<i64> = Vec::new();
    let mut cover_changed_folder_ids: Vec<i64> = Vec::new();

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
            local_cover_rel,
            local_cover_page,
            local_cover_updated,
            local_date_added,
            local_title_updated,
            local_fav_updated,
            local_notes_updated,
            local_prefs_updated,
            local_ch_sort_mode,
            local_ch_sort_dir,
            local_ch_display_mode,
            local_ch_prefs_updated,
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
            Option<String>,
            Option<i64>,
            i64,
            i64,
            i64,
            i64,
            i64,
            i64,
            String,
            String,
            String,
            i64,
            i64,
        ) = tx.query_row(
            "SELECT translated_title, favorite, rating, notes, reading_mode, spread_offset,
                    hidden_at, hidden_updated_at,
                    custom_cover_hash, cover_source_chapter_rel, cover_source_page_index, custom_cover_updated_at,
                    COALESCE(NULLIF(date_added, 0), created_at),
                    title_updated_at, favorite_updated_at, notes_updated_at, reader_prefs_updated_at,
                    chapter_sort_mode, chapter_sort_dir, chapter_display_mode, chapter_prefs_updated_at,
                    updated_at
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
                    r.get(11)?,
                    r.get(12)?,
                    r.get(13)?,
                    r.get(14)?,
                    r.get(15)?,
                    r.get(16)?,
                    r.get(17)?,
                    r.get(18)?,
                    r.get(19)?,
                    r.get(20)?,
                    r.get(21)?,
                ))
            },
        )?;

        // 对异常超前时间戳做钳位，并按字段独立时间戳比较（旧版客户端无字段时间戳时回退到行级 updated_at）
        let remote_row_ts = clamp_remote_ts(inc.updated_at, now);
        let remote_title_ts = clamp_remote_ts(
            inc.title_updated_at.filter(|v| *v > 0).unwrap_or(remote_row_ts),
            now,
        );
        let remote_fav_ts = clamp_remote_ts(
            inc.favorite_updated_at
                .filter(|v| *v > 0)
                .unwrap_or(remote_row_ts),
            now,
        );
        let remote_notes_ts = clamp_remote_ts(
            inc.notes_updated_at.filter(|v| *v > 0).unwrap_or(remote_row_ts),
            now,
        );
        let remote_prefs_ts = clamp_remote_ts(
            inc.reader_prefs_updated_at
                .filter(|v| *v > 0)
                .unwrap_or(remote_row_ts),
            now,
        );

        let eff_local_title_ts = if local_title_updated > 0 {
            local_title_updated
        } else {
            local_updated
        };
        let eff_local_fav_ts = if local_fav_updated > 0 {
            local_fav_updated
        } else {
            local_updated
        };
        let eff_local_notes_ts = if local_notes_updated > 0 {
            local_notes_updated
        } else {
            local_updated
        };
        let eff_local_prefs_ts = if local_prefs_updated > 0 {
            local_prefs_updated
        } else {
            local_updated
        };

        let title_remote_newer = remote_title_ts > eff_local_title_ts;
        let fav_remote_newer = remote_fav_ts > eff_local_fav_ts;
        let notes_remote_newer = remote_notes_ts > eff_local_notes_ts;
        let prefs_remote_newer = remote_prefs_ts > eff_local_prefs_ts;
        let mut changed = false;

        let (merged_trans, merged_title_ts) = match (
            local_trans.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            inc.translated_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            (None, Some(rt)) => {
                changed = true;
                (Some(rt.to_string()), eff_local_title_ts.max(remote_title_ts))
            }
            (Some(lt), Some(rt)) if title_remote_newer && lt != rt => {
                changed = true;
                (Some(rt.to_string()), remote_title_ts)
            }
            _ => (local_trans, eff_local_title_ts),
        };

        let (merged_fav, merged_fav_ts) = match inc.favorite {
            Some(rf) if fav_remote_newer && rf != local_fav => {
                changed = true;
                (rf, remote_fav_ts)
            }
            _ => (local_fav, eff_local_fav_ts),
        };

        let mut next_prefs_ts = eff_local_prefs_ts;
        let merged_rating = match inc.rating {
            Some(rr) if (0.5..=5.0).contains(&rr) && (local_rating.is_none() || prefs_remote_newer) => {
                let snapped = (rr * 2.0).round() / 2.0;
                if local_rating != Some(snapped) {
                    changed = true;
                    next_prefs_ts = next_prefs_ts.max(remote_prefs_ts);
                }
                Some(snapped)
            }
            _ => local_rating,
        };

        let (merged_notes, merged_notes_ts) = match inc.notes.as_deref().map(str::trim) {
            Some(rn) if !rn.is_empty() && (local_notes.trim().is_empty() || notes_remote_newer) => {
                if rn != local_notes {
                    changed = true;
                }
                (rn.to_string(), eff_local_notes_ts.max(remote_notes_ts))
            }
            Some("") if notes_remote_newer && !local_notes.is_empty() => {
                changed = true;
                (String::new(), remote_notes_ts)
            }
            _ => (local_notes, eff_local_notes_ts),
        };

        let merged_mode = match inc.reading_mode.as_deref() {
            Some(m)
                if prefs_remote_newer
                    && matches!(m, "smart_spread" | "single" | "webtoon")
                    && m != local_mode =>
            {
                changed = true;
                next_prefs_ts = next_prefs_ts.max(remote_prefs_ts);
                m.to_string()
            }
            _ => local_mode,
        };

        let merged_offset = match inc.spread_offset {
            Some(o) if prefs_remote_newer => {
                let clamped = if o <= 0 { 0 } else { 1 };
                if clamped != local_offset {
                    changed = true;
                    next_prefs_ts = next_prefs_ts.max(remote_prefs_ts);
                }
                clamped
            }
            _ => local_offset,
        };

        let (merged_hidden_at, merged_hidden_updated) = match inc.hidden_updated_at.map(|v| clamp_remote_ts(v, now)) {
            Some(rts) if rts > local_hidden_updated && inc.hidden_at != local_hidden_at => {
                changed = true;
                (clamp_opt_remote_ts(inc.hidden_at, now), rts)
            }
            _ => (local_hidden_at, local_hidden_updated),
        };

        let remote_cover_hash = inc
            .custom_cover_hash
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let remote_cover_rel = inc
            .cover_source_chapter_rel
            .as_deref()
            .map(normalize_rel_path)
            .filter(|s| !s.is_empty());
        let remote_cover_page = inc.cover_source_page_index.filter(|&p| p >= 0);
        let remote_cover_ts = clamp_remote_ts(inc.custom_cover_updated_at.unwrap_or(0), now);
        let has_remote_cover = remote_cover_hash.is_some()
            || (remote_cover_rel.is_some() && remote_cover_page.is_some());

        let mut cover_overwritten_by_remote = false;
        let local_has_cover = local_cover_hash.is_some()
            || local_cover_rel.is_some()
            || local_cover_page.is_some();
        let (merged_cover_hash, merged_cover_rel, merged_cover_page, merged_cover_updated) =
            if has_remote_cover && remote_cover_ts > local_cover_updated {
                if remote_cover_hash != local_cover_hash
                    || remote_cover_rel != local_cover_rel
                    || remote_cover_page != local_cover_page
                {
                    changed = true;
                    cover_overwritten_by_remote = true;
                }
                (
                    remote_cover_hash,
                    remote_cover_rel,
                    remote_cover_page,
                    remote_cover_ts,
                )
            } else if !has_remote_cover && remote_cover_ts > 0 && remote_cover_ts > local_cover_updated {
                // 远端显式还原默认封面：清空本地自定义封面字段并推进封面 LWW 时间戳
                if local_has_cover || local_cover_updated > 0 {
                    changed = true;
                    cover_overwritten_by_remote = true;
                    (None, None, None, remote_cover_ts)
                } else {
                    (None, None, None, local_cover_updated)
                }
            } else if local_cover_hash.is_some()
                && remote_cover_hash == local_cover_hash
                && local_cover_rel.is_none()
                && remote_cover_rel.is_some()
                && remote_cover_page.is_some()
            {
                // 同哈希封面补齐页指针，避免后续再依赖传图
                changed = true;
                (
                    local_cover_hash,
                    remote_cover_rel,
                    remote_cover_page,
                    local_cover_updated.max(remote_cover_ts),
                )
            } else {
                (
                    local_cover_hash,
                    local_cover_rel,
                    local_cover_page,
                    local_cover_updated,
                )
            };

        let merged_date_added = match inc
            .date_added
            .map(|v| clamp_remote_ts(v, now))
            .filter(|&v| v > 0)
        {
            Some(rd) if local_date_added <= 0 || rd < local_date_added => {
                changed = true;
                rd
            }
            _ => local_date_added,
        };

        // 作品详情篇目排序/显示偏好独立 LWW 合流（仅当远端携带显式 chapter_prefs_updated_at > 本地时生效）
        let remote_ch_prefs_ts = clamp_remote_ts(inc.chapter_prefs_updated_at.unwrap_or(0), now);
        let mut merged_ch_sort_mode = local_ch_sort_mode;
        let mut merged_ch_sort_dir = local_ch_sort_dir;
        let mut merged_ch_display_mode = local_ch_display_mode;
        let mut merged_ch_prefs_updated = local_ch_prefs_updated;
        if remote_ch_prefs_ts > local_ch_prefs_updated {
            if let Some(m) = inc.chapter_sort_mode.as_deref() {
                if matches!(m, "alphabet" | "import_date" | "custom") && m != merged_ch_sort_mode {
                    merged_ch_sort_mode = m.to_string();
                    changed = true;
                }
            }
            if let Some(d) = inc.chapter_sort_dir.as_deref() {
                if matches!(d, "asc" | "desc") && d != merged_ch_sort_dir {
                    merged_ch_sort_dir = d.to_string();
                    changed = true;
                }
            }
            if let Some(dm) = inc.chapter_display_mode.as_deref() {
                if matches!(
                    dm,
                    "original_only" | "translated_only" | "translated_and_original" | "chapter_number"
                ) && dm != merged_ch_display_mode
                {
                    merged_ch_display_mode = dm.to_string();
                    changed = true;
                }
            }
            if changed {
                merged_ch_prefs_updated = remote_ch_prefs_ts;
            }
        }

        if changed {
            let new_ts = local_updated
                .max(merged_title_ts)
                .max(merged_fav_ts)
                .max(merged_notes_ts)
                .max(next_prefs_ts)
                .max(merged_hidden_updated)
                .max(merged_cover_updated)
                .max(merged_ch_prefs_updated);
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
                     cover_source_chapter_rel = ?10,
                     cover_source_page_index = ?11,
                     custom_cover_updated_at = ?12,
                     custom_cover_path = CASE WHEN ?13 = 1 THEN NULL ELSE custom_cover_path END,
                     date_added = ?14,
                     title_updated_at = ?15,
                     favorite_updated_at = ?16,
                     notes_updated_at = ?17,
                     reader_prefs_updated_at = ?18,
                     chapter_sort_mode = ?19,
                     chapter_sort_dir = ?20,
                     chapter_display_mode = ?21,
                     chapter_prefs_updated_at = ?22,
                     updated_at = ?23
                 WHERE id = ?24",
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
                    merged_cover_rel,
                    merged_cover_page,
                    merged_cover_updated,
                    i64::from(cover_overwritten_by_remote),
                    merged_date_added,
                    merged_title_ts,
                    merged_fav_ts,
                    merged_notes_ts,
                    next_prefs_ts,
                    merged_ch_sort_mode,
                    merged_ch_sort_dir,
                    merged_ch_display_mode,
                    merged_ch_prefs_updated,
                    new_ts,
                    work_id
                ],
            )?;
            applied_works += 1;
            if cover_overwritten_by_remote {
                cover_changed_work_ids.push(work_id);
            }
        }
    }

    // 1.5) 合并三层本地子文件夹（译名、自定义封面与顶层手动排序 LWW）
    for inc in &req.folders {
        let Some((folder_id, _work_id)) =
            find_local_folder_id(&tx, inc.sync_uid.as_deref(), inc.rel_path.as_deref())?
        else {
            unmatched_folders += 1;
            unmatched_details.push(UnmatchedSyncItem {
                kind: "folder".to_string(),
                rel_path: inc.rel_path.clone(),
                sync_uid: inc.sync_uid.clone(),
                reason: "本机书库未找到对应相对路径或 sync_uid 的子文件夹".to_string(),
            });
            continue;
        };

        let (
            local_trans,
            local_title_updated,
            local_cover_hash,
            local_cover_rel,
            local_cover_page,
            local_cover_updated,
            local_custom_order,
            local_custom_order_updated,
            local_updated,
        ): (
            Option<String>,
            i64,
            Option<String>,
            Option<String>,
            Option<i64>,
            i64,
            i64,
            i64,
            i64,
        ) = tx.query_row(
            "SELECT translated_title, title_updated_at,
                    custom_cover_hash, cover_source_chapter_rel, cover_source_page_index, custom_cover_updated_at,
                    custom_order, custom_order_updated_at, updated_at
             FROM chapter_folders WHERE id = ?1",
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
        )?;

        let remote_row_ts = clamp_remote_ts(inc.updated_at, now);
        let remote_title_ts = clamp_remote_ts(
            inc.title_updated_at.filter(|v| *v > 0).unwrap_or(remote_row_ts),
            now,
        );
        let eff_local_title_ts = if local_title_updated > 0 {
            local_title_updated
        } else {
            local_updated
        };
        let mut changed = false;

        let (merged_trans, merged_title_ts) = match (
            local_trans.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            inc.translated_title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) {
            (None, Some(rt)) => {
                changed = true;
                (Some(rt.to_string()), eff_local_title_ts.max(remote_title_ts))
            }
            (Some(lt), Some(rt)) if remote_title_ts > eff_local_title_ts && lt != rt => {
                changed = true;
                (Some(rt.to_string()), remote_title_ts)
            }
            _ => (local_trans, eff_local_title_ts),
        };

        let remote_cover_hash = inc
            .custom_cover_hash
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let remote_cover_rel = inc
            .cover_source_chapter_rel
            .as_deref()
            .map(normalize_rel_path)
            .filter(|s| !s.is_empty());
        let remote_cover_page = inc.cover_source_page_index.filter(|&p| p >= 0);
        let remote_cover_ts = clamp_remote_ts(inc.custom_cover_updated_at.unwrap_or(0), now);
        let has_remote_cover = remote_cover_hash.is_some()
            || (remote_cover_rel.is_some() && remote_cover_page.is_some());
        let local_has_cover = local_cover_hash.is_some()
            || local_cover_rel.is_some()
            || local_cover_page.is_some();

        let mut cover_overwritten_by_remote = false;
        let (merged_cover_hash, merged_cover_rel, merged_cover_page, merged_cover_updated) =
            if has_remote_cover && remote_cover_ts > local_cover_updated {
                if remote_cover_hash != local_cover_hash
                    || remote_cover_rel != local_cover_rel
                    || remote_cover_page != local_cover_page
                {
                    changed = true;
                    cover_overwritten_by_remote = true;
                }
                (
                    remote_cover_hash,
                    remote_cover_rel,
                    remote_cover_page,
                    remote_cover_ts,
                )
            } else if !has_remote_cover && remote_cover_ts > 0 && remote_cover_ts > local_cover_updated {
                if local_has_cover || local_cover_updated > 0 {
                    changed = true;
                    cover_overwritten_by_remote = true;
                    (None, None, None, remote_cover_ts)
                } else {
                    (None, None, None, local_cover_updated)
                }
            } else if local_cover_hash.is_some()
                && remote_cover_hash == local_cover_hash
                && local_cover_rel.is_none()
                && remote_cover_rel.is_some()
                && remote_cover_page.is_some()
            {
                changed = true;
                (
                    local_cover_hash,
                    remote_cover_rel,
                    remote_cover_page,
                    local_cover_updated.max(remote_cover_ts),
                )
            } else {
                (
                    local_cover_hash,
                    local_cover_rel,
                    local_cover_page,
                    local_cover_updated,
                )
            };

        let remote_co_ts = clamp_remote_ts(inc.custom_order_updated_at.unwrap_or(0), now);
        let (merged_custom_order, merged_custom_order_updated) = match inc.custom_order {
            Some(rco) if remote_co_ts > local_custom_order_updated => {
                if rco != local_custom_order {
                    changed = true;
                }
                (rco, remote_co_ts)
            }
            Some(rco) if rco > 0 && local_custom_order == 0 && local_custom_order_updated == 0 => {
                changed = true;
                (rco, remote_co_ts.max(remote_row_ts))
            }
            _ => (local_custom_order, local_custom_order_updated),
        };

        if changed {
            let new_ts = local_updated
                .max(remote_row_ts)
                .max(merged_title_ts)
                .max(merged_cover_updated)
                .max(merged_custom_order_updated);
            tx.execute(
                "UPDATE chapter_folders
                 SET translated_title = ?1,
                     title_updated_at = ?2,
                     custom_cover_hash = ?3,
                     cover_source_chapter_rel = ?4,
                     cover_source_page_index = ?5,
                     custom_cover_updated_at = ?6,
                     custom_cover_path = CASE WHEN ?7 = 1 THEN NULL ELSE custom_cover_path END,
                     custom_order = ?8,
                     custom_order_updated_at = ?9,
                     updated_at = ?10
                 WHERE id = ?11",
                params![
                    merged_trans,
                    merged_title_ts,
                    merged_cover_hash,
                    merged_cover_rel,
                    merged_cover_page,
                    merged_cover_updated,
                    i64::from(cover_overwritten_by_remote),
                    merged_custom_order,
                    merged_custom_order_updated,
                    new_ts,
                    folder_id,
                ],
            )?;
            applied_folders += 1;
            if cover_overwritten_by_remote {
                cover_changed_folder_ids.push(folder_id);
            }
        }
    }

    // 预构建「合并后账本显式未读」集合（state_version > 0 && completed = 0）：
    // 用于在合并 chapters 时阻止对端旧的 is_read = true 复活已读或冲掉未读态的新翻页进度，
    // 同时保持与手机端 MiennaSyncMapper.kt 一致的语义。
    let mut merged_ledger_states: HashMap<String, (i64, i64)> = HashMap::new();
    {
        let mut st = tx.prepare(
            "SELECT chapter_url, completed, state_version
             FROM reading_ledger
             WHERE source_id = 0 AND state_version > 0",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows {
            let (url, comp, sv) = row?;
            let key = normalize_rel_path(&url);
            merged_ledger_states
                .entry(key)
                .and_modify(|(c, v)| {
                    if sv > *v {
                        *c = comp;
                        *v = sv;
                    } else if sv == *v && comp != 0 {
                        *c = 1;
                    }
                })
                .or_insert((comp, sv));
        }
    }
    for rec in &req.ledger_records {
        if rec.source_id != 0 || rec.record_key.trim().is_empty() {
            continue;
        }
        let key = normalize_rel_path(&rec.chapter_url);
        let inc_comp = i64::from(rec.completed);
        let inc_sv = rec.state_version;
        merged_ledger_states
            .entry(key)
            .and_modify(|(c, v)| {
                if inc_sv > *v {
                    *c = inc_comp;
                    *v = inc_sv;
                } else if inc_sv == *v && inc_comp != 0 {
                    *c = 1;
                }
            })
            .or_insert((inc_comp, inc_sv));
    }
    let explicit_unread_urls: std::collections::HashSet<String> = merged_ledger_states
        .into_iter()
        .filter_map(|(url, (comp, sv))| (sv > 0 && comp == 0).then_some(url))
        .collect();
    let mut chapters_with_unread_progress: std::collections::HashSet<i64> =
        std::collections::HashSet::new();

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
            local_rel_path,
            local_trans,
            local_read_page,
            local_is_read,
            local_bookmark,
            local_bookmark_updated,
            local_last_read,
            local_marked_read,
            local_last_opened,
            local_history_hidden_at,
            local_history_vis_updated,
            local_cover_hash,
            local_cover_page,
            local_cover_updated,
            local_custom_order,
            local_custom_order_updated,
            local_updated,
        ): (
            String,
            Option<String>,
            i64,
            bool,
            bool,
            i64,
            Option<i64>,
            Option<i64>,
            Option<i64>,
            Option<i64>,
            i64,
            Option<String>,
            Option<i64>,
            i64,
            i64,
            i64,
            i64,
        ) = tx.query_row(
            "SELECT rel_path, translated_title, read_page, is_read, bookmark, bookmark_updated_at,
                    last_read_at, marked_read_at, last_opened_at,
                    history_hidden_at, history_visibility_updated_at,
                    custom_cover_hash, cover_source_page_index, custom_cover_updated_at,
                    custom_order, custom_order_updated_at, updated_at
             FROM chapters WHERE id = ?1",
            [chapter_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get::<_, i64>(3)? != 0,
                    r.get::<_, i64>(4)? != 0,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                    r.get(12)?,
                    r.get(13)?,
                    r.get(14)?,
                    r.get(15)?,
                    r.get(16)?,
                ))
            },
        )?;

        let is_explicit_unread = explicit_unread_urls.contains(&normalize_rel_path(&local_rel_path));

        let remote_updated = clamp_remote_ts(inc.updated_at, now);
        let remote_newer = remote_updated > local_updated;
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
        // 区分「真实翻页进度时间」与「仅打开看一眼时间」：
        // - `last_opened_at` 继续照常合并以保障阅读历史排序；
        // - 但 `read_page` 冲突消解优先采用 `last_read_at`，仅在无 `last_read_at` 且存在非零页码时回退到 `last_opened_at`，
        //   防止「刚打开没翻页」刷新 `last_opened_at` 后把对端真实翻页进度挡住或覆写。
        let effective_progress_ts =
            |last_read: Option<i64>, last_opened: Option<i64>, page: i64| -> i64 {
                let lra = last_read.unwrap_or(0);
                if lra > 0 {
                    lra
                } else if page > 0 {
                    last_opened.unwrap_or(0)
                } else {
                    0
                }
            };
        let local_prog_ts =
            effective_progress_ts(local_last_read, local_last_opened, local_read_page);
        let remote_prog_ts = effective_progress_ts(
            inc.last_read_at,
            inc.last_opened_at,
            inc.read_page.unwrap_or(0).max(0),
        );
        let merged_last_read = match (local_last_read, inc.last_read_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let mut merged_marked_read = match (local_marked_read, inc.marked_read_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let remote_activity = match (inc.last_opened_at, inc.last_read_at) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let merged_last_opened = match (local_last_opened, remote_activity) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };

        let effective_read_at = merged_last_opened
            .unwrap_or(0)
            .max(merged_last_read.unwrap_or(0));
        let (mut merged_history_hidden, merged_history_vis_updated) =
            match inc.history_visibility_updated_at {
                Some(rts) if rts > local_history_vis_updated => (inc.history_hidden_at, rts),
                _ => (local_history_hidden_at, local_history_vis_updated),
            };
        if let Some(h_ts) = merged_history_hidden {
            if effective_read_at > h_ts {
                merged_history_hidden = None;
            }
        }

        let mut merged_read_page = local_read_page;
        let mut merged_is_read = local_is_read;
        if is_explicit_unread {
            // 显式未读权威指令（state_version > 0 && completed = 0）：
            // 1) 若本机仍为已读，立即压回未读并清零；
            // 2) 绝不采纳对端旧的 is_read = true（及其旧末页/marked_read_at）；
            // 3) 若对端也是未读（!is_read），按有效进度时间正常合并未读态下新推进的非零页码，避免清零重读进度。
            if local_is_read {
                merged_is_read = false;
                merged_read_page = 0;
                merged_marked_read = None;
                changed = true;
            } else if merged_marked_read.is_some() {
                merged_marked_read = None;
                changed = true;
            }
            if inc.is_read != Some(true) {
                if let Some(rp) = inc.read_page.map(|p| p.max(0)) {
                    if rp > 0 {
                        chapters_with_unread_progress.insert(chapter_id);
                    }
                    let base_page = merged_read_page;
                    let take_remote = if local_is_read {
                        rp > 0
                    } else if rp == 0 && base_page > 0 {
                        false
                    } else if remote_prog_ts > local_prog_ts {
                        rp > 0
                    } else {
                        remote_prog_ts == local_prog_ts && rp > base_page
                    };
                    if take_remote && rp != base_page {
                        merged_read_page = rp;
                        changed = true;
                    }
                }
            }
        } else {
            let remote_is_read = inc.is_read == Some(true);
            if let Some(rp) = inc.read_page.map(|p| p.max(0)) {
                let take_remote = if remote_is_read && !local_is_read {
                    rp > local_read_page
                } else if rp == 0 && local_read_page > 0 {
                    // 非显式未读场景，绝不允许对端 0 页（如同步前误点未翻页）把本机中途页码冲回 0
                    false
                } else {
                    remote_prog_ts > local_prog_ts
                        || (remote_prog_ts == local_prog_ts && rp > local_read_page)
                };
                if take_remote && rp != local_read_page {
                    merged_read_page = rp;
                    changed = true;
                }
            }

            if let Some(rir) = inc.is_read {
                if rir && !local_is_read {
                    merged_is_read = true;
                    changed = true;
                } else if !rir && local_is_read && remote_newer && remote_lra > local_lra {
                    merged_is_read = false;
                    changed = true;
                }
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

        let remote_ch_cover_hash = inc
            .custom_cover_hash
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let remote_ch_cover_page = inc.cover_source_page_index.filter(|&p| p >= 0);
        let remote_ch_cover_ts = clamp_remote_ts(inc.custom_cover_updated_at.unwrap_or(0), now);
        let has_remote_ch_cover =
            remote_ch_cover_hash.is_some() || remote_ch_cover_page.is_some();

        let mut ch_cover_overwritten_by_remote = false;
        let local_ch_has_cover = local_cover_hash.is_some() || local_cover_page.is_some();
        let (merged_cover_hash, merged_cover_page, merged_cover_updated) =
            if has_remote_ch_cover && remote_ch_cover_ts > local_cover_updated {
                if remote_ch_cover_hash != local_cover_hash
                    || remote_ch_cover_page != local_cover_page
                {
                    changed = true;
                    ch_cover_overwritten_by_remote = true;
                }
                (
                    remote_ch_cover_hash,
                    remote_ch_cover_page,
                    remote_ch_cover_ts,
                )
            } else if !has_remote_ch_cover
                && remote_ch_cover_ts > 0
                && remote_ch_cover_ts > local_cover_updated
            {
                if local_ch_has_cover || local_cover_updated > 0 {
                    changed = true;
                    ch_cover_overwritten_by_remote = true;
                    (None, None, remote_ch_cover_ts)
                } else {
                    (None, None, local_cover_updated)
                }
            } else if local_cover_hash.is_some()
                && remote_ch_cover_hash == local_cover_hash
                && local_cover_page.is_none()
                && remote_ch_cover_page.is_some()
            {
                changed = true;
                (
                    local_cover_hash,
                    remote_ch_cover_page,
                    local_cover_updated.max(remote_ch_cover_ts),
                )
            } else {
                (local_cover_hash, local_cover_page, local_cover_updated)
            };

        // 手动拖拽排序位次独立 LWW 合流
        let remote_co_ts = clamp_remote_ts(inc.custom_order_updated_at.unwrap_or(0), now);
        let (merged_custom_order, merged_custom_order_updated) = match inc.custom_order {
            Some(rco) if remote_co_ts > local_custom_order_updated && rco.max(0) != local_custom_order => {
                changed = true;
                (rco.max(0), remote_co_ts)
            }
            Some(rco) if rco > 0 && local_custom_order == 0 && local_custom_order_updated == 0 => {
                changed = true;
                (rco, remote_co_ts.max(remote_updated))
            }
            _ => (local_custom_order, local_custom_order_updated),
        };

        if merged_last_read != local_last_read
            || merged_marked_read != local_marked_read
            || merged_last_opened != local_last_opened
            || merged_history_hidden != local_history_hidden_at
            || merged_history_vis_updated != local_history_vis_updated
        {
            changed = true;
        }

        if changed {
            let new_ts = local_updated
                .max(remote_updated)
                .max(merged_cover_updated)
                .max(merged_custom_order_updated);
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
                     history_hidden_at = ?9,
                     history_visibility_updated_at = ?10,
                     custom_cover_hash = ?11,
                     cover_source_page_index = ?12,
                     custom_cover_updated_at = ?13,
                     custom_cover_path = CASE WHEN ?14 = 1 THEN NULL ELSE custom_cover_path END,
                     custom_order = ?15,
                     custom_order_updated_at = ?16,
                     updated_at = ?17
                 WHERE id = ?18",
                params![
                    merged_trans,
                    merged_read_page,
                    i64::from(merged_is_read),
                    i64::from(merged_bookmark),
                    merged_bookmark_updated,
                    merged_last_read,
                    merged_marked_read,
                    merged_last_opened,
                    merged_history_hidden,
                    merged_history_vis_updated,
                    merged_cover_hash,
                    merged_cover_page,
                    merged_cover_updated,
                    i64::from(ch_cover_overwritten_by_remote),
                    merged_custom_order,
                    merged_custom_order_updated,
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
                    mark.updated_at.max(1),
                ],
            )?;
            if mark.list_type == "flag" {
                let _ = crate::db::personal_lists::sync_chapter_flag_to_default_marks(
                    &tx,
                    chapter_id,
                    work_id,
                    mark.deleted_at.is_none(),
                    mark.updated_at.max(1),
                );
            }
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
                params![uid, clean_name, col.sort_order, col.updated_at.max(1)],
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
                params![cid, work_id, ci.updated_at.max(1), ci.deleted_at],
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
                params![chapter_id, client, bucket.duration_ms, bucket.updated_at.max(1)],
            )?;
            applied_durations += 1;
        }
    }

    // 6) 合并完整自定义个人清单（PersonalListStore 对称互通 + 墓碑 LWW）
    let mut pl_id_by_uid: HashMap<String, i64> = HashMap::new();
    let mut pl_id_by_slug: HashMap<String, i64> = HashMap::new();
    let mut pl_id_by_name: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = tx.prepare("SELECT id, sync_uid, slug, name FROM personal_lists")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        for row in rows.flatten() {
            pl_id_by_uid.insert(row.1, row.0);
            if let Some(slug) = row.2 {
                pl_id_by_slug.insert(slug, row.0);
            }
            pl_id_by_name.insert(row.3, row.0);
        }
    }

    for pl in &req.personal_lists {
        let clean_name = pl.name.trim();
        if clean_name.is_empty() {
            continue;
        }
        let clean_slug = pl
            .slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let color = crate::db::personal_lists::normalize_color_key(&pl.color_key);
        let icon = crate::db::personal_lists::normalize_icon_key(&pl.icon_key);

        let existing_id = pl
            .sync_uid
            .as_deref()
            .and_then(|u| pl_id_by_uid.get(u).copied())
            .or_else(|| clean_slug.as_deref().and_then(|s| pl_id_by_slug.get(s).copied()))
            .or_else(|| pl_id_by_name.get(clean_name).copied());

        if let Some(lid) = existing_id {
            let local_ts: i64 = tx.query_row(
                "SELECT updated_at FROM personal_lists WHERE id = ?1",
                [lid],
                |r| r.get(0),
            )?;
            if pl.updated_at > local_ts {
                tx.execute(
                    "UPDATE personal_lists
                     SET name = ?1, color_key = ?2, icon_key = ?3, sort_order = ?4,
                         deleted_at = ?5, updated_at = ?6
                     WHERE id = ?7",
                    params![
                        clean_name,
                        color,
                        icon,
                        pl.sort_order,
                        pl.deleted_at,
                        pl.updated_at,
                        lid
                    ],
                )?;
                applied_personal_lists += 1;
            }
        } else if pl.deleted_at.is_none() {
            let uid = pl
                .sync_uid
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    clean_slug
                        .as_deref()
                        .map(|s| format!("preset:{s}"))
                        .unwrap_or_else(new_sync_uid)
                });
            let created = if pl.created_at > 0 { pl.created_at } else { now };
            let updated = pl.updated_at.max(created);
            tx.execute(
                "INSERT INTO personal_lists (sync_uid, slug, name, color_key, icon_key, sort_order, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)",
                params![uid, clean_slug, clean_name, color, icon, pl.sort_order, created, updated],
            )?;
            let new_id = tx.last_insert_rowid();
            pl_id_by_uid.insert(uid, new_id);
            if let Some(slug) = clean_slug {
                pl_id_by_slug.insert(slug, new_id);
            }
            pl_id_by_name.insert(clean_name.to_string(), new_id);
            applied_personal_lists += 1;
        }
    }

    for item in &req.personal_list_items {
        let Some(lid) = item
            .list_sync_uid
            .as_deref()
            .and_then(|u| pl_id_by_uid.get(u).copied())
            .or_else(|| {
                item.list_slug
                    .as_deref()
                    .map(str::trim)
                    .and_then(|s| pl_id_by_slug.get(s).copied())
            })
            .or_else(|| {
                item.list_name
                    .as_deref()
                    .map(str::trim)
                    .and_then(|n| pl_id_by_name.get(n).copied())
            })
        else {
            continue;
        };

        let is_chapter_level = item
            .chapter_sync_uid
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || item
                .chapter_rel_path
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());

        let (work_id, chapter_id_opt, chapter_key) = if is_chapter_level {
            let Some((cid, wid)) = find_local_chapter_id(
                &tx,
                item.chapter_sync_uid.as_deref(),
                None,
                item.chapter_rel_path.as_deref(),
            )?
            else {
                if item.deleted_at.is_none() {
                    unmatched_details.push(UnmatchedSyncItem {
                        kind: "personal_list_item".to_string(),
                        rel_path: item.chapter_rel_path.clone(),
                        sync_uid: item.chapter_sync_uid.clone(),
                        reason: "个人清单篇目在本机书库未找到".to_string(),
                    });
                }
                continue;
            };
            (wid, Some(cid), cid)
        } else {
            let Some(wid) = find_local_work_id(
                &tx,
                item.work_sync_uid.as_deref(),
                item.work_rel_path.as_deref(),
            )?
            else {
                if item.deleted_at.is_none() {
                    unmatched_details.push(UnmatchedSyncItem {
                        kind: "personal_list_item".to_string(),
                        rel_path: item.work_rel_path.clone(),
                        sync_uid: item.work_sync_uid.clone(),
                        reason: "个人清单作品在本机书库未找到".to_string(),
                    });
                }
                continue;
            };
            (wid, None, 0)
        };

        let existing_ts: Option<i64> = tx
            .query_row(
                "SELECT updated_at FROM personal_list_items
                 WHERE list_id = ?1 AND work_id = ?2 AND chapter_key = ?3",
                params![lid, work_id, chapter_key],
                |r| r.get(0),
            )
            .optional()?;
        if existing_ts.is_none_or(|lts| item.updated_at > lts) {
            tx.execute(
                "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                    chapter_id = excluded.chapter_id,
                    note = excluded.note,
                    added_at = excluded.added_at,
                    updated_at = excluded.updated_at,
                    deleted_at = excluded.deleted_at",
                params![
                    lid,
                    work_id,
                    chapter_id_opt,
                    chapter_key,
                    item.note.trim(),
                    item.added_at.max(1),
                    item.updated_at.max(1),
                    item.deleted_at,
                ],
            )?;
            if let Some(cid) = chapter_id_opt {
                let _ = crate::db::personal_lists::sync_default_marks_to_chapter_flag(
                    &tx,
                    lid,
                    cid,
                    work_id,
                    item.deleted_at.is_none(),
                    item.updated_at.max(1),
                );
            }
            applied_personal_lists += 1;
        }
    }

    // 7) 合并永久阅读账本（reading_ledger）—— 承载手机线上源历史与跨端历史兜底同步
    for rec in &req.ledger_records {
        if rec.record_key.trim().is_empty() {
            continue;
        }
        let norm_rec_manga = normalize_rel_path(&rec.manga_url);
        let norm_rec_chapter = normalize_rel_path(&rec.chapter_url);

        // H2.1 修复：按 record_key 查不到时，再按 (source_id, normalized chapter_url) 且同 manga_url 复用已有 record_key，
        // 避免 PC 与手机因不同 record_key 前缀为同一逻辑章节分裂出多条账本记录。
        let existing: Option<(String, i64, i64, i64, i64, i64, String, i64, i64)> = tx
            .query_row(
                "SELECT record_key, read_at, read_duration, has_read_activity, completed, state_version, state_actor, hidden, visibility_updated_at
                 FROM reading_ledger WHERE record_key = ?1",
                [&rec.record_key],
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
            .optional()?
            .or_else(|| {
                if norm_rec_chapter.is_empty() {
                    return None;
                }
                tx.query_row(
                    "SELECT record_key, read_at, read_duration, has_read_activity, completed, state_version, state_actor, hidden, visibility_updated_at
                     FROM reading_ledger
                     WHERE source_id = ?1 AND LOWER(chapter_url) = LOWER(?2)
                       AND (?3 = '' OR LOWER(manga_url) = LOWER(?3))
                     LIMIT 1",
                    params![rec.source_id, norm_rec_chapter, norm_rec_manga],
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
                .optional()
                .ok()
                .flatten()
            });

        let target_record_key = existing
            .as_ref()
            .map(|e| e.0.clone())
            .unwrap_or_else(|| rec.record_key.clone());
        let prev_local_comp = existing.as_ref().map(|e| e.4).unwrap_or(-1);
        let prev_local_sv = existing.as_ref().map(|e| e.5).unwrap_or(-1);
        let prev_local_actor = existing.as_ref().map(|e| e.6.as_str()).unwrap_or("");

        // H1.1 修复：与手机端 PermanentReadingRecord.mergeImportedRecord 1:1 对称，
        // 统一使用 (state_version, state_actor) 字典序决胜，彻底删除 PC 偏向 completed=1 的互斥平局特权。
        let incoming_wins = existing.is_none()
            || rec.state_version > prev_local_sv
            || (rec.state_version == prev_local_sv && rec.state_actor.as_str() > prev_local_actor);
        let explicit_unread_bumped = !rec.completed
            && rec.state_version > 0
            && incoming_wins
            && (prev_local_comp != 0 || rec.state_version > prev_local_sv);

        let (m_read_at, m_dur, m_act, m_comp, m_sv, m_actor, m_hidden, m_vis_ts) =
            if let Some((_, l_ra, l_dur, l_act, l_comp, l_sv, l_actor, l_hid, l_vis)) = existing {
                let ra = l_ra.max(rec.read_at);
                let dur = l_dur.max(rec.read_duration);
                let act = if l_act != 0 || rec.has_read_activity { 1 } else { 0 };
                let (comp, sv, actor) = if incoming_wins {
                    (i64::from(rec.completed), rec.state_version, rec.state_actor.clone())
                } else {
                    (l_comp, l_sv, l_actor)
                };
                let (mut hid, vis_ts) = if rec.visibility_updated_at > l_vis {
                    (i64::from(rec.hidden), rec.visibility_updated_at)
                } else {
                    (l_hid, l_vis)
                };
                if ra > vis_ts && ra > 0 {
                    hid = 0;
                }
                (ra, dur, act, comp, sv, actor, hid, vis_ts)
            } else {
                (
                    rec.read_at,
                    rec.read_duration,
                    i64::from(rec.has_read_activity),
                    i64::from(rec.completed),
                    rec.state_version,
                    rec.state_actor.clone(),
                    i64::from(rec.hidden),
                    rec.visibility_updated_at,
                )
            };

        tx.execute(
            "INSERT INTO reading_ledger (
                record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor,
                hidden, visibility_updated_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT(record_key) DO UPDATE SET
                manga_title = CASE WHEN TRIM(excluded.manga_title) != '' THEN excluded.manga_title ELSE reading_ledger.manga_title END,
                chapter_name = CASE WHEN TRIM(excluded.chapter_name) != '' THEN excluded.chapter_name ELSE reading_ledger.chapter_name END,
                read_at = excluded.read_at,
                read_duration = excluded.read_duration,
                has_read_activity = excluded.has_read_activity,
                completed = excluded.completed,
                state_version = excluded.state_version,
                state_actor = excluded.state_actor,
                hidden = excluded.hidden,
                visibility_updated_at = excluded.visibility_updated_at,
                updated_at = MAX(reading_ledger.updated_at, excluded.updated_at)",
            params![
                target_record_key,
                rec.work_key,
                rec.source_id,
                rec.manga_url,
                rec.manga_title,
                rec.chapter_url,
                rec.chapter_name,
                m_read_at,
                m_dur,
                m_act,
                m_comp,
                m_sv,
                m_actor,
                m_hidden,
                m_vis_ts,
                rec.updated_at.max(now),
            ],
        )?;
        applied_ledger_records += 1;

        if rec.source_id == 0 {
            if let Some((cid, _)) = find_local_chapter_id(&tx, None, None, Some(&norm_rec_chapter))? {
                // H2.1 护栏：若远端账本带了 manga_url，核对所属作品 rel_path（大小写无关）一致才允许投影，防止跨作品同名文件串台
                let manga_matches = if norm_rec_manga.is_empty() {
                    true
                } else {
                    tx.query_row(
                        "SELECT w.rel_path FROM chapters c JOIN works w ON w.id = c.work_id WHERE c.id = ?1",
                        [cid],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                    .map(|wr| normalize_rel_path(&wr).eq_ignore_ascii_case(&norm_rec_manga))
                    .unwrap_or(false)
                };
                if !manga_matches {
                    continue;
                }

                if m_sv > 0 && m_comp == 0 {
                    // 显式未读指令（state_version > 0 && completed = 0）：
                    // - 若本机章节仍为已读（is_read = 1），必须压回未读并清零；
                    // - 若本次刚收到更高版本的显式未读（且同批章节未携带未读在读进度），执行一次清零；
                    // - 若只是重复同步相同版本的显式未读且本机已为未读，绝不抹掉未读态下新翻的 read_page！
                    if explicit_unread_bumped && !chapters_with_unread_progress.contains(&cid) {
                        tx.execute(
                            "UPDATE chapters
                             SET is_read = 0,
                                 read_page = 0,
                                 marked_read_at = NULL,
                                 updated_at = MAX(updated_at, ?1)
                             WHERE id = ?2",
                            params![now, cid],
                        )?;
                    } else {
                        tx.execute(
                            "UPDATE chapters
                             SET is_read = 0,
                                 read_page = 0,
                                 marked_read_at = NULL,
                                 updated_at = MAX(updated_at, ?1)
                             WHERE id = ?2 AND is_read = 1",
                            params![now, cid],
                        )?;
                    }
                } else if m_comp == 1 {
                    tx.execute(
                        "UPDATE chapters
                         SET is_read = 1,
                             updated_at = MAX(updated_at, ?1)
                         WHERE id = ?2 AND is_read = 0",
                        params![now, cid],
                    )?;
                }
                if m_read_at > 0 {
                    tx.execute(
                        "UPDATE chapters
                         SET last_read_at = MAX(COALESCE(last_read_at, 0), ?1),
                             last_opened_at = MAX(COALESCE(last_opened_at, 0), ?1),
                             history_hidden_at = CASE
                                 WHEN ?2 = 1 AND ?3 > history_visibility_updated_at AND ?3 >= MAX(COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0), ?1)
                                 THEN ?3
                                 WHEN ?2 = 0 AND ?1 > COALESCE(history_hidden_at, 0)
                                 THEN NULL
                                 ELSE history_hidden_at
                             END,
                             history_visibility_updated_at = MAX(history_visibility_updated_at, ?3),
                             updated_at = MAX(updated_at, ?4)
                         WHERE id = ?5",
                        params![m_read_at, m_hidden, m_vis_ts, now, cid],
                    )?;
                }
                // H3.2 修复：不再冒用 req.client_id 把账本总时长 m_dur 反写回 reading_duration_buckets，
                // 桶表仅由真实设备上报的 req.durations 维护，总时长由 load_effective_local_durations 统一取 MAX(buckets, ledger)。
            }
        }
    }

    // 8) 合并随机冷却池（仅接受 1 小时窗口内的作品冷却记录并维持 50 部上限）
    let cooldown_cutoff = now - 60 * 60 * 1000;
    tx.execute("DELETE FROM random_cooldown WHERE picked_at < ?1", [cooldown_cutoff])?;
    for cd in &req.random_cooldowns {
        if cd.picked_at < cooldown_cutoff {
            continue;
        }
        let Some(work_id) =
            find_local_work_id(&tx, cd.work_sync_uid.as_deref(), cd.work_rel_path.as_deref())?
        else {
            continue;
        };
        let first_ch_id: Option<i64> = tx
            .query_row(
                "SELECT id FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL ORDER BY rel_path ASC LIMIT 1",
                [work_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(ch_id) = first_ch_id else {
            continue;
        };
        tx.execute(
            "INSERT INTO random_cooldown (work_id, chapter_id, picked_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(work_id) DO UPDATE SET
                picked_at = MAX(picked_at, excluded.picked_at)",
            params![work_id, ch_id, cd.picked_at],
        )?;
        applied_cooldowns += 1;
    }
    if applied_cooldowns > 0 {
        tx.execute(
            "DELETE FROM random_cooldown
             WHERE id NOT IN (
                 SELECT id FROM random_cooldown ORDER BY picked_at DESC, id DESC LIMIT 50
             )",
            [],
        )?;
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
        applied_folders,
        applied_chapters,
        applied_marks,
        applied_collections,
        applied_durations,
        applied_personal_lists,
        applied_ledger_records,
        applied_cooldowns,
        unmatched_works,
        unmatched_folders,
        unmatched_chapters,
        unmatched_details,
        server_works: delta.works,
        server_folders: delta.folders,
        server_chapters: delta.chapters,
        server_marks: delta.marks,
        server_collections: delta.collections,
        server_collection_items: delta.collection_items,
        server_durations: delta.durations,
        server_personal_lists: delta.personal_lists,
        server_personal_list_items: delta.personal_list_items,
        server_ledger_records: delta.ledger_records,
        server_random_cooldowns: delta.random_cooldowns,
        cover_changed_work_ids,
        cover_changed_folder_ids,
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
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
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
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resp2.applied_marks, 1);
        assert!(resp2.server_marks[0].deleted_at.is_some());
    }

    #[test]
    fn sync_v2_merges_personal_lists_ledger_cooldown_and_history_visibility() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let t0 = now_unix_ms() - 60_000;

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [t0],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        let w_uid = new_sync_uid();
        let c_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistX', 0, 'ArtistX', ?3, ?3)",
            params![w_uid, rid, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistX/Ep1.cbz', 'zip', 'Ep1', 25, 1, 0, ?3, ?3, ?3)",
            params![c_uid, wid, t0],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        let t1 = t0 + 20_000;
        let resp = merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "mihon-phone-test".to_string(),
                device_name: "Pixel".to_string(),
                since: 0,
                works: vec![],
                chapters: vec![IncomingChapterSync {
                    sync_uid: Some(c_uid.clone()),
                    rel_path: Some("ArtistX/Ep1.cbz".to_string()),
                    read_page: Some(12),
                    is_read: Some(false),
                    last_read_at: Some(t1),
                    last_opened_at: Some(t1),
                    updated_at: t1,
                    ..Default::default()
                }],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![PersonalListSyncRecord {
                    sync_uid: Some("pl-custom-1".to_string()),
                    slug: None,
                    name: "待精读".to_string(),
                    color_key: "purple".to_string(),
                    icon_key: "star".to_string(),
                    sort_order: 5,
                    created_at: t1,
                    updated_at: t1,
                    deleted_at: None,
                }],
                personal_list_items: vec![PersonalListItemSyncRecord {
                    list_sync_uid: Some("pl-custom-1".to_string()),
                    list_slug: None,
                    list_name: Some("待精读".to_string()),
                    work_sync_uid: Some(w_uid.clone()),
                    work_rel_path: Some("ArtistX".to_string()),
                    chapter_sync_uid: None,
                    chapter_rel_path: None,
                    note: "画风很稳".to_string(),
                    added_at: t1,
                    updated_at: t1,
                    deleted_at: None,
                }],
                ledger_records: vec![ReadingLedgerSyncRecord {
                    record_key: "online:999:/m/1:/c/1".to_string(),
                    work_key: "online:999:/m/1".to_string(),
                    source_id: 999,
                    manga_url: "/m/1".to_string(),
                    manga_title: "手机线上连载".to_string(),
                    chapter_url: "/c/1".to_string(),
                    chapter_name: "第 5 话".to_string(),
                    read_at: t1,
                    read_duration: 45_000,
                    has_read_activity: true,
                    completed: true,
                    state_version: 2,
                    state_actor: "phone".to_string(),
                    hidden: false,
                    visibility_updated_at: t1,
                    updated_at: t1,
                }],
                random_cooldowns: vec![RandomCooldownSyncRecord {
                    work_sync_uid: Some(w_uid.clone()),
                    work_rel_path: Some("ArtistX".to_string()),
                    picked_at: t1,
                }],
                ..Default::default()
            },
        )
        .unwrap();

        assert_eq!(resp.applied_chapters, 1);
        assert_eq!(resp.applied_personal_lists, 2); // 1 清单 + 1 条目
        assert_eq!(resp.applied_ledger_records, 1);
        assert_eq!(resp.applied_cooldowns, 1);

        // 验证本地章节 last_opened_at 已同步推进至 t1
        let opened_at: Option<i64> = conn
            .query_row(
                "SELECT last_opened_at FROM chapters WHERE id = ?1",
                [cid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(opened_at, Some(t1));

        // 验证个人清单与备注可读
        let lists = crate::db::personal_lists::list_personal_lists(&conn).unwrap();
        let custom = lists.iter().find(|l| l.name == "待精读").unwrap();
        assert_eq!(custom.color_key, "purple");
        assert_eq!(custom.item_count, 1);
        let items =
            crate::db::personal_lists::list_personal_list_items(&conn, Some(custom.id), None, None)
                .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].note, "画风很稳");

        // 验证冷却池已写入
        let cool_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM random_cooldown WHERE work_id = ?1",
                [wid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(cool_count, 1);
    }

    #[test]
    fn field_level_work_timestamps_and_future_clock_clamp_prevent_overwrite() {
        let tmp = tempdir().unwrap();
        let db = crate::db::Database::open(tmp.path().join("field_sync.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();
        let t0 = now - 60_000;
        let t1 = now - 20_000;
        let t2 = now - 10_000;
        let w_uid = new_sync_uid();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/M', 'M', 1, ?1, ?1)",
            [t0],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, translated_title, favorite, title_updated_at, favorite_updated_at, notes_updated_at, reader_prefs_updated_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA', 0, 'ArtistA', '电脑新译名', 0, ?3, ?4, ?4, ?4, ?4, ?3)",
            params![w_uid, rid, t1, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        // 手机在 t2（比 t1 晚）只改了收藏 favorite=true，译名仍停留在旧值且 title_updated_at=t0
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone-1".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid.clone()),
                    rel_path: Some("ArtistA".to_string()),
                    translated_title: Some("旧译名".to_string()),
                    favorite: Some(true),
                    title_updated_at: Some(t0),
                    favorite_updated_at: Some(t2),
                    updated_at: t2,
                    ..Default::default()
                }],
                chapters: vec![],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let (trans, fav, updated_at): (Option<String>, i64, i64) = conn
            .query_row(
                "SELECT translated_title, favorite, updated_at FROM works WHERE id = ?1",
                [wid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        // 收藏更新为 true，但电脑的新译名必须保留不被旧译名覆盖！
        assert_eq!(trans.as_deref(), Some("电脑新译名"));
        assert_eq!(fav, 1);
        assert_eq!(updated_at, t2);

        // 未来 1 年的恶意/错乱时间戳必须被钳位到当前时间附近，不能锁死后续更新
        let far_future = now + 365 * 24 * 3600 * 1000i64;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "broken-clock".to_string(),
                device_name: "Broken".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid),
                    rel_path: Some("ArtistA".to_string()),
                    notes: Some("错乱时钟备注".to_string()),
                    notes_updated_at: Some(far_future),
                    updated_at: far_future,
                    ..Default::default()
                }],
                chapters: vec![],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let notes_ts: i64 = conn
            .query_row(
                "SELECT notes_updated_at FROM works WHERE id = ?1",
                [wid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(notes_ts <= now_unix_ms() + 1000, "future timestamp must be clamped");
    }

    #[test]
    fn store_sync_cover_for_hash_preserves_remote_hash_and_merges_page_pointers() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();

        // 构造合法 PNG 字节，验证非 WebP 字节按远端声明的 expected_hash 落盘后可被 load_sync_cover 精确命中
        let img = image::RgbaImage::from_pixel(16, 24, image::Rgba([200, 80, 120, 255]));
        let mut png_bytes = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut png_bytes), image::ImageFormat::Png)
            .unwrap();

        let remote_hash = sha256_hex(&png_bytes);
        let stored_hash = store_sync_cover_for_hash(&cache, &remote_hash, &png_bytes).unwrap();
        assert_eq!(stored_hash, remote_hash);
        let loaded = load_sync_cover(&cache, &remote_hash).unwrap().unwrap();
        assert!(!loaded.is_empty());

        // 验证页指针 + date_added 双向同步合流与未来时间戳钳位
        let db = crate::db::Database::open(tmp.path().join("sync.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();
        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/M', 'M', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        let w_uid = new_sync_uid();
        let c_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, date_added, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA', 0, 'ArtistA', ?3, ?3, ?3)",
            params![&w_uid, rid, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA/Ch1.cbz', 'zip', 'Ch1', 20, 0, 0, ?3, ?3)",
            params![&c_uid, wid, now],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        let older_import = now - 86_400_000;
        let cover_ts = now + 1000;
        let far_future = now + 365 * 24 * 3600 * 1000i64;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid.clone()),
                    rel_path: Some("ArtistA".to_string()),
                    cover_source_chapter_rel: Some("ArtistA/Ch1.cbz".to_string()),
                    cover_source_page_index: Some(4),
                    custom_cover_updated_at: Some(cover_ts),
                    date_added: Some(older_import),
                    updated_at: cover_ts,
                    ..Default::default()
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: Some(c_uid.clone()),
                    rel_path: Some("ArtistA/Ch1.cbz".to_string()),
                    custom_cover_hash: Some(remote_hash.clone()),
                    cover_source_page_index: Some(7),
                    custom_cover_updated_at: Some(far_future),
                    updated_at: cover_ts,
                    ..Default::default()
                }],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let (w_rel, w_page, w_date): (Option<String>, Option<i64>, i64) = conn
            .query_row(
                "SELECT cover_source_chapter_rel, cover_source_page_index, date_added FROM works WHERE id = ?1",
                [wid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(w_rel.as_deref(), Some("ArtistA/Ch1.cbz"));
        assert_eq!(w_page, Some(4));
        assert_eq!(w_date, older_import);

        let (c_hash, c_page, c_ts): (Option<String>, Option<i64>, i64) = conn
            .query_row(
                "SELECT custom_cover_hash, cover_source_page_index, custom_cover_updated_at FROM chapters WHERE id = ?1",
                [cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(c_hash.as_deref(), Some(remote_hash.as_str()));
        assert_eq!(c_page, Some(7));
        assert!(c_ts <= now_unix_ms() + 1000, "chapter cover ts must be clamped");
    }

    #[test]
    fn sync_merges_chapter_prefs_and_custom_order_with_lww() {
        let tmp = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(tmp.path().join("sync_prefs.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/M', 'M', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        let w_uid = new_sync_uid();
        let c_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, date_added, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistB', 0, 'ArtistB', ?3, ?3, ?3)",
            params![&w_uid, rid, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistB/Ch1.cbz', 'zip', 'Ch1', 20, 0, 0, ?3, ?3)",
            params![&c_uid, wid, now],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        let ts1 = now + 2000;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid.clone()),
                    rel_path: Some("ArtistB".to_string()),
                    chapter_sort_mode: Some("custom".to_string()),
                    chapter_sort_dir: Some("asc".to_string()),
                    chapter_display_mode: Some("translated_and_original".to_string()),
                    chapter_prefs_updated_at: Some(ts1),
                    updated_at: ts1,
                    ..Default::default()
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: Some(c_uid.clone()),
                    rel_path: Some("ArtistB/Ch1.cbz".to_string()),
                    custom_order: Some(3),
                    custom_order_updated_at: Some(ts1),
                    updated_at: ts1,
                    ..Default::default()
                }],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let (sm, sd, dm, pts): (String, String, String, i64) = conn
            .query_row(
                "SELECT chapter_sort_mode, chapter_sort_dir, chapter_display_mode, chapter_prefs_updated_at FROM works WHERE id = ?1",
                [wid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(sm, "custom");
        assert_eq!(sd, "asc");
        assert_eq!(dm, "translated_and_original");
        assert_eq!(pts, ts1);

        let (co, cots): (i64, i64) = conn
            .query_row(
                "SELECT custom_order, custom_order_updated_at FROM chapters WHERE id = ?1",
                [cid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(co, 3);
        assert_eq!(cots, ts1);

        // 旧时间戳不能覆盖较新偏好与排位
        let ts_older = now + 500;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid),
                    rel_path: Some("ArtistB".to_string()),
                    chapter_sort_mode: Some("alphabet".to_string()),
                    chapter_display_mode: Some("original_only".to_string()),
                    chapter_prefs_updated_at: Some(ts_older),
                    updated_at: ts_older,
                    ..Default::default()
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: Some(c_uid),
                    rel_path: Some("ArtistB/Ch1.cbz".to_string()),
                    custom_order: Some(9),
                    custom_order_updated_at: Some(ts_older),
                    updated_at: ts_older,
                    ..Default::default()
                }],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let (sm2, co2): (String, i64) = (
            conn.query_row("SELECT chapter_sort_mode FROM works WHERE id = ?1", [wid], |r| r.get(0)).unwrap(),
            conn.query_row("SELECT custom_order FROM chapters WHERE id = ?1", [cid], |r| r.get(0)).unwrap(),
        );
        assert_eq!(sm2, "custom");
        assert_eq!(co2, 3);
    }

    #[test]
    fn sync_merge_applies_and_resets_custom_work_and_chapter_covers_by_lww() {
        let dir = tempdir().unwrap();
        let db = Database::open(dir.path().join("cover_reset.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        let w_uid = new_sync_uid();
        let c_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, favorite, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistCover', 0, 'ArtistCover', 1, ?3, ?3)",
            params![w_uid, root_id, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistCover/Ch1.cbz', 'zip', 'Ch1', 20, 0, 0, ?3, ?3)",
            params![c_uid, wid, now],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        let hash1 = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
        let ts_set = now + 1000;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid.clone()),
                    rel_path: Some("ArtistCover".to_string()),
                    custom_cover_hash: Some(hash1.to_string()),
                    cover_source_chapter_rel: Some("ArtistCover/Ch1.cbz".to_string()),
                    cover_source_page_index: Some(0),
                    custom_cover_updated_at: Some(ts_set),
                    updated_at: ts_set,
                    ..Default::default()
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: Some(c_uid.clone()),
                    rel_path: Some("ArtistCover/Ch1.cbz".to_string()),
                    custom_cover_hash: Some(hash1.to_string()),
                    cover_source_page_index: Some(2),
                    custom_cover_updated_at: Some(ts_set),
                    updated_at: ts_set,
                    ..Default::default()
                }],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let (wh, wts): (Option<String>, i64) = conn
            .query_row(
                "SELECT custom_cover_hash, custom_cover_updated_at FROM works WHERE id = ?1",
                [wid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(wh.as_deref(), Some(hash1));
        assert_eq!(wts, ts_set);

        // 远端旧版本未携带 custom_cover_updated_at (0) 绝不能误清本地封面
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone-old".to_string(),
                device_name: "OldPhone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid.clone()),
                    rel_path: Some("ArtistCover".to_string()),
                    custom_cover_hash: None,
                    custom_cover_updated_at: Some(0),
                    updated_at: ts_set + 500,
                    ..Default::default()
                }],
                chapters: vec![],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();
        let wh_after_old: Option<String> = conn
            .query_row("SELECT custom_cover_hash FROM works WHERE id = ?1", [wid], |r| r.get(0))
            .unwrap();
        assert_eq!(wh_after_old.as_deref(), Some(hash1));

        // 远端显式还原默认封面（hash=None, custom_cover_updated_at > ts_set）应清空本地封面
        let ts_reset = now + 2000;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                works: vec![IncomingWorkSync {
                    sync_uid: Some(w_uid),
                    rel_path: Some("ArtistCover".to_string()),
                    custom_cover_hash: None,
                    cover_source_chapter_rel: None,
                    cover_source_page_index: None,
                    custom_cover_updated_at: Some(ts_reset),
                    updated_at: ts_reset,
                    ..Default::default()
                }],
                chapters: vec![IncomingChapterSync {
                    sync_uid: Some(c_uid),
                    rel_path: Some("ArtistCover/Ch1.cbz".to_string()),
                    custom_cover_hash: None,
                    cover_source_page_index: None,
                    custom_cover_updated_at: Some(ts_reset),
                    updated_at: ts_reset,
                    ..Default::default()
                }],
                marks: vec![],
                collections: vec![],
                collection_items: vec![],
                durations: vec![],
                personal_lists: vec![],
                personal_list_items: vec![],
                ledger_records: vec![],
                random_cooldowns: vec![],
                ..Default::default()
            },
        )
        .unwrap();

        let (wh_reset, wrel_reset, wts_reset): (Option<String>, Option<String>, i64) = conn
            .query_row(
                "SELECT custom_cover_hash, cover_source_chapter_rel, custom_cover_updated_at FROM works WHERE id = ?1",
                [wid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert!(wh_reset.is_none());
        assert!(wrel_reset.is_none());
        assert_eq!(wts_reset, ts_reset);

        let (ch_reset, cts_reset): (Option<String>, i64) = conn
            .query_row(
                "SELECT custom_cover_hash, custom_cover_updated_at FROM chapters WHERE id = ?1",
                [cid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(ch_reset.is_none());
        assert_eq!(cts_reset, ts_reset);
    }

    #[test]
    fn sync_merges_folders_translation_cover_and_order_with_lww() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms() - 10_000;

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        let w_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF', 0, 'ArtistF', ?3, ?3)",
            params![w_uid, root_id, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        let f_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO chapter_folders (sync_uid, work_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF/SeriesX', 'SeriesX', ?3, ?3)",
            params![f_uid, wid, now],
        )
        .unwrap();
        let fid = conn.last_insert_rowid();

        let ts1 = now + 2000;
        let hash1 = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
        let resp1 = merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                folders: vec![IncomingFolderSync {
                    sync_uid: None,
                    rel_path: Some("ArtistF/SeriesX".to_string()),
                    translated_title: Some("同步文件夹译名".to_string()),
                    title_updated_at: Some(ts1),
                    custom_cover_hash: Some(hash1.to_string()),
                    cover_source_chapter_rel: Some("ArtistF/SeriesX/001.cbz".to_string()),
                    cover_source_page_index: Some(3),
                    custom_cover_updated_at: Some(ts1),
                    custom_order: Some(2),
                    custom_order_updated_at: Some(ts1),
                    updated_at: ts1,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resp1.applied_folders, 1);
        assert_eq!(resp1.cover_changed_folder_ids, vec![fid]);
        assert_eq!(resp1.server_folders.len(), 1);
        assert_eq!(
            resp1.server_folders[0].translated_title.as_deref(),
            Some("同步文件夹译名")
        );

        // 远端显式还原文件夹封面
        let ts2 = now + 4000;
        let resp2 = merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                folders: vec![IncomingFolderSync {
                    sync_uid: Some(f_uid),
                    rel_path: Some("ArtistF/SeriesX".to_string()),
                    custom_cover_hash: None,
                    cover_source_chapter_rel: None,
                    cover_source_page_index: None,
                    custom_cover_updated_at: Some(ts2),
                    updated_at: ts2,
                    ..Default::default()
                }],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resp2.applied_folders, 1);
        assert_eq!(resp2.cover_changed_folder_ids, vec![fid]);
        let cov_after: Option<String> = conn
            .query_row(
                "SELECT custom_cover_hash FROM chapter_folders WHERE id = ?1",
                [fid],
                |r| r.get(0),
            )
            .unwrap();
        assert!(cov_after.is_none());
    }

    #[test]
    fn sync_explicit_unread_preserves_unread_progress_and_blocks_stale_read() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("explicit_unread_progress.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let t0 = now_unix_ms() - 60_000;

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [t0],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, created_at, updated_at)
             VALUES ('w-eu-1', ?1, 'ArtistEU', 0, 'ArtistEU', ?2, ?2)",
            params![root_id, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        // 篇目 A：已撤回未读（state_version=20, completed=0），并在未读态重读到第 52 页
        conn.execute(
            "INSERT INTO chapters (
                sync_uid, work_id, rel_path, source_type, original_title,
                page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at
             ) VALUES ('c-eu-a', ?1, 'ArtistEU/EpA.cbz', 'zip', 'EpA', 73, 52, 0, ?2, ?2, ?2, ?2)",
            params![wid, t0 + 10_000],
        )
        .unwrap();
        let cid_a = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO reading_ledger (
                record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor, hidden, updated_at
             ) VALUES (
                'record:eu_a', 'work:0:eu', 0, 'ArtistEU', 'ArtistEU',
                'ArtistEU/EpA.cbz', 'EpA', ?1, 10000, 1, 0, 20, 'migration-fix-20261221', 0, ?1
             )",
            [t0],
        )
        .unwrap();

        // 篇目 B：本机仍是旧已读（is_read=1, read_page=39），收到 state_version=20, completed=0 应被压回未读 0 页
        conn.execute(
            "INSERT INTO chapters (
                sync_uid, work_id, rel_path, source_type, original_title,
                page_count, read_page, is_read, last_read_at, marked_read_at, created_at, updated_at
             ) VALUES ('c-eu-b', ?1, 'ArtistEU/EpB.cbz', 'zip', 'EpB', 40, 39, 1, ?2, ?2, ?2, ?2)",
            params![wid, t0],
        )
        .unwrap();
        let cid_b = conn.last_insert_rowid();

        // 1) 重复同步同版本显式未读 + 对端混入旧的 is_read=true（不能清零 EpA 的 52 页，也不能复活已读；但必须压回 EpB）
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                chapters: vec![
                    IncomingChapterSync {
                        rel_path: Some("ArtistEU/EpA.cbz".to_string()),
                        read_page: Some(72),
                        is_read: Some(true),
                        last_read_at: Some(t0 + 20_000),
                        marked_read_at: Some(t0 + 20_000),
                        updated_at: t0 + 20_000,
                        ..Default::default()
                    },
                    IncomingChapterSync {
                        rel_path: Some("ArtistEU/EpB.cbz".to_string()),
                        read_page: Some(39),
                        is_read: Some(true),
                        last_read_at: Some(t0),
                        updated_at: t0,
                        ..Default::default()
                    },
                ],
                ledger_records: vec![
                    ReadingLedgerSyncRecord {
                        record_key: "record:eu_a".to_string(),
                        work_key: "work:0:eu".to_string(),
                        source_id: 0,
                        manga_url: "ArtistEU".to_string(),
                        manga_title: "ArtistEU".to_string(),
                        chapter_url: "ArtistEU/EpA.cbz".to_string(),
                        chapter_name: "EpA".to_string(),
                        read_at: t0 + 10_000,
                        read_duration: 10_000,
                        has_read_activity: true,
                        completed: false,
                        state_version: 20,
                        state_actor: "migration-fix-20261221".to_string(),
                        hidden: false,
                        visibility_updated_at: t0,
                        updated_at: t0 + 10_000,
                    },
                    ReadingLedgerSyncRecord {
                        record_key: "record:eu_b".to_string(),
                        work_key: "work:0:eu".to_string(),
                        source_id: 0,
                        manga_url: "ArtistEU".to_string(),
                        manga_title: "ArtistEU".to_string(),
                        chapter_url: "ArtistEU/EpB.cbz".to_string(),
                        chapter_name: "EpB".to_string(),
                        read_at: t0,
                        read_duration: 10_000,
                        has_read_activity: true,
                        completed: false,
                        state_version: 20,
                        state_actor: "migration-fix-20261221".to_string(),
                        hidden: false,
                        visibility_updated_at: t0,
                        updated_at: t0 + 10_000,
                    },
                ],
                ..Default::default()
            },
        )
        .unwrap();

        let (a_read, a_page, a_mra): (i64, i64, Option<i64>) = conn
            .query_row(
                "SELECT is_read, read_page, marked_read_at FROM chapters WHERE id = ?1",
                [cid_a],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(a_read, 0, "显式未读必须拦截对端旧的 is_read=true");
        assert_eq!(a_page, 52, "同版本显式未读重复同步绝不能清零未读态已翻到的页码");
        assert_eq!(a_mra, None);

        let (b_read, b_page, b_mra): (i64, i64, Option<i64>) = conn
            .query_row(
                "SELECT is_read, read_page, marked_read_at FROM chapters WHERE id = ?1",
                [cid_b],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(b_read, 0, "旧已读必须被显式未读压回未读");
        assert_eq!(b_page, 0);
        assert_eq!(b_mra, None);

        // 2) 对端发来同版本显式未读 + 新的未读翻页（is_read=false, read_page=60），应正常推进到 60
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                chapters: vec![IncomingChapterSync {
                    rel_path: Some("ArtistEU/EpA.cbz".to_string()),
                    read_page: Some(60),
                    is_read: Some(false),
                    last_read_at: Some(t0 + 30_000),
                    updated_at: t0 + 30_000,
                    ..Default::default()
                }],
                ledger_records: vec![ReadingLedgerSyncRecord {
                    record_key: "record:eu_a".to_string(),
                    work_key: "work:0:eu".to_string(),
                    source_id: 0,
                    manga_url: "ArtistEU".to_string(),
                    manga_title: "ArtistEU".to_string(),
                    chapter_url: "ArtistEU/EpA.cbz".to_string(),
                    chapter_name: "EpA".to_string(),
                    read_at: t0 + 30_000,
                    read_duration: 12_000,
                    has_read_activity: true,
                    completed: false,
                    state_version: 20,
                    state_actor: "migration-fix-20261221".to_string(),
                    hidden: false,
                    visibility_updated_at: t0,
                    updated_at: t0 + 30_000,
                }],
                ..Default::default()
            },
        )
        .unwrap();

        let (a_read2, a_page2): (i64, i64) = conn
            .query_row(
                "SELECT is_read, read_page FROM chapters WHERE id = ?1",
                [cid_a],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(a_read2, 0);
        assert_eq!(a_page2, 60, "显式未读状态下应允许同步推进新的未读页码");
    }

    #[test]
    fn sync_merge_opened_only_and_remote_zero_do_not_overwrite_real_progress() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let t0 = 1_760_000_000_000_i64;

        conn.execute(
            "INSERT INTO library_roots (path, name, created_at, updated_at) VALUES ('/lib', 'lib', ?1, ?1)",
            [t0],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistW', 'ArtistW', ?3, ?3)",
            params![new_sync_uid(), root_id, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        // 场景 A：本机在 t0+60s 仅点开看过一眼（read_page=0, last_read_at=NULL, last_opened_at=t0+60s），
        // 对端在更早的 t0+30s 真实翻到了第 119 页（read_page=118, last_read_at=t0+30s）
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistW/CaseA.cbz', 'zip', 'CaseA', 244, 0, 0, NULL, ?3, ?4, ?3)",
            params![new_sync_uid(), wid, t0 + 60_000, t0],
        )
        .unwrap();
        let cid_a = conn.last_insert_rowid();

        // 场景 B：本机曾经在 t0 读到第 59 页，又在 t0+60s 点开没翻页（last_read_at=t0, last_opened_at=t0+60s）；
        // 对端在 t0+30s 真实推进到了第 119 页（read_page=118, last_read_at=t0+30s）
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistW/CaseB.cbz', 'zip', 'CaseB', 244, 58, 0, ?3, ?4, ?3, ?4)",
            params![new_sync_uid(), wid, t0, t0 + 60_000],
        )
        .unwrap();
        let cid_b = conn.last_insert_rowid();

        // 场景 C：本机在 t0+30s 真实读到了第 119 页（read_page=118）；
        // 对端（例如同步前手机误点未翻页）在 t0+60s 传回 read_page=0, is_read=false（无显式未读账本）
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistW/CaseC.cbz', 'zip', 'CaseC', 244, 118, 0, ?3, ?3, ?4, ?3)",
            params![new_sync_uid(), wid, t0 + 30_000, t0],
        )
        .unwrap();
        let cid_c = conn.last_insert_rowid();

        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "phone".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                chapters: vec![
                    IncomingChapterSync {
                        rel_path: Some("ArtistW/CaseA.cbz".to_string()),
                        read_page: Some(118),
                        is_read: Some(false),
                        last_read_at: Some(t0 + 30_000),
                        last_opened_at: Some(t0 + 30_000),
                        updated_at: t0 + 30_000,
                        ..Default::default()
                    },
                    IncomingChapterSync {
                        rel_path: Some("ArtistW/CaseB.cbz".to_string()),
                        read_page: Some(118),
                        is_read: Some(false),
                        last_read_at: Some(t0 + 30_000),
                        last_opened_at: Some(t0 + 30_000),
                        updated_at: t0 + 30_000,
                        ..Default::default()
                    },
                    IncomingChapterSync {
                        rel_path: Some("ArtistW/CaseC.cbz".to_string()),
                        read_page: Some(0),
                        is_read: Some(false),
                        last_read_at: Some(t0 + 60_000),
                        last_opened_at: Some(t0 + 60_000),
                        updated_at: t0 + 60_000,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
        )
        .unwrap();

        let (a_page, a_opened): (i64, Option<i64>) = conn
            .query_row(
                "SELECT read_page, last_opened_at FROM chapters WHERE id = ?1",
                [cid_a],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(a_page, 118, "仅打开未翻页不应挡住对端真实进度");
        assert_eq!(a_opened, Some(t0 + 60_000), "阅读历史打开时间仍应保留最新值");

        let b_page: i64 = conn
            .query_row("SELECT read_page FROM chapters WHERE id = ?1", [cid_b], |r| r.get(0))
            .unwrap();
        assert_eq!(b_page, 118, "旧页码仅刷新 last_opened_at 不应挡住对端更新的 last_read_at 进度");

        let c_page: i64 = conn
            .query_row("SELECT read_page FROM chapters WHERE id = ?1", [cid_c], |r| r.get(0))
            .unwrap();
        assert_eq!(c_page, 118, "非显式未读场景下，对端误点产生的 0 页绝不能清空本机中途进度");
    }

    #[test]
    fn h1_h2_h3_tiebreak_duration_only_and_soft_deleted_ledger_guards() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, created_at, updated_at) VALUES ('/lib', 'lib', ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();

        // 准备两部作品：WorkA（活跃）、WorkB（活跃），各含同名文件名但不同 rel_path，外加 WorkDel（含已软删章节）
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA', 'ArtistA', ?3, ?3)",
            params![new_sync_uid(), rid, now],
        )
        .unwrap();
        let wid_a = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, history_hidden_at, history_visibility_updated_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA/ch1.cbz', 'zip', 'ch1', 40, 10, 0, ?3, ?3, ?4, ?4, ?3, ?3)",
            params![new_sync_uid(), wid_a, now - 10_000, now - 5_000],
        )
        .unwrap();
        let cid_a = conn.last_insert_rowid();

        // H1 平局对称性：本地 sv=2, completed=0, actor="z-phone"；入站 sv=2, completed=true, actor="a-pc"
        // 按 (state_version, state_actor) 字典序，"z-phone" > "a-pc"，本地 completed=0 必须保留！
        conn.execute(
            "INSERT INTO reading_ledger (
                record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor,
                hidden, visibility_updated_at, updated_at
             ) VALUES ('rec:a1', 'work:a', 0, 'ArtistA', 'ArtistA', 'ArtistA/ch1.cbz', 'ch1', ?1, 120000, 1, 0, 2, 'z-phone', 1, ?2, ?2)",
            params![now - 10_000, now - 5_000],
        )
        .unwrap();

        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "mihon-vienna-test".to_string(),
                device_name: "Phone".to_string(),
                since: 0,
                ledger_records: vec![
                    ReadingLedgerSyncRecord {
                        record_key: "rec:a1".to_string(),
                        work_key: "work:a".to_string(),
                        source_id: 0,
                        manga_url: "ArtistA".to_string(),
                        manga_title: "ArtistA".to_string(),
                        chapter_url: "ArtistA/ch1.cbz".to_string(),
                        chapter_name: "ch1".to_string(),
                        read_at: now - 10_000,
                        read_duration: 180_000,
                        has_read_activity: true,
                        completed: true,
                        state_version: 2,
                        state_actor: "a-pc".to_string(),
                        hidden: false,
                        visibility_updated_at: now - 10_000,
                        updated_at: now,
                    },
                    // H2 跨作品防串台：chapter_url 命中 ArtistA/ch1.cbz，但 manga_url 指向 OtherArtist，绝不能把 cid_a 标已读
                    ReadingLedgerSyncRecord {
                        record_key: "rec:collision".to_string(),
                        work_key: "work:other".to_string(),
                        source_id: 0,
                        manga_url: "OtherArtist".to_string(),
                        manga_title: "OtherArtist".to_string(),
                        chapter_url: "ArtistA/ch1.cbz".to_string(),
                        chapter_name: "ch1".to_string(),
                        read_at: now,
                        read_duration: 60_000,
                        has_read_activity: true,
                        completed: true,
                        state_version: 99,
                        state_actor: "z-other".to_string(),
                        hidden: false,
                        visibility_updated_at: now,
                        updated_at: now,
                    },
                ],
                ..Default::default()
            },
        )
        .unwrap();

        let (comp_a, actor_a): (i64, String) = conn
            .query_row(
                "SELECT completed, state_actor FROM reading_ledger WHERE record_key = 'rec:a1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(comp_a, 0, "同版本平局应按 state_actor 字典序收敛，z-phone 胜过 a-pc");
        assert_eq!(actor_a, "z-phone");

        let ch_is_read: i64 = conn
            .query_row("SELECT is_read FROM chapters WHERE id = ?1", [cid_a], |r| r.get(0))
            .unwrap();
        assert_eq!(ch_is_read, 0, "H2：manga_url 不匹配的账本绝不可跨作品投影修改 chapters");

        // H3.2：账本合并绝不冒用 req.client_id 写 reading_duration_buckets
        let forged_bucket_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM reading_duration_buckets WHERE chapter_id = ?1 AND client_id = 'mihon-vienna-test'",
                [cid_a],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(forged_bucket_cnt, 0, "账本合并不应冒用 req.client_id 反写时长桶");

        // H3.1：duration_only 仅累加时长，不刷新 read_at，不复活 hidden=1
        crate::db::queries::update_chapter_progress_with_guard(
            &conn,
            cid_a,
            10,
            None,
            None,
            Some(30_000),
            crate::db::queries::ProgressWriteGuard {
                duration_only: true,
                ..Default::default()
            },
        )
        .unwrap();
        let (ra_after, hid_after, dur_after): (i64, i64, i64) = conn
            .query_row(
                "SELECT read_at, hidden, read_duration FROM reading_ledger WHERE record_key = 'rec:a1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(ra_after, now - 10_000, "duration_only 绝不能刷新 read_at");
        assert_eq!(hid_after, 1, "duration_only 绝不能把已隐藏历史复活");
        assert_eq!(dur_after, 210_000, "duration_only 应正常累加本次阅读时长");

        // L4 & L5：仅打开未翻页（read_page=0, last_read_at>0）不计入总览在读作品；软删章节的 source_id=0 账本不计入「来自手机」时长
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistOpenOnly', 'ArtistOpenOnly', ?3, ?3)",
            params![new_sync_uid(), rid, now],
        )
        .unwrap();
        let wid_open = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistOpenOnly/p0.cbz', 'zip', 'p0', 20, 0, 0, ?3, ?3, ?3, ?3)",
            params![new_sync_uid(), wid_open, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, deleted_at, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistOld/deleted.cbz', 'zip', 'deleted', 20, ?3, ?3, ?3)",
            params![new_sync_uid(), wid_a, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO reading_ledger (
                record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor,
                hidden, visibility_updated_at, updated_at
             ) VALUES ('rec:deleted', 'work:old', 0, 'ArtistOld', 'ArtistOld', 'ArtistOld/deleted.cbz', 'deleted', ?1, 999000, 1, 1, 1, 'pc', 0, ?1, ?1)",
            [now],
        )
        .unwrap();

        let overview = crate::db::personal_lists::get_reading_overview(&conn).unwrap();
        assert_eq!(overview.read_work_count, 1, "仅 ArtistA(read_page=10) 计入在读；仅打开未翻页与软删章节均不计入");
        assert_eq!(overview.total_read_duration_ms, 210_000, "已软删本地章节的 source_id=0 账本不应虚增总览时长");
    }

    #[test]
    fn audit_report_t2_t5_t6_t7_t8_and_case_insensitive_ledger_guards() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::db::Database::open(&dir.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, created_at, updated_at) VALUES ('/lib', 'lib', ?1, ?1)",
            [now],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, original_title, created_at, updated_at)
             VALUES (?1, ?2, 'SeriesX', 'SeriesX', ?3, ?3)",
            params![new_sync_uid(), rid, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();

        let ch_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (?1, ?2, 'SeriesX/ch01.cbz', 'zip', 'ch01', 150, 20, 0, ?3, ?3, ?3, ?3)",
            params![ch_uid, wid, now - 20_000],
        )
        .unwrap();
        let cid = conn.last_insert_rowid();

        // T2：显式未读（sv=1, completed=0）→ 未读态翻到第 20 页 → 连续 3 次纯账本同步（req.chapters 为空）→ 第 20 页始终保留
        conn.execute(
            "INSERT INTO reading_ledger (
                record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor,
                hidden, visibility_updated_at, updated_at
             ) VALUES ('rec:t2', 'work:x', 0, 'SeriesX', 'SeriesX', 'SeriesX/ch01.cbz', 'ch01', ?1, 0, 1, 0, 1, 'phone-1', 0, ?1, ?1)",
            [now - 20_000],
        )
        .unwrap();
        for round in 0..3 {
            merge_sync_changes(
                &mut conn,
                &SyncMergeRequest {
                    client_id: "mihon-vienna-phone1".to_string(),
                    device_name: "Phone".to_string(),
                    since: 0,
                    ledger_records: vec![ReadingLedgerSyncRecord {
                        record_key: "rec:t2".to_string(),
                        work_key: "work:x".to_string(),
                        source_id: 0,
                        manga_url: "SeriesX".to_string(),
                        manga_title: "SeriesX".to_string(),
                        chapter_url: "SeriesX/ch01.cbz".to_string(),
                        chapter_name: "ch01".to_string(),
                        read_at: now - 20_000,
                        read_duration: 0,
                        has_read_activity: true,
                        completed: false,
                        state_version: 1,
                        state_actor: "phone-1".to_string(),
                        hidden: false,
                        visibility_updated_at: now - 20_000,
                        updated_at: now + round * 1000,
                    }],
                    ..Default::default()
                },
            )
            .unwrap();
        }
        let page_after_t2: i64 = conn
            .query_row("SELECT read_page FROM chapters WHERE id = ?1", [cid], |r| r.get(0))
            .unwrap();
        assert_eq!(page_after_t2, 20, "T2：同版本显式未读重复纯账本同步绝不能清空未读态第 20 页进度");

        // T5：手机上传 mihon-vienna-X 桶 600s + 账本 600s，PC 读 300s，连续同步 4 轮稳定收敛为 900s
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "mihon-vienna-X".to_string(),
                device_name: "PhoneX".to_string(),
                since: 0,
                durations: vec![DurationBucketSyncRecord {
                    chapter_sync_uid: Some(ch_uid.clone()),
                    rel_path: Some("SeriesX/ch01.cbz".to_string()),
                    client_id: "mihon-vienna-X".to_string(),
                    duration_ms: 600_000,
                    updated_at: now - 10_000,
                }],
                ledger_records: vec![ReadingLedgerSyncRecord {
                    record_key: "rec:t2".to_string(),
                    work_key: "work:x".to_string(),
                    source_id: 0,
                    manga_url: "SeriesX".to_string(),
                    manga_title: "SeriesX".to_string(),
                    chapter_url: "SeriesX/ch01.cbz".to_string(),
                    chapter_name: "ch01".to_string(),
                    read_at: now - 10_000,
                    read_duration: 600_000,
                    has_read_activity: true,
                    completed: false,
                    state_version: 1,
                    state_actor: "phone-1".to_string(),
                    hidden: false,
                    visibility_updated_at: now - 10_000,
                    updated_at: now - 10_000,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        crate::db::personal_lists::record_local_reading_duration_with_options(&conn, cid, 300_000, true).unwrap();
        for round in 0..4 {
            merge_sync_changes(
                &mut conn,
                &SyncMergeRequest {
                    client_id: "mihon-vienna-X".to_string(),
                    device_name: "PhoneX".to_string(),
                    since: 0,
                    durations: vec![DurationBucketSyncRecord {
                        chapter_sync_uid: Some(ch_uid.clone()),
                        rel_path: Some("SeriesX/ch01.cbz".to_string()),
                        client_id: "mihon-vienna-X".to_string(),
                        duration_ms: 600_000,
                        updated_at: now - 10_000,
                    }],
                    ledger_records: vec![ReadingLedgerSyncRecord {
                        record_key: "rec:t2".to_string(),
                        work_key: "work:x".to_string(),
                        source_id: 0,
                        manga_url: "SeriesX".to_string(),
                        manga_title: "SeriesX".to_string(),
                        chapter_url: "SeriesX/ch01.cbz".to_string(),
                        chapter_name: "ch01".to_string(),
                        read_at: now - 10_000,
                        read_duration: 900_000,
                        has_read_activity: true,
                        completed: false,
                        state_version: 1,
                        state_actor: "phone-1".to_string(),
                        hidden: false,
                        visibility_updated_at: now - 10_000,
                        updated_at: now + round * 1000,
                    }],
                    ..Default::default()
                },
            )
            .unwrap();
        }
        let effective_durs = crate::db::personal_lists::load_effective_local_durations(&conn).unwrap();
        assert_eq!(effective_durs.get(&cid).copied(), Some(900_000), "T5：多轮同步后总时长必须稳定收敛为 900s 不膨胀");

        // T6：手机端真实隐藏时间戳 visibility_updated_at 晚于 PC 打开时间时，隐藏态应同步压到 PC
        let hide_ts = now + 50_000;
        merge_sync_changes(
            &mut conn,
            &SyncMergeRequest {
                client_id: "mihon-vienna-X".to_string(),
                device_name: "PhoneX".to_string(),
                since: 0,
                ledger_records: vec![ReadingLedgerSyncRecord {
                    record_key: "rec:t2".to_string(),
                    work_key: "work:x".to_string(),
                    source_id: 0,
                    manga_url: "SeriesX".to_string(),
                    manga_title: "SeriesX".to_string(),
                    chapter_url: "SeriesX/ch01.cbz".to_string(),
                    chapter_name: "ch01".to_string(),
                    read_at: now - 10_000,
                    read_duration: 900_000,
                    has_read_activity: true,
                    completed: false,
                    state_version: 1,
                    state_actor: "phone-1".to_string(),
                    hidden: true,
                    visibility_updated_at: hide_ts,
                    updated_at: hide_ts,
                }],
                ..Default::default()
            },
        )
        .unwrap();
        let ch_hidden: Option<i64> = conn
            .query_row("SELECT history_hidden_at FROM chapters WHERE id = ?1", [cid], |r| r.get(0))
            .unwrap();
        assert_eq!(ch_hidden, Some(hide_ts), "T6：手机端携带真实 visibility_updated_at 的隐藏态应同步隐藏 PC 章节历史");

        // T7：纯手动标已读（无阅读/打开时间）不进入历史列表，且账本 read_at=0, hidden=1
        let ch2_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
             VALUES (?1, ?2, 'SeriesX/ch02.cbz', 'zip', 'ch02', 40, 0, 0, ?3, ?3)",
            params![ch2_uid, wid, now],
        )
        .unwrap();
        let cid2 = conn.last_insert_rowid();
        crate::db::queries::update_chapter_progress(&conn, cid2, 0, Some(true), None, None).unwrap();
        let (ra2, hid2, comp2): (i64, i64, i64) = conn
            .query_row(
                "SELECT read_at, hidden, completed FROM reading_ledger WHERE source_id = 0 AND LOWER(chapter_url) = LOWER('SeriesX/ch02.cbz')",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((ra2, hid2, comp2), (0, 1, 1), "T7：纯手动标已读不得伪造 read_at 且必须保持 hidden=1");
        let hist_items = crate::db::personal_lists::list_unified_history(&conn, None, 50).unwrap();
        assert!(
            hist_items
                .items
                .iter()
                .all(|item| item.chapter.as_ref().map(|c| c.id) != Some(cid2)),
            "T7：纯手动标已读章节不得出现在统一历史列表中"
        );

        // T8：乐观 CAS 护栏 —— DB 已被推进到 120 页，旧窗口携带 expected_read_page=50 写 51 页必须返回 stale_rejected=true 且不覆写 DB
        conn.execute("UPDATE chapters SET read_page = 120, is_read = 0 WHERE id = ?1", [cid]).unwrap();
        let guard_res = crate::db::queries::update_chapter_progress_with_guard(
            &conn,
            cid,
            51,
            None,
            None,
            None,
            crate::db::queries::ProgressWriteGuard {
                expected_read_page: Some(50),
                expected_is_read: Some(false),
                duration_only: false,
            },
        )
        .unwrap();
        assert!(guard_res.stale_rejected, "T8：旧基线写入必须被 CAS 拦截");
        assert_eq!(guard_res.chapter.read_page, 120, "T8：被拦截后 DB 必须保留 120 页");

        // H2 大小写无关复用：仅大小写不同的路径写入账本时复用同一 record_key / work_key，不分裂重复记录
        conn.execute("UPDATE chapters SET rel_path = 'seriesx/CH01.CBZ' WHERE id = ?1", [cid]).unwrap();
        crate::db::personal_lists::sync_local_chapter_to_ledger(
            &conn,
            cid,
            crate::db::personal_lists::LocalLedgerEvent::Progress {
                at: now + 60_000,
                has_read_activity: true,
            },
        )
        .unwrap();
        let dup_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM reading_ledger WHERE source_id = 0 AND LOWER(chapter_url) = 'seriesx/ch01.cbz'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(dup_cnt, 1, "H2：Windows 仅大小写差异的路径不得在 reading_ledger 分裂出重复记录");
    }
}
