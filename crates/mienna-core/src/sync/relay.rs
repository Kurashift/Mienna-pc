use std::{
    collections::HashSet,
    io::{Read, Write},
    path::PathBuf,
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
    error::{CoreError, CoreResult},
    new_sync_uid, now_unix_ms,
    sync::{
        get_sync_changes, load_sync_cover, merge_sync_changes, store_sync_cover,
        CollectionItemSyncRecord, CollectionSyncRecord, DurationBucketSyncRecord,
        IncomingChapterSync, IncomingWorkSync, MarkSyncRecord, PersonalListItemSyncRecord,
        PersonalListSyncRecord, RandomCooldownSyncRecord, ReadingLedgerSyncRecord,
        SyncMergeRequest, UnmatchedSyncItem,
    },
};

const RELAY_SETTINGS_KEY: &str = "sync_relay_config";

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
            client_id: format!("mienna-pc-{}", new_sync_uid()),
            device_name: "Mienna".to_string(),
            last_sync_at: 0,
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

#[derive(Debug, Clone, Serialize)]
pub struct RelaySyncReport {
    pub mode: RelayMode,
    pub synced_at: i64,
    pub peers_merged: usize,
    pub applied_works: usize,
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
        cfg.client_id = format!("mienna-pc-{}", new_sync_uid());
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
                custom_cover_updated_at: Some(w.custom_cover_updated_at),
                updated_at: w.updated_at,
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
                custom_cover_updated_at: Some(c.custom_cover_updated_at),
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
    for c in &env.chapters {
        if let Some(ref h) = c.custom_cover_hash {
            if h.len() >= 16 {
                set.insert(h.clone());
            }
        }
    }
    set.into_iter().collect()
}

fn apply_peer_envelope(
    conn: &mut Connection,
    env: SyncRelayEnvelope,
    report: &mut RelaySyncReport,
) -> CoreResult<()> {
    let req = SyncMergeRequest {
        client_id: env.client_id.clone(),
        device_name: env.device_name.clone(),
        since: i64::MAX, // 中转消费不需要拉取服务端变更列表
        works: env.works,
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
    report.applied_chapters += merged.applied_chapters;
    report.applied_marks += merged.applied_marks;
    report.applied_collections += merged.applied_collections;
    report.applied_durations += merged.applied_durations;
    report.applied_personal_lists += merged.applied_personal_lists;
    report.applied_ledger_records += merged.applied_ledger_records;
    report.applied_cooldowns += merged.applied_cooldowns;
    report.unmatched_details.extend(merged.unmatched_details);

    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO sync_relay_peers (client_id, device_name, last_consumed_at, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(client_id) DO UPDATE SET
            device_name = excluded.device_name,
            last_consumed_at = MAX(last_consumed_at, excluded.last_consumed_at),
            updated_at = excluded.updated_at",
        params![env.client_id, env.device_name, env.generated_at, now],
    )?;
    Ok(())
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

    let mut report = RelaySyncReport {
        mode: RelayMode::Folder,
        synced_at: now_unix_ms(),
        peers_merged: 0,
        applied_works: 0,
        applied_chapters: 0,
        applied_marks: 0,
        applied_collections: 0,
        applied_durations: 0,
        applied_personal_lists: 0,
        applied_ledger_records: 0,
        applied_cooldowns: 0,
        uploaded_covers: 0,
        downloaded_covers: 0,
        unmatched_details: Vec::new(),
    };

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

            // 按需拉取缺失自定义封面
            for hash in collect_envelope_cover_hashes(&env) {
                if load_sync_cover(thumb_cache, &hash)?.is_none() {
                    let remote_cover = covers_dir.join(format!("{hash}.webp"));
                    if remote_cover.exists() {
                        if let Ok(bytes) = std::fs::read(&remote_cover) {
                            let _ = store_sync_cover(thumb_cache, &bytes);
                            report.downloaded_covers += 1;
                        }
                    }
                }
            }

            apply_peer_envelope(conn, env, &mut report)?;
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
        .map_err(|e| CoreError::InvalidInput(format!("连接 WebDAV 失败: {e}")))?;
    if !pf_resp.status().is_success() && pf_resp.status().as_u16() != 207 {
        return Err(CoreError::InvalidInput(format!(
            "WebDAV 列举目录失败: HTTP {}",
            pf_resp.status()
        )));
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
                            let _ = store_sync_cover(&thumb_cache, &bytes);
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
    let cfg_clone = cfg.clone();
    let (mut report, local_payload, local_covers) = tokio::task::spawn_blocking(move || {
        let mut conn = db_clone.get_conn()?;
        let mut report = RelaySyncReport {
            mode: RelayMode::Webdav,
            synced_at: now_unix_ms(),
            peers_merged: 0,
            applied_works: 0,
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
        };
        for env in peer_envelopes {
            apply_peer_envelope(&mut conn, env, &mut report)?;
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
                if put_req.send().await.map(|r| r.status().is_success()).unwrap_or(false) {
                    report.uploaded_covers += 1;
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
        .map_err(|e| CoreError::InvalidInput(format!("上传 WebDAV 同步包失败: {e}")))?;
    if !put_resp.status().is_success() {
        return Err(CoreError::InvalidInput(format!(
            "上传 WebDAV 同步包失败: HTTP {}",
            put_resp.status()
        )));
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
}

#[derive(Debug, Deserialize)]
struct CloudDeviceListResp {
    devices: Vec<CloudDeviceItem>,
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
    let mut builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(30));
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

/// 通过免注册轻量云中继（`mienna-relay`）执行跨公网/错峰对称同步。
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

    // 1) 列举同一口令房间下其他设备的状态包
    let list_url = format!("{base}/v1/rooms/{room_id}/devices");
    let list_resp = client
        .get(&list_url)
        .header("Authorization", &auth_header)
        .send()
        .await
        .map_err(|e| CoreError::InvalidInput(format!("连接云同步服务器失败: {e}")))?;

    if list_resp.status().as_u16() == 401 {
        return Err(CoreError::InvalidInput(
            "同步口令验证未通过，请确认两端填写了完全一致的口令".to_string(),
        ));
    }
    if !list_resp.status().is_success() {
        return Err(CoreError::InvalidInput(format!(
            "云同步服务器返回异常: HTTP {}",
            list_resp.status()
        )));
    }
    let list_body: CloudDeviceListResp = list_resp
        .json()
        .await
        .map_err(|e| CoreError::InvalidInput(format!("解析云同步设备列表失败: {e}")))?;

    let self_filename = format!("{}.json.gz", sanitize_filename(&cfg.client_id));
    let mut peer_envelopes = Vec::new();
    let mut downloaded_covers = 0usize;

    for dev in list_body.devices {
        if dev.filename == self_filename || !dev.filename.ends_with(".json.gz") {
            continue;
        }
        let get_url = format!("{base}/v1/rooms/{room_id}/devices/{}", dev.filename);
        let Ok(resp) = client
            .get(&get_url)
            .header("Authorization", &auth_header)
            .send()
            .await
        else {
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
                tracing::warn!(file = %dev.filename, error = %err, "解析云同步对端包失败，已跳过");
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
                            let _ = store_sync_cover(&thumb_cache, &bytes);
                            downloaded_covers += 1;
                        }
                    }
                }
            }
        }

        peer_envelopes.push(env);
    }

    // 2) 合并远端变更并打包本机最新状态
    let db_clone = db.clone();
    let cfg_clone = cfg.clone();
    let (mut report, local_payload, local_covers) = tokio::task::spawn_blocking(move || {
        let mut conn = db_clone.get_conn()?;
        let mut report = RelaySyncReport {
            mode: RelayMode::Cloud,
            synced_at: now_unix_ms(),
            peers_merged: 0,
            applied_works: 0,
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
        };
        for env in peer_envelopes {
            apply_peer_envelope(&mut conn, env, &mut report)?;
        }
        let (local_env, local_covers) =
            build_local_envelope(&conn, &cfg_clone.client_id, &cfg_clone.device_name)?;
        let payload = encode_envelope_gzip(&local_env)?;
        Ok::<_, CoreError>((report, payload, local_covers))
    })
    .await??;

    // 3) 上传缺失自定义封面与本机状态包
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
                if client
                    .put(&cov_url)
                    .header("Authorization", &auth_header)
                    .header("Content-Type", "image/webp")
                    .body(bytes)
                    .send()
                    .await
                    .map(|r| r.status().is_success())
                    .unwrap_or(false)
                {
                    report.uploaded_covers += 1;
                }
            }
        }
    }

    let put_url = format!("{base}/v1/rooms/{room_id}/devices/{self_filename}");
    let put_resp = client
        .put(&put_url)
        .header("Authorization", &auth_header)
        .header("Content-Type", "application/gzip")
        .body(local_payload)
        .send()
        .await
        .map_err(|e| CoreError::InvalidInput(format!("上传云同步状态失败: {e}")))?;

    if !put_resp.status().is_success() {
        return Err(CoreError::InvalidInput(format!(
            "上传云同步状态失败: HTTP {}",
            put_resp.status()
        )));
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

        let mut report = RelaySyncReport {
            mode: RelayMode::Cloud,
            synced_at: now_unix_ms(),
            peers_merged: 0,
            applied_works: 0,
            applied_chapters: 0,
            applied_marks: 0,
            applied_collections: 0,
            applied_durations: 0,
            applied_personal_lists: 0,
            applied_ledger_records: 0,
            applied_cooldowns: 0,
            uploaded_covers: 0,
            downloaded_covers: 0,
            unmatched_details: Vec::new(),
        };
        apply_peer_envelope(&mut conn, env, &mut report).unwrap();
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
