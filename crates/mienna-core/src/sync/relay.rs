use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use reqwest::Method;
use rusqlite::{params, Connection, OptionalExtension};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{verify_tls12_signature, verify_tls13_signature, CryptoProvider},
    pki_types::{CertificateDer, ServerName, UnixTime},
    CertificateError, DigitallySignedStruct, Error as RustlsError, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::{
    archive::cache::ThumbnailCache,
    backup::{export_tachibk_bytes, import_tachibk_bytes, TachibkImportReport},
    error::{CoreError, CoreResult},
    new_sync_uid, now_unix_ms,
    sync::{
        get_sync_changes, load_sync_cover, merge_sync_changes,
        CollectionItemSyncRecord, CollectionSyncRecord, DurationBucketSyncRecord,
        IncomingChapterSync, IncomingFolderSync, IncomingWorkSync, MarkSyncRecord,
        PersonalListItemSyncRecord, PersonalListSyncRecord, RandomCooldownSyncRecord,
        ReadingLedgerSyncRecord, SyncMergeRequest, UnmatchedSyncItem, MAX_FUTURE_SKEW_MS,
    },
};

const RELAY_SETTINGS_KEY: &str = "sync_relay_config";
const SAFETY_SNAPSHOT_INTERVAL_MS: i64 = 12 * 60 * 60 * 1000;
const SAFETY_SNAPSHOT_KEEP_COUNT: usize = 3;
const PRE_CLEAR_SNAPSHOT_KEEP_COUNT: usize = 5;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RelayMode {
    Off,
    Cloud,
    Folder,
    Webdav,
}

impl Default for RelayMode {
    fn default() -> Self {
        Self::Off
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelayConfig {
    #[serde(default)]
    pub mode: RelayMode,
    #[serde(default)]
    pub cloud_url: String,
    #[serde(default)]
    pub cloud_passphrase: String,
    #[serde(default)]
    pub folder_path: String,
    #[serde(default)]
    pub webdav_url: String,
    #[serde(default)]
    pub webdav_username: String,
    #[serde(default)]
    pub webdav_password: String,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub last_sync_at: i64,
    #[serde(default)]
    pub last_uploaded_sha256: String,
    #[serde(default)]
    pub local_dirty: bool,
    #[serde(default)]
    pub last_error_code: Option<String>,
    #[serde(default)]
    pub last_error_message: Option<String>,
    #[serde(default)]
    pub last_error_at: Option<i64>,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            mode: RelayMode::Off,
            cloud_url: String::new(),
            cloud_passphrase: String::new(),
            folder_path: String::new(),
            webdav_url: String::new(),
            webdav_username: String::new(),
            webdav_password: String::new(),
            client_id: format!("mienna-{}", new_sync_uid()),
            device_name: "Mienna".to_string(),
            last_sync_at: 0,
            last_uploaded_sha256: String::new(),
            local_dirty: false,
            last_error_code: None,
            last_error_message: None,
            last_error_at: None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct RelayConfigUpdateRequest {
    pub mode: Option<RelayMode>,
    pub cloud_url: Option<String>,
    pub cloud_passphrase: Option<String>,
    pub folder_path: Option<String>,
    pub webdav_url: Option<String>,
    pub webdav_username: Option<String>,
    pub webdav_password: Option<String>,
    pub device_name: Option<String>,
}

fn default_envelope_schema_version() -> u32 {
    2
}

/// 跨传输层通用离线同步包（JSON + Gzip，局域网共享目录与 WebDAV 完全同构）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyncRelayEnvelope {
    #[serde(default = "default_envelope_schema_version")]
    pub schema_version: u32,
    pub client_id: String,
    pub device_name: String,
    pub generated_at: i64,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkippedPeerError {
    pub filename: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RelaySyncReport {
    pub mode: RelayMode,
    pub synced_at: i64,
    pub peers_merged: usize,
    pub skipped_unchanged_peers: usize,
    pub skipped_upload: bool,
    pub partial_failure: bool,
    pub skipped_peers: Vec<SkippedPeerError>,
    pub clock_skew_ms: Option<i64>,
    pub safety_snapshot_path: Option<String>,
    pub applied_works: usize,
    #[serde(default)]
    pub applied_folders: usize,
    pub applied_chapters: usize,
    pub applied_marks: usize,
    pub applied_collections: usize,
    pub applied_durations: usize,
    pub applied_personal_lists: usize,
    pub applied_ledger_records: usize,
    pub applied_cooldowns: usize,
    pub uploaded_covers: usize,
    pub downloaded_covers: usize,
    pub unmatched_details: Vec<UnmatchedSyncItem>,
}

impl RelaySyncReport {
    pub fn new(mode: RelayMode, downloaded_covers: usize) -> Self {
        Self {
            mode,
            synced_at: now_unix_ms(),
            peers_merged: 0,
            skipped_unchanged_peers: 0,
            skipped_upload: false,
            partial_failure: false,
            skipped_peers: Vec::new(),
            clock_skew_ms: None,
            safety_snapshot_path: None,
            applied_works: 0,
            applied_folders: 0,
            applied_chapters: 0,
            applied_marks: 0,
            applied_collections: 0,
            applied_durations: 0,
            applied_personal_lists: 0,
            applied_ledger_records: 0,
            applied_cooldowns: 0,
            uploaded_covers: 0,
            downloaded_covers,
            unmatched_details: Vec::new(),
        }
    }

    pub fn total_applied(&self) -> usize {
        self.applied_works
            + self.applied_folders
            + self.applied_chapters
            + self.applied_marks
            + self.applied_collections
            + self.applied_durations
            + self.applied_personal_lists
            + self.applied_ledger_records
            + self.applied_cooldowns
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CloudRoomDeviceInfo {
    pub filename: String,
    pub size: u64,
    pub updated_at: i64,
    pub sha256: String,
    pub is_self: bool,
    pub device_name: Option<String>,
    pub last_consumed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SafetySnapshotItem {
    pub filename: String,
    pub size_bytes: u64,
    pub created_at: i64,
}

pub fn load_relay_config(conn: &Connection) -> CoreResult<RelayConfig> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            [RELAY_SETTINGS_KEY],
            |r| r.get(0),
        )
        .optional()?;
    let mut cfg: RelayConfig = match raw {
        Some(s) => serde_json::from_str(&s).unwrap_or_default(),
        None => RelayConfig::default(),
    };
    if cfg.client_id.trim().is_empty() {
        cfg.client_id = format!("mienna-{}", new_sync_uid());
        save_relay_config(conn, &cfg)?;
    }
    Ok(cfg)
}

pub fn save_relay_config(conn: &Connection, cfg: &RelayConfig) -> CoreResult<()> {
    let now = now_unix_ms();
    let json = serde_json::to_string(cfg)
        .map_err(|e| CoreError::InvalidInput(format!("序列化中转配置失败: {e}")))?;
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![RELAY_SETTINGS_KEY, json, now],
    )?;
    Ok(())
}

pub fn build_local_envelope(
    conn: &Connection,
    client_id: &str,
    device_name: &str,
) -> CoreResult<(SyncRelayEnvelope, Vec<String>)> {
    let snapshot = get_sync_changes(conn, 0)?;
    let mut cover_hashes = HashSet::new();

    let works: Vec<IncomingWorkSync> = snapshot
        .works
        .into_iter()
        .filter(|w| w.deleted_at.is_none())
        .map(|w| {
            if let Some(ref h) = w.custom_cover_hash {
                if !h.is_empty() {
                    cover_hashes.insert(h.clone());
                }
            }
            IncomingWorkSync {
                sync_uid: Some(w.sync_uid),
                rel_path: Some(w.rel_path),
                translated_title: w.translated_title,
                favorite: Some(w.favorite),
                rating: w.rating,
                notes: Some(w.notes),
                reading_mode: Some(w.reading_mode),
                spread_offset: Some(w.spread_offset),
                hidden_at: w.hidden_at,
                hidden_updated_at: Some(w.hidden_updated_at),
                custom_cover_hash: w.custom_cover_hash,
                cover_source_chapter_rel: w.cover_source_chapter_rel,
                cover_source_page_index: w.cover_source_page_index,
                custom_cover_updated_at: Some(w.custom_cover_updated_at),
                date_added: Some(w.date_added),
                title_updated_at: Some(w.title_updated_at),
                favorite_updated_at: Some(w.favorite_updated_at),
                notes_updated_at: Some(w.notes_updated_at),
                reader_prefs_updated_at: Some(w.reader_prefs_updated_at),
                chapter_sort_mode: w.chapter_sort_mode,
                chapter_sort_dir: w.chapter_sort_dir,
                chapter_display_mode: w.chapter_display_mode,
                chapter_prefs_updated_at: Some(w.chapter_prefs_updated_at),
                updated_at: w.updated_at,
            }
        })
        .collect();

    let folders: Vec<IncomingFolderSync> = snapshot
        .folders
        .into_iter()
        .filter(|f| f.deleted_at.is_none())
        .map(|f| {
            if let Some(ref h) = f.custom_cover_hash {
                if !h.is_empty() {
                    cover_hashes.insert(h.clone());
                }
            }
            IncomingFolderSync {
                sync_uid: Some(f.sync_uid),
                rel_path: Some(f.rel_path),
                translated_title: f.translated_title,
                title_updated_at: Some(f.title_updated_at),
                custom_cover_hash: f.custom_cover_hash,
                cover_source_chapter_rel: f.cover_source_chapter_rel,
                cover_source_page_index: f.cover_source_page_index,
                custom_cover_updated_at: Some(f.custom_cover_updated_at),
                custom_order: Some(f.custom_order),
                custom_order_updated_at: Some(f.custom_order_updated_at),
                updated_at: f.updated_at,
            }
        })
        .collect();

    let chapters: Vec<IncomingChapterSync> = snapshot
        .chapters
        .into_iter()
        .filter(|c| c.deleted_at.is_none())
        .map(|c| {
            if let Some(ref h) = c.custom_cover_hash {
                if !h.is_empty() {
                    cover_hashes.insert(h.clone());
                }
            }
            IncomingChapterSync {
                sync_uid: Some(c.sync_uid),
                content_hash: c.content_hash,
                rel_path: Some(c.rel_path),
                translated_title: c.translated_title,
                page_count: Some(c.page_count),
                read_page: Some(c.read_page),
                is_read: Some(c.is_read),
                bookmark: Some(c.bookmark),
                bookmark_updated_at: Some(c.bookmark_updated_at),
                last_read_at: c.last_read_at,
                marked_read_at: c.marked_read_at,
                last_opened_at: c.last_opened_at,
                history_hidden_at: c.history_hidden_at,
                history_visibility_updated_at: Some(c.history_visibility_updated_at),
                custom_cover_hash: c.custom_cover_hash,
                cover_source_page_index: c.cover_source_page_index,
                custom_cover_updated_at: Some(c.custom_cover_updated_at),
                custom_order: Some(c.custom_order),
                custom_order_updated_at: Some(c.custom_order_updated_at),
                updated_at: c.updated_at,
            }
        })
        .collect();

    let envelope = SyncRelayEnvelope {
        schema_version: 2,
        client_id: client_id.to_string(),
        device_name: device_name.to_string(),
        generated_at: snapshot.server_time,
        works,
        folders,
        chapters,
        marks: snapshot.marks,
        collections: snapshot.collections,
        collection_items: snapshot.collection_items,
        durations: snapshot.durations,
        personal_lists: snapshot.personal_lists,
        personal_list_items: snapshot.personal_list_items,
        ledger_records: snapshot.ledger_records,
        random_cooldowns: snapshot.random_cooldowns,
    };

    Ok((envelope, cover_hashes.into_iter().collect()))
}

pub fn encode_envelope_gzip(envelope: &SyncRelayEnvelope) -> CoreResult<Vec<u8>> {
    let json_bytes = serde_json::to_vec(envelope)
        .map_err(|e| CoreError::InvalidInput(format!("编码同步包失败: {e}")))?;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(&json_bytes)?;
    Ok(encoder.finish()?)
}

pub fn decode_envelope_gzip(raw: &[u8]) -> CoreResult<SyncRelayEnvelope> {
    let data = if raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
        let mut decoder = GzDecoder::new(raw);
        let mut out = Vec::new();
        decoder.read_to_end(&mut out)?;
        out
    } else {
        raw.to_vec()
    };
    serde_json::from_slice(&data)
        .map_err(|e| CoreError::InvalidInput(format!("解析同步包失败: {e}")))
}

fn collect_envelope_cover_hashes(env: &SyncRelayEnvelope) -> Vec<String> {
    let mut set = HashSet::new();
    for w in &env.works {
        if let Some(ref h) = w.custom_cover_hash {
            if h.len() >= 16 {
                set.insert(h.clone());
            }
        }
    }
    for f in &env.folders {
        if let Some(ref h) = f.custom_cover_hash {
            if h.len() >= 16 {
                set.insert(h.clone());
            }
        }
    }
    for c in &env.chapters {
        if let Some(ref h) = c.custom_cover_hash {
            if h.len() >= 16 {
                set.insert(h.clone());
            }
        }
    }
    set.into_iter().collect()
}

/// 扫描本地数据库已记录但 `sync_covers/` 中尚未缓存的 `custom_cover_hash`（用于补拉历史遗漏或曾因重编码哈希失配的封面）。
fn collect_missing_local_cover_hashes(
    conn: &Connection,
    thumb_cache: &ThumbnailCache,
) -> CoreResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT custom_cover_hash FROM works
         WHERE deleted_at IS NULL AND custom_cover_hash IS NOT NULL AND custom_cover_hash != ''
         UNION
         SELECT DISTINCT custom_cover_hash FROM chapter_folders
         WHERE deleted_at IS NULL AND custom_cover_hash IS NOT NULL AND custom_cover_hash != ''
         UNION
         SELECT DISTINCT custom_cover_hash FROM chapters
         WHERE deleted_at IS NULL AND custom_cover_hash IS NOT NULL AND custom_cover_hash != ''",
    )?;
    let hashes: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut missing = Vec::new();
    for h in hashes {
        if h.len() >= 16 && load_sync_cover(thumb_cache, &h)?.is_none() {
            missing.push(h);
        }
    }
    Ok(missing)
}

fn apply_peer_envelope(
    conn: &mut Connection,
    thumb_cache: Option<&ThumbnailCache>,
    env: SyncRelayEnvelope,
    consumed_fingerprint: Option<&str>,
    report: &mut RelaySyncReport,
) -> CoreResult<()> {
    let req = SyncMergeRequest {
        client_id: env.client_id.clone(),
        device_name: env.device_name.clone(),
        since: i64::MAX, // 中转消费不需要拉取服务端变更列表
        works: env.works,
        folders: env.folders,
        chapters: env.chapters,
        marks: env.marks,
        collections: env.collections,
        collection_items: env.collection_items,
        durations: env.durations,
        personal_lists: env.personal_lists,
        personal_list_items: env.personal_list_items,
        ledger_records: env.ledger_records,
        random_cooldowns: env.random_cooldowns,
    };
    let merged = merge_sync_changes(conn, &req)?;
    report.peers_merged += 1;
    report.applied_works += merged.applied_works;
    report.applied_folders += merged.applied_folders;
    report.applied_chapters += merged.applied_chapters;
    report.applied_marks += merged.applied_marks;
    report.applied_collections += merged.applied_collections;
    report.applied_durations += merged.applied_durations;
    report.applied_personal_lists += merged.applied_personal_lists;
    report.applied_ledger_records += merged.applied_ledger_records;
    report.applied_cooldowns += merged.applied_cooldowns;
    report.unmatched_details.extend(merged.unmatched_details);

    if let Some(tc) = thumb_cache {
        if !merged.cover_changed_work_ids.is_empty() || !merged.cover_changed_folder_ids.is_empty() {
            let arc_cache = crate::archive::cache::ArchiveMemoryCache::new(64 * 1024 * 1024);
            for wid in &merged.cover_changed_work_ids {
                if let Err(err) = crate::server::reader::materialize_work_local_cover_from_db(
                    conn, tc, &arc_cache, *wid, true,
                ) {
                    tracing::warn!(work_id = wid, error = %err, "中转同步后落盘作品 cover.jpg 失败");
                }
            }
            for fid in &merged.cover_changed_folder_ids {
                if let Err(err) = crate::server::reader::materialize_folder_local_cover_from_db(
                    conn, tc, &arc_cache, *fid, true,
                ) {
                    tracing::warn!(folder_id = fid, error = %err, "中转同步后落盘子文件夹 cover.jpg 失败");
                }
            }
        }
    }

    let now = now_unix_ms();
    let fp = consumed_fingerprint.unwrap_or("");
    conn.execute(
        "INSERT INTO sync_relay_peers (client_id, device_name, last_consumed_at, last_consumed_sha256, last_error, last_error_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5)
         ON CONFLICT(client_id) DO UPDATE SET
            device_name = excluded.device_name,
            last_consumed_at = MAX(last_consumed_at, excluded.last_consumed_at),
            last_consumed_sha256 = CASE WHEN excluded.last_consumed_sha256 != '' THEN excluded.last_consumed_sha256 ELSE last_consumed_sha256 END,
            last_error = NULL,
            last_error_at = NULL,
            updated_at = excluded.updated_at",
        params![env.client_id, env.device_name, env.generated_at, fp, now],
    )?;
    Ok(())
}

/// 同步前本地自动安全快照目录（位于数据库同级 `auto_snapshots/`）。
pub fn safety_snapshots_dir_for_db(db_path: &Path) -> PathBuf {
    db_path
        .parent()
        .map(|p| p.join("auto_snapshots"))
        .unwrap_or_else(|| PathBuf::from("auto_snapshots"))
}

fn is_valid_safety_snapshot_name(fname: &str) -> bool {
    (fname.starts_with("pre-sync-") || fname.starts_with("pre-clear-"))
        && fname.ends_with(".tachibk")
        && !fname.contains("..")
        && !fname.contains('/')
        && !fname.contains('\\')
}

fn parse_snapshot_timestamp(fname: &str) -> Option<i64> {
    let stem = fname.strip_suffix(".tachibk")?;
    let last_dash = stem.rfind('-')?;
    stem[last_dash + 1..].parse::<i64>().ok()
}

fn sanitize_snapshot_reason(reason: &str) -> String {
    let cleaned: String = reason
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(32)
        .collect();
    if cleaned.is_empty() {
        "op".to_string()
    } else {
        cleaned.to_ascii_lowercase()
    }
}

/// 若距上次快照超过 12 小时（或尚未留存快照），在同步合并前自动写入一份轻量 `.tachibk` 安全回滚点，滚动保留最近 3 份。
pub fn maybe_create_safety_snapshot(
    conn: &Connection,
    thumb_cache: &ThumbnailCache,
    snapshots_dir: &Path,
    force: bool,
) -> CoreResult<Option<PathBuf>> {
    std::fs::create_dir_all(snapshots_dir)?;
    let existing: Vec<SafetySnapshotItem> = list_safety_snapshots_in_dir(snapshots_dir)?
        .into_iter()
        .filter(|it| it.filename.starts_with("pre-sync-"))
        .collect();
    let now = now_unix_ms();
    if !force {
        if let Some(latest) = existing.first() {
            if now.saturating_sub(latest.created_at) < SAFETY_SNAPSHOT_INTERVAL_MS {
                return Ok(None);
            }
        }
    }

    let bytes = export_tachibk_bytes(conn, thumb_cache)?;
    let fname = format!("pre-sync-{now}.tachibk");
    let target = snapshots_dir.join(&fname);
    let tmp = snapshots_dir.join(format!(".{fname}.tmp"));
    std::fs::write(&tmp, &bytes)?;
    std::fs::rename(&tmp, &target)?;

    // 仅清理超出保留数量的同步前快照，不触碰 pre-clear-* 备份
    let updated: Vec<SafetySnapshotItem> = list_safety_snapshots_in_dir(snapshots_dir)?
        .into_iter()
        .filter(|it| it.filename.starts_with("pre-sync-"))
        .collect();
    for old in updated.into_iter().skip(SAFETY_SNAPSHOT_KEEP_COUNT) {
        let _ = std::fs::remove_file(snapshots_dir.join(&old.filename));
    }
    Ok(Some(target))
}

/// 高危清空操作（清空历史、批量重置多篇阅读进度）前自动写入一份独立轮转的 `.tachibk` 安全快照，保留最近 5 份，不挤占同步前快照。
pub fn create_pre_clear_snapshot(
    conn: &Connection,
    thumb_cache: &ThumbnailCache,
    snapshots_dir: &Path,
    reason: &str,
) -> CoreResult<PathBuf> {
    std::fs::create_dir_all(snapshots_dir)?;
    let now = now_unix_ms();
    let tag = sanitize_snapshot_reason(reason);
    let bytes = export_tachibk_bytes(conn, thumb_cache)?;
    let fname = format!("pre-clear-{tag}-{now}.tachibk");
    let target = snapshots_dir.join(&fname);
    let tmp = snapshots_dir.join(format!(".{fname}.tmp"));
    std::fs::write(&tmp, &bytes)?;
    std::fs::rename(&tmp, &target)?;

    let updated: Vec<SafetySnapshotItem> = list_safety_snapshots_in_dir(snapshots_dir)?
        .into_iter()
        .filter(|it| it.filename.starts_with("pre-clear-"))
        .collect();
    for old in updated.into_iter().skip(PRE_CLEAR_SNAPSHOT_KEEP_COUNT) {
        let _ = std::fs::remove_file(snapshots_dir.join(&old.filename));
    }
    Ok(target)
}

pub fn list_safety_snapshots_in_dir(snapshots_dir: &Path) -> CoreResult<Vec<SafetySnapshotItem>> {
    if !snapshots_dir.exists() {
        return Ok(Vec::new());
    }
    let mut items = Vec::new();
    for entry in std::fs::read_dir(snapshots_dir)?.flatten() {
        let path = entry.path();
        let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_valid_safety_snapshot_name(fname) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let created_at = parse_snapshot_timestamp(fname).unwrap_or_else(|| {
            meta.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)
        });
        items.push(SafetySnapshotItem {
            filename: fname.to_string(),
            size_bytes: meta.len(),
            created_at,
        });
    }
    items.sort_by_key(|a| std::cmp::Reverse(a.created_at));
    Ok(items)
}

pub fn restore_safety_snapshot_from_dir(
    conn: &mut Connection,
    thumb_cache: &ThumbnailCache,
    snapshots_dir: &Path,
    filename: &str,
) -> CoreResult<TachibkImportReport> {
    let trimmed = filename.trim();
    if !is_valid_safety_snapshot_name(trimmed) {
        return Err(CoreError::InvalidInput("无效的安全快照文件名".to_string()));
    }
    let path = snapshots_dir.join(trimmed);
    if !path.is_file() {
        return Err(CoreError::NotFound("安全快照文件不存在".to_string()));
    }
    let raw = std::fs::read(&path)?;
    import_tachibk_bytes(conn, thumb_cache, &raw)
}

fn load_consumed_peer_fingerprints(conn: &Connection) -> CoreResult<HashMap<String, String>> {
    let mut stmt = conn.prepare(
        "SELECT client_id, last_consumed_sha256 FROM sync_relay_peers WHERE last_consumed_sha256 != ''",
    )?;
    let mut map = HashMap::new();
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    for row in rows.flatten() {
        let (cid, fp) = row;
        let fname = format!("{}.json.gz", sanitize_filename(&cid));
        map.insert(fname, fp);
    }
    Ok(map)
}

pub fn classify_cloud_sync_error(raw: &str) -> (&'static str, String) {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("badsignature")
        || lower.contains("invalidcertificate")
        || lower.contains("certificate")
        || lower.contains("证书")
        || lower.contains("tls")
        || lower.contains("pin")
    {
        (
            "tls_pin_mismatch",
            "服务器证书指纹已变更，请重新扫码或更新云同步地址".to_string(),
        )
    } else if lower.contains("401") || lower.contains("口令") {
        (
            "auth_failed",
            "同步口令不一致，请确认两端填写了完全相同的口令".to_string(),
        )
    } else if lower.contains("507")
        || lower.contains("quota")
        || lower.contains("storage")
        || lower.contains("空间已满")
    {
        (
            "quota_exceeded",
            "云同步空间已满，可在高级里清理旧设备或调大服务器配额".to_string(),
        )
    } else if lower.contains("时钟") || lower.contains("系统时间") || lower.contains("clock") {
        ("clock_skew", raw.to_string())
    } else if lower.contains("连接")
        || lower.contains("timeout")
        || lower.contains("timed out")
        || lower.contains("dns")
        || lower.contains("connect")
        || lower.contains("refused")
        || lower.contains("reset")
        || lower.contains("unreachable")
        || lower.contains("handshake")
        || lower.contains("broken pipe")
        || lower.contains("eof")
        || lower.contains("network")
        || lower.contains("error sending request")
    {
        (
            "network_unreachable",
            "暂时无法连接云同步服务器，改动已安全保存在本机".to_string(),
        )
    } else {
        ("sync_failed", raw.to_string())
    }
}

fn format_reqwest_error_chain(err: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(src) = cur {
        parts.push(src.to_string());
        cur = src.source();
    }
    parts.join(" | ")
}

fn classify_cloud_sync_reqwest_error(err: &reqwest::Error) -> (&'static str, String) {
    let chain = format_reqwest_error_chain(err);
    let (code, msg) = classify_cloud_sync_error(&chain);
    let (final_code, final_msg) = if code == "sync_failed" && (err.is_timeout() || err.is_connect())
    {
        (
            "network_unreachable",
            "暂时无法连接云同步服务器，改动已安全保存在本机".to_string(),
        )
    } else {
        (code, msg)
    };
    tracing::warn!(code = final_code, error_chain = %chain, "云同步网络请求失败");
    (final_code, final_msg)
}

fn persist_relay_error(db: &crate::db::Database, code: &str, message: &str) {
    if let Ok(conn) = db.get_conn() {
        if let Ok(mut cfg) = load_relay_config(&conn) {
            cfg.last_error_code = Some(code.to_string());
            cfg.last_error_message = Some(message.to_string());
            cfg.last_error_at = Some(now_unix_ms());
            let _ = save_relay_config(&conn, &cfg);
        }
    }
}

/// 在本地共享同步目录（如 Syncthing / 坚果云目录）执行一次离线错峰同步。
pub fn run_folder_relay_sync(
    conn: &mut Connection,
    thumb_cache: &ThumbnailCache,
    cfg: &mut RelayConfig,
) -> CoreResult<RelaySyncReport> {
    let root = PathBuf::from(cfg.folder_path.trim());
    if cfg.folder_path.trim().is_empty() {
        return Err(CoreError::InvalidInput("请先设置共享同步目录路径".to_string()));
    }
    let devices_dir = root.join("devices");
    let covers_dir = root.join("covers");
    std::fs::create_dir_all(&devices_dir)?;
    std::fs::create_dir_all(&covers_dir)?;

    let mut report = RelaySyncReport::new(RelayMode::Folder, 0);

    let self_filename = format!("{}.json.gz", sanitize_filename(&cfg.client_id));

    // 1) 扫描并消费其他设备的增量包
    if let Ok(entries) = std::fs::read_dir(&devices_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if fname == self_filename || !fname.ends_with(".json.gz") {
                continue;
            }
            let raw = match std::fs::read(&path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            let env = match decode_envelope_gzip(&raw) {
                Ok(e) => e,
                Err(err) => {
                    tracing::warn!(file = %fname, error = %err, "解析共享目录对端同步包失败，已跳过");
                    continue;
                }
            };
            if env.client_id == cfg.client_id {
                continue;
            }

            // 按需拉取缺失自定义封面（按远端声明的 hash 落盘，防止转码后哈希不一致）
            for hash in collect_envelope_cover_hashes(&env) {
                if load_sync_cover(thumb_cache, &hash)?.is_none() {
                    let remote_cover = covers_dir.join(format!("{hash}.webp"));
                    if remote_cover.exists() {
                        if let Ok(bytes) = std::fs::read(&remote_cover) {
                            let _ = super::store_sync_cover_for_hash(thumb_cache, &hash, &bytes);
                            report.downloaded_covers += 1;
                        }
                    }
                }
            }

            apply_peer_envelope(conn, Some(thumb_cache), env, None, &mut report)?;
        }
    }

    // 补拉历史已入库但本地缺失文件的自定义封面
    for hash in collect_missing_local_cover_hashes(conn, thumb_cache)? {
        let remote_cover = covers_dir.join(format!("{hash}.webp"));
        if remote_cover.exists() {
            if let Ok(bytes) = std::fs::read(&remote_cover) {
                let _ = super::store_sync_cover_for_hash(thumb_cache, &hash, &bytes);
                report.downloaded_covers += 1;
            }
        }
    }

    // 2) 生成并原子写出本机最新状态包与新封面
    let (local_env, local_covers) = build_local_envelope(conn, &cfg.client_id, &cfg.device_name)?;
    for hash in local_covers {
        let remote_cover = covers_dir.join(format!("{hash}.webp"));
        if !remote_cover.exists() {
            if let Some(bytes) = load_sync_cover(thumb_cache, &hash)? {
                let tmp = covers_dir.join(format!("{hash}.webp.tmp"));
                std::fs::write(&tmp, &bytes)?;
                std::fs::rename(&tmp, &remote_cover)?;
                report.uploaded_covers += 1;
            }
        }
    }

    let payload = encode_envelope_gzip(&local_env)?;
    let target = devices_dir.join(&self_filename);
    let tmp = devices_dir.join(format!("{self_filename}.tmp"));
    std::fs::write(&tmp, &payload)?;
    std::fs::rename(&tmp, &target)?;

    cfg.last_sync_at = now_unix_ms();
    report.synced_at = cfg.last_sync_at;
    save_relay_config(conn, cfg)?;
    Ok(report)
}

/// 通过 WebDAV 执行一次离线错峰同步（不要求手机和电脑同时在线）。
pub fn classify_webdav_reqwest_error(action: &str, err: &reqwest::Error) -> CoreError {
    let msg = if err.is_timeout() {
        format!("{action}超时，请检查网络或 WebDAV 地址")
    } else if err.is_connect() {
        "无法连接 WebDAV 服务器，请检查地址与网络".to_string()
    } else {
        format!("{action}失败，请检查 WebDAV 地址、凭据与网络")
    };
    tracing::warn!(error = %err, "{action}网络异常");
    CoreError::InvalidInput(msg)
}

fn classify_webdav_http_status(action: &str, status: reqwest::StatusCode) -> CoreError {
    let msg = match status.as_u16() {
        401 | 403 => "WebDAV 账号或密码验证失败，请核对凭据".to_string(),
        404 => "WebDAV 目标目录不存在，请检查目录路径".to_string(),
        507 => "WebDAV 存储空间已满".to_string(),
        code => format!("{action}失败（HTTP {code}）"),
    };
    CoreError::InvalidInput(msg)
}

pub async fn run_webdav_relay_sync(
    db: crate::db::Database,
    thumb_cache: ThumbnailCache,
    mut cfg: RelayConfig,
) -> CoreResult<RelaySyncReport> {
    let base = cfg.webdav_url.trim().trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err(CoreError::InvalidInput("请先配置 WebDAV 地址".to_string()));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| CoreError::InvalidInput(format!("初始化 HTTP 客户端失败: {e}")))?;

    let mkcol = Method::from_bytes(b"MKCOL").unwrap();
    let propfind = Method::from_bytes(b"PROPFIND").unwrap();

    // 确保 devices/ 与 covers/ 目录存在（已存在返回 405/301 忽略即可）
    for sub in ["devices", "covers"] {
        let url = format!("{base}/{sub}/");
        let mut req = client.request(mkcol.clone(), &url);
        if !cfg.webdav_username.is_empty() {
            req = req.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
        }
        let _ = req.send().await;
    }

    // 1) PROPFIND 列举 devices/ 目录下的 .json.gz 文件
    let devices_url = format!("{base}/devices/");
    let mut pf_req = client
        .request(propfind, &devices_url)
        .header("Depth", "1");
    if !cfg.webdav_username.is_empty() {
        pf_req = pf_req.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
    }
    let pf_resp = pf_req
        .send()
        .await
        .map_err(|e| classify_webdav_reqwest_error("连接 WebDAV", &e))?;
    if !pf_resp.status().is_success() && pf_resp.status().as_u16() != 207 {
        return Err(classify_webdav_http_status("WebDAV 列举目录", pf_resp.status()));
    }
    let xml_body = pf_resp.text().await.unwrap_or_default();
    let peer_files = extract_webdav_json_gz_filenames(&xml_body);
    let self_filename = format!("{}.json.gz", sanitize_filename(&cfg.client_id));

    let mut peer_envelopes = Vec::new();
    let mut downloaded_covers = 0usize;

    for fname in peer_files {
        if fname == self_filename {
            continue;
        }
        let file_url = format!("{base}/devices/{fname}");
        let mut get_req = client.get(&file_url);
        if !cfg.webdav_username.is_empty() {
            get_req = get_req.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
        }
        let Ok(resp) = get_req.send().await else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(raw) = resp.bytes().await else {
            continue;
        };
        let env = match decode_envelope_gzip(&raw) {
            Ok(e) => e,
            Err(err) => {
                tracing::warn!(file = %fname, error = %err, "解析 WebDAV 对端同步包失败，已跳过");
                continue;
            }
        };
        if env.client_id == cfg.client_id {
            continue;
        }

        // 按需拉取缺失封面
        for hash in collect_envelope_cover_hashes(&env) {
            if load_sync_cover(&thumb_cache, &hash)?.is_none() {
                let cov_url = format!("{base}/covers/{hash}.webp");
                let mut creq = client.get(&cov_url);
                if !cfg.webdav_username.is_empty() {
                    creq = creq.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
                }
                if let Ok(cresp) = creq.send().await {
                    if cresp.status().is_success() {
                        if let Ok(bytes) = cresp.bytes().await {
                            let _ = super::store_sync_cover_for_hash(&thumb_cache, &hash, &bytes);
                            downloaded_covers += 1;
                        }
                    }
                }
            }
        }

        peer_envelopes.push(env);
    }

    // 2) 在阻塞线程池执行数据库合并并生成本机最新包
    let db_clone = db.clone();
    let thumb_clone = thumb_cache.clone();
    let cfg_clone = cfg.clone();
    let (mut report, local_payload, local_covers) = tokio::task::spawn_blocking(move || {
        let mut conn = db_clone.get_conn()?;
        let mut report = RelaySyncReport::new(RelayMode::Webdav, downloaded_covers);
        for env in peer_envelopes {
            apply_peer_envelope(&mut conn, Some(&thumb_clone), env, None, &mut report)?;
        }
        let (local_env, local_covers) =
            build_local_envelope(&conn, &cfg_clone.client_id, &cfg_clone.device_name)?;
        let payload = encode_envelope_gzip(&local_env)?;
        Ok::<_, CoreError>((report, payload, local_covers))
    })
    .await??;

    // 3) 上传缺失自定义封面与本机最新状态包
    for hash in local_covers {
        let cov_url = format!("{base}/covers/{hash}.webp");
        let mut head_req = client.head(&cov_url);
        if !cfg.webdav_username.is_empty() {
            head_req = head_req.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
        }
        let exists = head_req
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false);
        if !exists {
            if let Some(bytes) = load_sync_cover(&thumb_cache, &hash)? {
                let mut put_req = client
                    .put(&cov_url)
                    .header("Content-Type", "image/webp")
                    .body(bytes);
                if !cfg.webdav_username.is_empty() {
                    put_req = put_req.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
                }
                match put_req.send().await {
                    Ok(resp) if resp.status().is_success() => {
                        report.uploaded_covers += 1;
                    }
                    Ok(resp) => {
                        tracing::warn!(
                            "WebDAV 上传自定义封面 {} 失败: HTTP {}",
                            hash,
                            resp.status()
                        );
                    }
                    Err(err) => {
                        tracing::warn!("WebDAV 上传自定义封面 {} 网络失败: {}", hash, err);
                    }
                }
            }
        }
    }

    let put_url = format!("{base}/devices/{self_filename}");
    let mut put_req = client
        .put(&put_url)
        .header("Content-Type", "application/gzip")
        .body(local_payload);
    if !cfg.webdav_username.is_empty() {
        put_req = put_req.basic_auth(&cfg.webdav_username, Some(&cfg.webdav_password));
    }
    let put_resp = put_req
        .send()
        .await
        .map_err(|e| classify_webdav_reqwest_error("上传 WebDAV 同步包", &e))?;
    if !put_resp.status().is_success() {
        return Err(classify_webdav_http_status("上传 WebDAV 同步包", put_resp.status()));
    }

    cfg.last_sync_at = now_unix_ms();
    report.synced_at = cfg.last_sync_at;
    let cfg_save = cfg.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        save_relay_config(&conn, &cfg_save)
    })
    .await??;

    Ok(report)
}

fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// 从用户自定口令在本地派生免注册云中继房间号与认证令牌（与手机端算法完全一致）。
pub fn derive_cloud_room_and_token(passphrase: &str) -> (String, String) {
    let p = passphrase.trim();
    let room_full = sha256_hex(format!("mienna-relay:v1:room:{p}").as_bytes());
    let room_id = room_full[..24].to_string();
    let auth_token = sha256_hex(format!("mienna-relay:v1:auth:{p}").as_bytes());
    (room_id, auth_token)
}

#[derive(Debug, Deserialize)]
struct CloudDeviceItem {
    filename: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    updated_at: i64,
    #[serde(default)]
    sha256: String,
}

#[derive(Debug, Deserialize)]
struct CloudDeviceListResp {
    devices: Vec<CloudDeviceItem>,
    #[serde(default)]
    server_time: i64,
}

#[derive(Debug, Deserialize)]
struct CloudPutResp {
    #[serde(default)]
    sha256: String,
}

fn device_entry_fingerprint(dev: &CloudDeviceItem) -> String {
    let h = dev.sha256.trim().to_ascii_lowercase();
    if h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()) {
        h
    } else {
        format!("legacy:{}:{}", dev.size, dev.updated_at)
    }
}

#[derive(Debug)]
struct PinnedCertVerifier {
    expected_sha256: [u8; 32],
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for PinnedCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, RustlsError> {
        let digest = Sha256::digest(end_entity.as_ref());
        let matched: bool = digest.as_slice().ct_eq(&self.expected_sha256).into();
        if matched {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(RustlsError::InvalidCertificate(
                CertificateError::BadSignature,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, RustlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn decode_hex_32(raw: &str) -> Option<[u8; 32]> {
    let cleaned: String = raw
        .trim()
        .strip_prefix("sha256:")
        .unwrap_or(raw.trim())
        .chars()
        .filter(|c| *c != ':' && *c != '-' && !c.is_whitespace())
        .collect();
    if cleaned.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&cleaned[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

/// 解析云同步地址及可选 `#pin=<64位SHA-256十六进制>` 裸 IP 自签证书指纹。
pub fn parse_cloud_url_and_pin(raw: &str) -> CoreResult<(String, Option<[u8; 32]>)> {
    let trimmed = raw.trim();
    let (url_part, frag_part) = match trimmed.split_once('#') {
        Some((u, f)) => (u.trim(), Some(f.trim())),
        None => (trimmed, None),
    };
    let base = url_part.trim_end_matches('/').to_string();
    if base.is_empty() || (!base.starts_with("http://") && !base.starts_with("https://")) {
        return Err(CoreError::InvalidInput(
            "请填写有效的云同步服务器地址（以 https:// 或 http:// 开头）".to_string(),
        ));
    }

    let Some(frag) = frag_part.filter(|f| !f.is_empty()) else {
        return Ok((base, None));
    };

    let pin_str = frag
        .split('&')
        .find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            k.eq_ignore_ascii_case("pin").then_some(v)
        })
        .unwrap_or(frag);

    let pin = decode_hex_32(pin_str).ok_or_else(|| {
        CoreError::InvalidInput("证书指纹格式无效（应为 64 位 SHA-256 十六进制）".to_string())
    })?;

    if !base.starts_with("https://") {
        return Err(CoreError::InvalidInput(
            "使用 #pin 证书指纹固定时，服务器地址必须为 https://".to_string(),
        ));
    }

    Ok((base, Some(pin)))
}

fn build_cloud_http_client(pin: Option<[u8; 32]>) -> CoreResult<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30));
    if let Some(expected_sha256) = pin {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let verifier = Arc::new(PinnedCertVerifier {
            expected_sha256,
            provider: Arc::clone(&provider),
        });
        let tls_cfg = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| CoreError::InvalidInput(format!("初始化 TLS 配置失败: {e}")))?
            .dangerous()
            .with_custom_certificate_verifier(verifier)
            .with_no_client_auth();
        builder = builder.use_preconfigured_tls(tls_cfg);
    }
    builder
        .build()
        .map_err(|e| CoreError::InvalidInput(format!("初始化 HTTP 客户端失败: {e}")))
}

/// 列举云同步房间内全部设备槽位（供设置「高级 → 房间设备」查看与清理旧设备）。
pub async fn list_cloud_room_devices(
    db: crate::db::Database,
    cfg: &RelayConfig,
) -> CoreResult<Vec<CloudRoomDeviceInfo>> {
    let (base, cert_pin) = parse_cloud_url_and_pin(&cfg.cloud_url)?;
    if cfg.cloud_passphrase.trim().len() < 4 {
        return Err(CoreError::InvalidInput("同步口令至少需要 4 个字符".to_string()));
    }
    let (room_id, auth_token) = derive_cloud_room_and_token(&cfg.cloud_passphrase);
    let auth_header = format!("Bearer {auth_token}");
    let client = build_cloud_http_client(cert_pin)?;
    let list_url = format!("{base}/v1/rooms/{room_id}/devices");
    let resp = client
        .get(&list_url)
        .header("Authorization", &auth_header)
        .send()
        .await
        .map_err(|e| {
            let (_, msg) = classify_cloud_sync_reqwest_error(&e);
            CoreError::Sync(msg)
        })?;
    if resp.status().as_u16() == 401 {
        return Err(CoreError::Sync(
            "同步口令不一致，请确认两端填写了完全相同的口令".to_string(),
        ));
    }
    if !resp.status().is_success() {
        return Err(CoreError::Sync(format!(
            "云同步服务器返回异常: HTTP {}",
            resp.status()
        )));
    }
    let list_body: CloudDeviceListResp = resp
        .json()
        .await
        .map_err(|e| CoreError::Sync(format!("解析云同步设备列表失败: {e}")))?;

    let self_filename = format!("{}.json.gz", sanitize_filename(&cfg.client_id));
    let self_device_name = cfg.device_name.clone();
    let peer_meta = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        let mut stmt = conn.prepare(
            "SELECT client_id, device_name, last_consumed_at FROM sync_relay_peers",
        )?;
        let mut map: HashMap<String, (String, i64)> = HashMap::new();
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?;
        for row in rows.flatten() {
            let fname = format!("{}.json.gz", sanitize_filename(&row.0));
            map.insert(fname, (row.1, row.2));
        }
        Ok::<_, CoreError>(map)
    })
    .await??;

    let items = list_body
        .devices
        .into_iter()
        .map(|d| {
            let is_self = d.filename == self_filename;
            let (device_name, last_consumed_at) = if is_self {
                (Some(self_device_name.clone()), None)
            } else if let Some((name, consumed)) = peer_meta.get(&d.filename) {
                (Some(name.clone()), Some(*consumed))
            } else {
                (None, None)
            };
            CloudRoomDeviceInfo {
                filename: d.filename,
                size: d.size,
                updated_at: d.updated_at,
                sha256: d.sha256,
                is_self,
                device_name,
                last_consumed_at,
            }
        })
        .collect();
    Ok(items)
}

/// 删除云同步房间内的过期/旧设备槽位（不允许误删本机当前槽位）。
pub async fn delete_cloud_room_device(
    cfg: &RelayConfig,
    filename: &str,
) -> CoreResult<bool> {
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || !trimmed.ends_with(".json.gz")
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return Err(CoreError::InvalidInput("无效的设备文件名".to_string()));
    }
    let self_filename = format!("{}.json.gz", sanitize_filename(&cfg.client_id));
    if trimmed == self_filename {
        return Err(CoreError::InvalidInput("不能删除当前设备的同步槽位".to_string()));
    }

    let (base, cert_pin) = parse_cloud_url_and_pin(&cfg.cloud_url)?;
    if cfg.cloud_passphrase.trim().len() < 4 {
        return Err(CoreError::InvalidInput("同步口令至少需要 4 个字符".to_string()));
    }
    let (room_id, auth_token) = derive_cloud_room_and_token(&cfg.cloud_passphrase);
    let auth_header = format!("Bearer {auth_token}");
    let client = build_cloud_http_client(cert_pin)?;
    let del_url = format!("{base}/v1/rooms/{room_id}/devices/{trimmed}");
    let resp = client
        .delete(&del_url)
        .header("Authorization", &auth_header)
        .send()
        .await
        .map_err(|e| {
            let (_, msg) = classify_cloud_sync_reqwest_error(&e);
            CoreError::Sync(msg)
        })?;
    if resp.status().as_u16() == 405 {
        return Err(CoreError::Sync(
            "当前云同步服务端版本较旧，尚未支持删除旧设备槽位，请升级 mienna-relay".to_string(),
        ));
    }
    if !resp.status().is_success() {
        return Err(CoreError::Sync(format!(
            "删除设备槽位失败: HTTP {}",
            resp.status()
        )));
    }
    Ok(true)
}

/// 通过免注册轻量云中继（`mienna-relay`）执行跨公网/错峰对称同步（支持 SHA-256 零浪费短路、时钟偏移护栏与合并前安全快照）。
pub async fn run_cloud_relay_sync(
    db: crate::db::Database,
    thumb_cache: ThumbnailCache,
    mut cfg: RelayConfig,
) -> CoreResult<RelaySyncReport> {
    let (base, cert_pin) = parse_cloud_url_and_pin(&cfg.cloud_url)?;
    if cfg.cloud_passphrase.trim().len() < 4 {
        return Err(CoreError::InvalidInput(
            "同步口令至少需要 4 个字符".to_string(),
        ));
    }

    let (room_id, auth_token) = derive_cloud_room_and_token(&cfg.cloud_passphrase);
    let auth_header = format!("Bearer {auth_token}");

    let client = build_cloud_http_client(cert_pin)?;

    // 1) 列举同一口令房间下所有设备的状态摘要（轻量 < 500B）
    let list_url = format!("{base}/v1/rooms/{room_id}/devices");
    let list_resp = match client
        .get(&list_url)
        .header("Authorization", &auth_header)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let (code, msg) = classify_cloud_sync_reqwest_error(&e);
            persist_relay_error(&db, code, &msg);
            return Err(CoreError::Sync(msg));
        }
    };

    if list_resp.status().as_u16() == 401 {
        let msg = "同步口令不一致，请确认两端填写了完全相同的口令".to_string();
        persist_relay_error(&db, "auth_failed", &msg);
        return Err(CoreError::Sync(msg));
    }
    if !list_resp.status().is_success() {
        let raw = format!("云同步服务器返回异常: HTTP {}", list_resp.status());
        let (code, msg) = classify_cloud_sync_error(&raw);
        persist_relay_error(&db, code, &msg);
        return Err(CoreError::Sync(msg));
    }
    let list_body: CloudDeviceListResp = list_resp
        .json()
        .await
        .map_err(|e| CoreError::Sync(format!("解析云同步设备列表失败: {e}")))?;

    // 1.5) 时钟偏移护栏：若本机与服务端相差超过 5 分钟，拒绝盲目上传以防污染 LWW 时间线
    let clock_skew_ms = if list_body.server_time > 0 {
        let skew = now_unix_ms() - list_body.server_time;
        if skew.abs() > MAX_FUTURE_SKEW_MS {
            let mins = (skew.abs() + 30_000) / 60_000;
            let msg = format!(
                "本机系统时间与服务器相差约 {mins} 分钟，已暂停同步以保护数据，请先校准系统时间"
            );
            persist_relay_error(&db, "clock_skew", &msg);
            return Err(CoreError::Sync(msg));
        }
        Some(skew)
    } else {
        None
    };

    // 读取已消费对端指纹表，未变化对端直接短路跳过下载与合并
    let db_fp = db.clone();
    let consumed_map = tokio::task::spawn_blocking(move || {
        let conn = db_fp.get_conn()?;
        load_consumed_peer_fingerprints(&conn)
    })
    .await??;

    let self_filename = format!("{}.json.gz", sanitize_filename(&cfg.client_id));
    let mut remote_self_fp: Option<String> = None;
    let mut peer_envelopes: Vec<(SyncRelayEnvelope, String)> = Vec::new();
    let mut skipped_unchanged_peers = 0usize;
    let mut skipped_peers: Vec<SkippedPeerError> = Vec::new();
    let mut attempted_peers = 0usize;
    let mut downloaded_covers = 0usize;

    for dev in list_body.devices {
        if !dev.filename.ends_with(".json.gz") {
            continue;
        }
        let fp = device_entry_fingerprint(&dev);
        if dev.filename == self_filename {
            remote_self_fp = Some(fp);
            continue;
        }

        // 指纹完全一致 -> 零流量跳过！
        if let Some(prev_fp) = consumed_map.get(&dev.filename) {
            if prev_fp == &fp {
                skipped_unchanged_peers += 1;
                continue;
            }
        }

        attempted_peers += 1;
        let get_url = format!("{base}/v1/rooms/{room_id}/devices/{}", dev.filename);
        let resp = match client
            .get(&get_url)
            .header("Authorization", &auth_header)
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                tracing::warn!(file = %dev.filename, error = %err, "下载云同步对端包失败");
                skipped_peers.push(SkippedPeerError {
                    filename: dev.filename,
                    reason: format!("下载失败: {err}"),
                });
                continue;
            }
        };
        if !resp.status().is_success() {
            skipped_peers.push(SkippedPeerError {
                filename: dev.filename,
                reason: format!("HTTP {}", resp.status().as_u16()),
            });
            continue;
        }
        let raw = match resp.bytes().await {
            Ok(b) => b,
            Err(err) => {
                skipped_peers.push(SkippedPeerError {
                    filename: dev.filename,
                    reason: format!("读取数据失败: {err}"),
                });
                continue;
            }
        };
        let env = match decode_envelope_gzip(&raw) {
            Ok(e) => e,
            Err(err) => {
                tracing::warn!(file = %dev.filename, error = %err, "解析云同步对端包失败");
                skipped_peers.push(SkippedPeerError {
                    filename: dev.filename,
                    reason: format!("解析失败: {err}"),
                });
                continue;
            }
        };
        if env.client_id == cfg.client_id {
            continue;
        }

        for hash in collect_envelope_cover_hashes(&env) {
            if load_sync_cover(&thumb_cache, &hash)?.is_none() {
                let cov_url = format!("{base}/v1/rooms/{room_id}/covers/{hash}.webp");
                if let Ok(cresp) = client
                    .get(&cov_url)
                    .header("Authorization", &auth_header)
                    .send()
                    .await
                {
                    if cresp.status().is_success() {
                        if let Ok(bytes) = cresp.bytes().await {
                            let _ = super::store_sync_cover_for_hash(&thumb_cache, &hash, &bytes);
                            downloaded_covers += 1;
                        }
                    }
                }
            }
        }

        peer_envelopes.push((env, fp));
    }

    // 若所有有变化的对端包全部拉取/解析失败，绝不假装成功
    if attempted_peers > 0 && peer_envelopes.is_empty() && !skipped_peers.is_empty() {
        let first = &skipped_peers[0];
        let msg = format!("拉取对端同步包失败（{}：{}）", first.filename, first.reason);
        persist_relay_error(&db, "peer_fetch_failed", &msg);
        return Err(CoreError::Sync(msg));
    }

    // 2) 在合并前按需自动落盘本地安全快照，再执行单事务合并；并根据脏标与远端槽位决定是否需要重新打包上传
    let db_clone = db.clone();
    let thumb_clone = thumb_cache.clone();
    let cfg_clone = cfg.clone();
    let remote_self_fp_clone = remote_self_fp.clone();
    let snapshots_dir = safety_snapshots_dir_for_db(db.path());
    let has_incoming_peers = !peer_envelopes.is_empty();

    let (mut report, upload_bundle) = tokio::task::spawn_blocking(move || {
        let mut conn = db_clone.get_conn()?;
        let mut report = RelaySyncReport::new(RelayMode::Cloud, downloaded_covers);
        report.skipped_unchanged_peers = skipped_unchanged_peers;
        report.partial_failure = !skipped_peers.is_empty();
        report.skipped_peers = skipped_peers;
        report.clock_skew_ms = clock_skew_ms;

        // 有远端待合并变更时，按 12 小时节流自动存一份本地轻量 .tachibk 安全回滚点
        if has_incoming_peers {
            match maybe_create_safety_snapshot(&conn, &thumb_clone, &snapshots_dir, false) {
                Ok(Some(path)) => {
                    report.safety_snapshot_path = Some(path.display().to_string());
                }
                Ok(None) => {}
                Err(err) => {
                    tracing::warn!(error = %err, "生成同步前自动安全快照失败（不影响继续同步）");
                }
            }
        }

        for (env, fp) in peer_envelopes {
            apply_peer_envelope(&mut conn, Some(&thumb_clone), env, Some(&fp), &mut report)?;
        }

        // 上传短路判断：本机无待推改动、本次未合并入新变更、且服务器上自己的槽位存在且指纹匹配上次上传
        let self_slot_matches = remote_self_fp_clone
            .as_deref()
            .is_some_and(|rfp| !cfg_clone.last_uploaded_sha256.is_empty() && rfp == cfg_clone.last_uploaded_sha256);
        let need_upload =
            cfg_clone.local_dirty || report.total_applied() > 0 || !self_slot_matches;

        if !need_upload {
            report.skipped_upload = true;
            return Ok::<_, CoreError>((report, None));
        }

        let (local_env, local_covers) =
            build_local_envelope(&conn, &cfg_clone.client_id, &cfg_clone.device_name)?;
        let payload = encode_envelope_gzip(&local_env)?;
        Ok::<_, CoreError>((report, Some((payload, local_covers))))
    })
    .await??;

    // 若本地 DB 中已有自定义封面哈希但本地 sync_covers 缺失对应文件（例如早先版本遗漏），自动按需补拉
    let db_missing = db.clone();
    let thumb_missing = thumb_cache.clone();
    let missing_local_covers = tokio::task::spawn_blocking(move || {
        let conn = db_missing.get_conn()?;
        collect_missing_local_cover_hashes(&conn, &thumb_missing)
    })
    .await??;
    for hash in missing_local_covers {
        let cov_url = format!("{base}/v1/rooms/{room_id}/covers/{hash}.webp");
        if let Ok(cresp) = client
            .get(&cov_url)
            .header("Authorization", &auth_header)
            .send()
            .await
        {
            if cresp.status().is_success() {
                if let Ok(bytes) = cresp.bytes().await {
                    let _ = super::store_sync_cover_for_hash(&thumb_cache, &hash, &bytes);
                    report.downloaded_covers += 1;
                }
            }
        }
    }

    // 3) 仅在需要上传时，上传缺失封面与本机状态包
    let mut cover_upload_failed = false;
    if let Some((local_payload, local_covers)) = upload_bundle {
        for hash in local_covers {
            let cov_url = format!("{base}/v1/rooms/{room_id}/covers/{hash}.webp");
            let exists = client
                .head(&cov_url)
                .header("Authorization", &auth_header)
                .send()
                .await
                .map(|r| r.status().is_success())
                .unwrap_or(false);
            if !exists {
                if let Some(bytes) = load_sync_cover(&thumb_cache, &hash)? {
                    match client
                        .put(&cov_url)
                        .header("Authorization", &auth_header)
                        .header("Content-Type", "image/webp")
                        .body(bytes)
                        .send()
                        .await
                    {
                        Ok(r) if r.status().is_success() => {
                            report.uploaded_covers += 1;
                        }
                        Ok(r) => {
                            let status = r.status().as_u16();
                            tracing::warn!(hash = %hash, status, "上传自定义封面至云中继失败");
                            cover_upload_failed = true;
                            report.partial_failure = true;
                            report.skipped_peers.push(SkippedPeerError {
                                filename: format!("covers/{hash}.webp"),
                                reason: format!("封面上传失败 (HTTP {status})"),
                            });
                        }
                        Err(err) => {
                            tracing::warn!(hash = %hash, error = %err, "上传自定义封面至云中继网络异常");
                            cover_upload_failed = true;
                            report.partial_failure = true;
                            report.skipped_peers.push(SkippedPeerError {
                                filename: format!("covers/{hash}.webp"),
                                reason: format!("封面上传失败: {err}"),
                            });
                        }
                    }
                } else {
                    tracing::warn!(hash = %hash, "本地缓存缺少待上传自定义封面文件，跳过本次封面上传");
                }
            }
        }

        let payload_sha = sha256_hex(&local_payload);
        let put_url = format!("{base}/v1/rooms/{room_id}/devices/{self_filename}");
        let put_resp = match client
            .put(&put_url)
            .header("Authorization", &auth_header)
            .header("Content-Type", "application/gzip")
            .body(local_payload)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let (code, msg) = classify_cloud_sync_reqwest_error(&e);
                persist_relay_error(&db, code, &msg);
                return Err(CoreError::Sync(msg));
            }
        };

        if !put_resp.status().is_success() {
            let raw = format!("上传云同步状态失败: HTTP {}", put_resp.status());
            let (code, msg) = classify_cloud_sync_error(&raw);
            persist_relay_error(&db, code, &msg);
            return Err(CoreError::Sync(msg));
        }
        let put_body = put_resp.json::<CloudPutResp>().await.ok();
        let confirmed_sha = put_body
            .map(|b| b.sha256)
            .filter(|s| s.len() == 64)
            .unwrap_or(payload_sha);
        cfg.last_uploaded_sha256 = confirmed_sha;
    }

    // 若本次有封面上传失败，保留 local_dirty=true 让下轮同步自动补传缺失封面
    cfg.local_dirty = cover_upload_failed;
    if !report.partial_failure {
        cfg.last_sync_at = now_unix_ms();
        cfg.last_error_code = None;
        cfg.last_error_message = None;
        cfg.last_error_at = None;
    } else if let Some(first) = report.skipped_peers.first() {
        cfg.last_error_code = Some("partial_peer_failure".to_string());
        cfg.last_error_message = Some(format!(
            "部分设备包拉取失败（{}：{}），下次将自动重试",
            first.filename, first.reason
        ));
        cfg.last_error_at = Some(now_unix_ms());
    }
    report.synced_at = now_unix_ms();
    let cfg_save = cfg.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        save_relay_config(&conn, &cfg_save)
    })
    .await??;

    Ok(report)
}

fn sanitize_filename(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// 从 WebDAV PROPFIND XML 响应中提取 `.json.gz` 文件名。
fn extract_webdav_json_gz_filenames(xml: &str) -> Vec<String> {
    let mut out = HashSet::new();
    let lower = xml.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(rel_start) = lower[cursor..].find("href>") {
        let content_start = cursor + rel_start + 5;
        let Some(rel_end) = lower[content_start..].find("</") else {
            break;
        };
        let href = xml[content_start..content_start + rel_end].trim();
        let trimmed = href.trim_end_matches('/');
        if let Some(fname) = trimmed.rsplit('/').next() {
            if fname.ends_with(".json.gz") && !fname.contains("..") {
                out.insert(fname.to_string());
            }
        }
        cursor = content_start + rel_end;
    }
    out.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use tempfile::tempdir;

    #[test]
    fn offline_folder_relay_syncs_two_disconnected_peers_symmetrically() {
        let relay_dir = tempdir().unwrap();
        let tmp_a = tempdir().unwrap();
        let tmp_b = tempdir().unwrap();

        let db_a = Database::open(tmp_a.path().join("a.db")).unwrap();
        let db_b = Database::open(tmp_b.path().join("b.db")).unwrap();
        let cache_a = ThumbnailCache::new(tmp_a.path().join("cache")).unwrap();
        let cache_b = ThumbnailCache::new(tmp_b.path().join("cache")).unwrap();

        let t0 = 1_700_000_000_000i64;
        for db in [&db_a, &db_b] {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/M', 'M', 1, ?1, ?1)",
                [t0],
            )
            .unwrap();
            let rid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, favorite, created_at, updated_at)
                 VALUES (?1, ?2, 'Author/Book.cbz', 1, 'Book', 0, ?3, ?3)",
                params![new_sync_uid(), rid, t0],
            )
            .unwrap();
            let wid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
                 VALUES (?1, ?2, 'Author/Book.cbz', 'zip', 'Book', 20, 0, 0, ?3, ?3)",
                params![new_sync_uid(), wid, t0],
            )
            .unwrap();
        }

        // 仅设备 A 在线时修改译名并标好本子，推送到共享中转目录
        {
            let mut conn_a = db_a.get_conn().unwrap();
            conn_a
                .execute(
                    "UPDATE chapters SET translated_title = '离线译名', read_page = 12, last_read_at = ?1, updated_at = ?1",
                    [t0 + 5000],
                )
                .unwrap();
            conn_a
                .execute(
                    "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at) VALUES (1, 1, ?1, ?1)",
                    [t0 + 5000],
                )
                .unwrap();
            let mut cfg_a = RelayConfig {
                mode: RelayMode::Folder,
                folder_path: relay_dir.path().display().to_string(),
                client_id: "peer-pc-a".to_string(),
                device_name: "PC-A".to_string(),
                ..Default::default()
            };
            run_folder_relay_sync(&mut conn_a, &cache_a, &mut cfg_a).unwrap();
        }

        // 设备 A 下线后，设备 B 上线从中转目录同步
        {
            let mut conn_b = db_b.get_conn().unwrap();
            let mut cfg_b = RelayConfig {
                mode: RelayMode::Folder,
                folder_path: relay_dir.path().display().to_string(),
                client_id: "peer-phone-b".to_string(),
                device_name: "Phone-B".to_string(),
                ..Default::default()
            };
            let report_b = run_folder_relay_sync(&mut conn_b, &cache_b, &mut cfg_b).unwrap();
            assert_eq!(report_b.peers_merged, 1);
            assert_eq!(report_b.applied_chapters, 1);
            assert_eq!(report_b.applied_marks, 1);

            let (trans, rp): (Option<String>, i64) = conn_b
                .query_row(
                    "SELECT translated_title, read_page FROM chapters WHERE id = 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(trans.as_deref(), Some("离线译名"));
            assert_eq!(rp, 12);
        }
    }

    #[test]
    fn cloud_passphrase_derivation_is_deterministic_and_well_formed() {
        let (room1, tok1) = derive_cloud_room_and_token("  my-secret-pass  ");
        let (room2, tok2) = derive_cloud_room_and_token("my-secret-pass");
        let (room3, tok3) = derive_cloud_room_and_token("other-pass");
        assert_eq!(room1, room2);
        assert_eq!(tok1, tok2);
        assert_ne!(room1, room3);
        assert_ne!(tok1, tok3);
        assert_eq!(room1.len(), 24);
        assert_eq!(tok1.len(), 64);
        assert!(room1.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert!(tok1.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));

        let hex64 = "a1b2c3d4".repeat(8);
        let (u1, p1) = parse_cloud_url_and_pin(&format!("https://69.12.91.97:5015/#pin={hex64}")).unwrap();
        assert_eq!(u1, "https://69.12.91.97:5015");
        assert!(p1.is_some());
        let (u2, p2) = parse_cloud_url_and_pin("https://relay.example.com/").unwrap();
        assert_eq!(u2, "https://relay.example.com");
        assert!(p2.is_none());
        assert!(parse_cloud_url_and_pin(&format!("http://69.12.91.97:5015#pin={hex64}")).is_err());
        assert!(parse_cloud_url_and_pin("https://69.12.91.97:5015#pin=short").is_err());
    }

    #[test]
    fn decodes_kotlin_omitted_defaults_and_merges_personal_lists_cleanly() {
        // 模拟 Kotlin Json(encodeDefaults = false) 省略 schema_version / has_read_activity / note 等默认值时的同步包
        let raw_json = r#"{
            "client_id": "mihon-vienna-test",
            "device_name": "Xiaomi Test",
            "generated_at": 1797786980650,
            "personal_lists": [
                {"sync_uid":"preset:default_marks","slug":"default_marks","name":"标记清单","created_at":1797783529312,"updated_at":1797783529312},
                {"sync_uid":"preset:preset_dropped","slug":"preset_dropped","name":"已放弃","color_key":"coral","icon_key":"block","sort_order":1,"created_at":1797783529312,"updated_at":1797783529312},
                {"sync_uid":"preset:preset_authors","slug":"preset_authors","name":"关注作者","color_key":"teal","icon_key":"person","sort_order":2,"created_at":1797783529312,"updated_at":1797783529312}
            ],
            "personal_list_items": [
                {"list_sync_uid":"preset:preset_dropped","list_slug":"preset_dropped","list_name":"已放弃","work_rel_path":"Author","chapter_rel_path":"Author/Book.cbz","added_at":1797738754262,"updated_at":1797738754262},
                {"list_sync_uid":"preset:preset_authors","list_slug":"preset_authors","list_name":"关注作者","work_rel_path":"Author","added_at":1797786662195,"updated_at":1797786662195}
            ],
            "ledger_records": [
                {"record_key":"record:abc","work_key":"work:0:1:Author","manga_url":"Author","manga_title":"Author","chapter_url":"Author/Book.cbz","chapter_name":"Book","read_at":1797685407000}
            ]
        }"#;

        let env = decode_envelope_gzip(raw_json.as_bytes()).expect("must decode omitted defaults");
        assert_eq!(env.schema_version, 2);
        assert_eq!(env.personal_lists.len(), 3);
        assert_eq!(env.personal_list_items.len(), 2);
        assert_eq!(env.ledger_records.len(), 1);
        assert!(env.ledger_records[0].has_read_activity);

        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("m.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let t0 = 1_700_000_000_000i64;
        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at) VALUES ('D:/M', 'M', 1, ?1, ?1)",
            [t0],
        )
        .unwrap();
        let rid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, favorite, created_at, updated_at)
             VALUES (?1, ?2, 'Author', 0, 'Author', 0, ?3, ?3)",
            params![new_sync_uid(), rid, t0],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO chapters (sync_uid, work_id, rel_path, source_type, original_title, page_count, read_page, is_read, created_at, updated_at)
             VALUES (?1, ?2, 'Author/Book.cbz', 'zip', 'Book', 20, 0, 0, ?3, ?3)",
            params![new_sync_uid(), wid, t0],
        )
        .unwrap();

        let mut report = RelaySyncReport::new(RelayMode::Cloud, 0);
        apply_peer_envelope(&mut conn, None, env, Some("test-sha"), &mut report).unwrap();
        assert_eq!(report.peers_merged, 1);

        let dropped_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM personal_list_items pli
                 JOIN personal_lists pl ON pl.id = pli.list_id
                 WHERE pl.slug = 'preset_dropped' AND pli.deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let authors_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM personal_list_items pli
                 JOIN personal_lists pl ON pl.id = pli.list_id
                 WHERE pl.slug = 'preset_authors' AND pli.deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(dropped_cnt, 1);
        assert_eq!(authors_cnt, 1);
    }

    #[test]
    fn safety_snapshot_keeps_latest_three_and_restores_cleanly() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("snap.db")).unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();
        let snap_dir = safety_snapshots_dir_for_db(db.path());
        let mut conn = db.get_conn().unwrap();

        // 连续强制生成 5 份安全快照，应自动滚动仅保留最新 3 份
        for i in 0..5u64 {
            std::thread::sleep(std::time::Duration::from_millis(5 + i));
            let created = maybe_create_safety_snapshot(&conn, &cache, &snap_dir, true).unwrap();
            assert!(created.is_some());
        }
        let items = list_safety_snapshots_in_dir(&snap_dir).unwrap();
        assert_eq!(items.len(), SAFETY_SNAPSHOT_KEEP_COUNT);

        // 非强制模式在 12 小时内应直接跳过
        let skipped = maybe_create_safety_snapshot(&conn, &cache, &snap_dir, false).unwrap();
        assert!(skipped.is_none());

        // 验证最新快照可无报错还原
        let report = restore_safety_snapshot_from_dir(
            &mut conn,
            &cache,
            &snap_dir,
            &items[0].filename,
        )
        .unwrap();
        assert_eq!(report.matched_works, 0);
    }

    #[test]
    fn pre_clear_snapshot_rotates_independently_from_sync_snapshots() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("pre_clear.db")).unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();
        let snap_dir = safety_snapshots_dir_for_db(db.path());
        let mut conn = db.get_conn().unwrap();

        // 先写入 2 份同步前快照
        for i in 0..2u64 {
            std::thread::sleep(std::time::Duration::from_millis(5 + i));
            maybe_create_safety_snapshot(&conn, &cache, &snap_dir, true).unwrap();
        }
        // 再连续写入 7 份清空前快照，应独立保留 5 份且绝不挤占 2 份同步前快照
        for i in 0..7u64 {
            std::thread::sleep(std::time::Duration::from_millis(5 + i));
            let path = create_pre_clear_snapshot(&conn, &cache, &snap_dir, "history").unwrap();
            assert!(path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("pre-clear-history-"));
        }

        let items = list_safety_snapshots_in_dir(&snap_dir).unwrap();
        let sync_count = items
            .iter()
            .filter(|i| i.filename.starts_with("pre-sync-"))
            .count();
        let clear_count = items
            .iter()
            .filter(|i| i.filename.starts_with("pre-clear-"))
            .count();
        assert_eq!(sync_count, 2);
        assert_eq!(clear_count, PRE_CLEAR_SNAPSHOT_KEEP_COUNT);

        // pre-clear 快照应可直接通过同一安全快照接口还原
        let clear_item = items
            .iter()
            .find(|i| i.filename.starts_with("pre-clear-"))
            .unwrap();
        let report = restore_safety_snapshot_from_dir(
            &mut conn,
            &cache,
            &snap_dir,
            &clear_item.filename,
        )
        .unwrap();
        assert_eq!(report.matched_works, 0);
    }

    #[test]
    fn error_classifier_maps_pin_auth_quota_and_network_clearly() {
        let (pin_code, pin_msg) = classify_cloud_sync_error("InvalidCertificate(BadSignature)");
        assert_eq!(pin_code, "tls_pin_mismatch");
        // 二次分类（scheduler 侧对已格式化中文文案再分类）也必须保持原分类不漂移
        assert_eq!(classify_cloud_sync_error(&pin_msg).0, "tls_pin_mismatch");

        let (auth_code, auth_msg) = classify_cloud_sync_error("HTTP 401 Unauthorized");
        assert_eq!(auth_code, "auth_failed");
        assert_eq!(classify_cloud_sync_error(&auth_msg).0, "auth_failed");

        let (quota_code, quota_msg) =
            classify_cloud_sync_error("HTTP 507 room storage quota exceeded");
        assert_eq!(quota_code, "quota_exceeded");
        assert_eq!(classify_cloud_sync_error(&quota_msg).0, "quota_exceeded");

        assert_eq!(
            classify_cloud_sync_error("tcp connect timeout").0,
            "network_unreachable"
        );
        // reqwest 顶层错误文本也要兜底归类为网络不可达，绝不把网络中断误报成配置无效
        let (req_code, req_msg) = classify_cloud_sync_error(
            "error sending request for url (https://69.12.91.97:5015/v1/rooms/abc/devices)",
        );
        assert_eq!(req_code, "network_unreachable");
        assert_eq!(req_msg, "暂时无法连接云同步服务器，改动已安全保存在本机");
    }

    #[tokio::test]
    async fn cloud_sync_unreachable_error_has_no_invalid_config_prefix() {
        // 绑定后立即释放一个本机空闲端口，确保连接被快速拒绝
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = listener.local_addr().unwrap();
        drop(listener);

        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("unreachable_test.db")).unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();
        let cfg = RelayConfig {
            mode: RelayMode::Cloud,
            cloud_url: format!("http://{closed_addr}"),
            cloud_passphrase: "test-passphrase-123".to_string(),
            client_id: "pc-self-1".to_string(),
            device_name: "Mienna PC".to_string(),
            ..Default::default()
        };
        {
            let conn = db.get_conn().unwrap();
            save_relay_config(&conn, &cfg).unwrap();
        }

        let err = run_cloud_relay_sync(db.clone(), cache, cfg)
            .await
            .unwrap_err();
        let rendered = err.to_string();
        assert!(
            !rendered.contains("配置或参数无效"),
            "网络失败不应带配置错误前缀，实际: {rendered}"
        );
        assert_eq!(rendered, "暂时无法连接云同步服务器，改动已安全保存在本机");

        let saved = load_relay_config(&db.get_conn().unwrap()).unwrap();
        assert_eq!(
            saved.last_error_code.as_deref(),
            Some("network_unreachable")
        );
    }

    #[tokio::test]
    async fn cloud_sync_short_circuits_unchanged_and_recovers_after_server_wipe() {
        use axum::{
            body::Bytes,
            extract::Path as AxumPath,
            http::StatusCode,
            routing::get,
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Mutex,
        };

        #[derive(Default)]
        struct MockRelay {
            files: Mutex<HashMap<String, Vec<u8>>>,
            get_device_hits: AtomicUsize,
            put_device_hits: AtomicUsize,
            force_clock_offset_ms: Mutex<i64>,
        }

        let mock = Arc::new(MockRelay::default());
        let app = Router::new()
            .route(
                "/v1/rooms/{room}/devices",
                get({
                    let mock = Arc::clone(&mock);
                    move || {
                        let mock = Arc::clone(&mock);
                        async move {
                            let files = mock.files.lock().unwrap();
                            let devices: Vec<serde_json::Value> = files
                                .iter()
                                .map(|(fname, bytes)| {
                                    serde_json::json!({
                                        "filename": fname,
                                        "size": bytes.len(),
                                        "updated_at": now_unix_ms(),
                                        "sha256": sha256_hex(bytes),
                                    })
                                })
                                .collect();
                            let offset = *mock.force_clock_offset_ms.lock().unwrap();
                            Json(serde_json::json!({
                                "devices": devices,
                                "server_time": now_unix_ms() + offset,
                            }))
                        }
                    }
                }),
            )
            .route(
                "/v1/rooms/{room}/devices/{fname}",
                get({
                    let mock = Arc::clone(&mock);
                    move |AxumPath((_room, fname)): AxumPath<(String, String)>| {
                        let mock = Arc::clone(&mock);
                        async move {
                            mock.get_device_hits.fetch_add(1, Ordering::SeqCst);
                            let files = mock.files.lock().unwrap();
                            match files.get(&fname) {
                                Some(b) => (StatusCode::OK, b.clone()),
                                None => (StatusCode::NOT_FOUND, Vec::new()),
                            }
                        }
                    }
                })
                .put({
                    let mock = Arc::clone(&mock);
                    move |AxumPath((_room, fname)): AxumPath<(String, String)>, body: Bytes| {
                        let mock = Arc::clone(&mock);
                        async move {
                            mock.put_device_hits.fetch_add(1, Ordering::SeqCst);
                            let digest = sha256_hex(&body);
                            mock.files.lock().unwrap().insert(fname, body.to_vec());
                            Json(serde_json::json!({
                                "ok": true,
                                "size": body.len(),
                                "sha256": digest,
                                "server_time": now_unix_ms(),
                            }))
                        }
                    }
                }),
            )
            .with_state(());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // 预先在模拟服务器上放入一个手机对端包
        let peer_env = SyncRelayEnvelope {
            schema_version: 2,
            client_id: "phone-peer-1".to_string(),
            device_name: "Xiaomi Phone".to_string(),
            generated_at: now_unix_ms(),
            works: vec![],
            folders: vec![],
            chapters: vec![],
            marks: vec![],
            collections: vec![],
            collection_items: vec![],
            durations: vec![],
            personal_lists: vec![],
            personal_list_items: vec![],
            ledger_records: vec![],
            random_cooldowns: vec![],
        };
        let peer_gz = encode_envelope_gzip(&peer_env).unwrap();
        mock.files
            .lock()
            .unwrap()
            .insert("phone-peer-1.json.gz".to_string(), peer_gz);

        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("cloud_test.db")).unwrap();
        let cache = ThumbnailCache::new(tmp.path().join("cache")).unwrap();
        let cfg = RelayConfig {
            mode: RelayMode::Cloud,
            cloud_url: format!("http://{addr}"),
            cloud_passphrase: "test-passphrase-123".to_string(),
            client_id: "pc-self-1".to_string(),
            device_name: "Mienna PC".to_string(),
            ..Default::default()
        };
        {
            let conn = db.get_conn().unwrap();
            save_relay_config(&conn, &cfg).unwrap();
        }

        // 第 1 次同步：下载对端包 + 上传本机包
        let r1 = run_cloud_relay_sync(db.clone(), cache.clone(), cfg.clone())
            .await
            .unwrap();
        assert_eq!(r1.peers_merged, 1);
        assert!(!r1.skipped_upload);
        assert_eq!(mock.get_device_hits.load(Ordering::SeqCst), 1);
        assert_eq!(mock.put_device_hits.load(Ordering::SeqCst), 1);

        // 第 2 次同步：对端和本机均无变化 -> 零下载、零上传短路！
        let cfg2 = load_relay_config(&db.get_conn().unwrap()).unwrap();
        let r2 = run_cloud_relay_sync(db.clone(), cache.clone(), cfg2)
            .await
            .unwrap();
        assert_eq!(r2.peers_merged, 0);
        assert_eq!(r2.skipped_unchanged_peers, 1);
        assert!(r2.skipped_upload);
        assert_eq!(mock.get_device_hits.load(Ordering::SeqCst), 1);
        assert_eq!(mock.put_device_hits.load(Ordering::SeqCst), 1);

        // 第 3 次同步：模拟 VPS 丢盘清零 -> 自动检测到本机槽位缺失并立刻补传！
        mock.files.lock().unwrap().clear();
        let cfg3 = load_relay_config(&db.get_conn().unwrap()).unwrap();
        let r3 = run_cloud_relay_sync(db.clone(), cache.clone(), cfg3)
            .await
            .unwrap();
        assert!(!r3.skipped_upload);
        assert_eq!(mock.put_device_hits.load(Ordering::SeqCst), 2);
        assert!(mock
            .files
            .lock()
            .unwrap()
            .contains_key("pc-self-1.json.gz"));

        // 第 4 次同步：模拟本机与服务器时钟相差 20 分钟 -> 被时钟护栏拦截
        *mock.force_clock_offset_ms.lock().unwrap() = 20 * 60 * 1000;
        let cfg4 = load_relay_config(&db.get_conn().unwrap()).unwrap();
        let err = run_cloud_relay_sync(db.clone(), cache.clone(), cfg4)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("系统时间"));

        server_task.abort();
    }

    #[tokio::test]
    #[ignore]
    async fn live_pinned_tls_relay_probe() {
        let raw_url = std::env::var("MIENNA_TEST_RELAY_URL")
            .expect("set MIENNA_TEST_RELAY_URL=https://IP:PORT#pin=...");
        let (base, pin) = parse_cloud_url_and_pin(&raw_url).unwrap();
        let pin = pin.expect("expected #pin= fragment");

        // 1. 正确指纹必须通过（并自动走 Windows 系统代理）
        let ok_client = build_cloud_http_client(Some(pin)).unwrap();
        let resp = ok_client
            .get(format!("{base}/health"))
            .send()
            .await
            .expect("pinned HTTPS request should succeed");
        assert!(resp.status().is_success());
        let body = resp.text().await.unwrap();
        assert!(body.contains("\"mienna-relay\""));

        // 2. 篡改 1 bit 的错误指纹必须被 TLS 握手直接拦截
        let mut wrong_pin = pin;
        wrong_pin[0] ^= 0xFF;
        let bad_client = build_cloud_http_client(Some(wrong_pin)).unwrap();
        let bad_res = bad_client.get(format!("{base}/health")).send().await;
        assert!(bad_res.is_err(), "wrong TLS pin must be rejected");
    }
}
