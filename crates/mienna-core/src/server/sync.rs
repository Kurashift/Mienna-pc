use std::{
    io::Write,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use axum::{
    body::Bytes,
    extract::{Path as AxumPath, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

use crate::{
    archive::SourceType,
    backup::{export_tachibk_bytes, import_tachibk_bytes, TachibkImportReport},
    db::queries,
    error::{CoreError, CoreResult},
    server::AppState,
    sync::{
        self,
        relay::{
            delete_cloud_room_device, list_cloud_room_devices, list_safety_snapshots_in_dir,
            load_relay_config, restore_safety_snapshot_from_dir, safety_snapshots_dir_for_db,
            save_relay_config, CloudRoomDeviceInfo, RelayConfig, RelayConfigUpdateRequest,
            RelaySyncReport, SafetySnapshotItem,
        },
        scheduler::SyncStatusSnapshot,
        SyncChangesResponse, SyncMergeRequest, SyncMergeResponse,
    },
};

#[derive(Debug, Deserialize, Default)]
pub struct SyncChangesQuery {
    #[serde(default)]
    pub since: i64,
}

pub async fn get_sync_changes_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SyncChangesQuery>,
) -> CoreResult<Json<SyncChangesResponse>> {
    let db = state.db.clone();
    let changes = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        sync::get_sync_changes(&conn, query.since)
    })
    .await??;
    Ok(Json(changes))
}

pub async fn merge_sync_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SyncMergeRequest>,
) -> CoreResult<Json<SyncMergeResponse>> {
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let mut conn = st.db.get_conn()?;
        let resp = sync::merge_sync_changes(&mut conn, &req)?;
        for wid in &resp.cover_changed_work_ids {
            if let Err(err) = crate::server::reader::materialize_work_local_cover_from_db(
                &conn,
                &st.thumb_cache,
                &st.archive_cache,
                *wid,
                true,
            ) {
                tracing::warn!(work_id = wid, error = %err, "局域网同步后落盘作品 cover.jpg 失败");
            }
        }
        for fid in &resp.cover_changed_folder_ids {
            if let Err(err) = crate::server::reader::materialize_folder_local_cover_from_db(
                &conn,
                &st.thumb_cache,
                &st.archive_cache,
                *fid,
                true,
            ) {
                tracing::warn!(folder_id = fid, error = %err, "局域网同步后落盘子文件夹 cover.jpg 失败");
            }
        }
        Ok::<_, CoreError>(resp)
    })
    .await??;
    Ok(Json(resp))
}

/// 按内容寻址 SHA-256 获取自定义封面（用于双端按需去重同步）。
pub async fn get_sync_cover_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(hash): AxumPath<String>,
) -> CoreResult<Response> {
    let cache = state.thumb_cache.clone();
    let maybe = tokio::task::spawn_blocking(move || sync::load_sync_cover(&cache, &hash))
        .await??;
    let Some(bytes) = maybe else {
        return Err(CoreError::NotFound("未找到对应哈希的同步封面".to_string()));
    };
    let mut resp = Response::new(axum::body::Body::from(bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("image/webp"),
    );
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    Ok(resp)
}

/// 上传内容寻址自定义封面，按声明哈希落盘并返回存储哈希；若已有关联作品使用该哈希，同步落盘目录 cover.jpg。
pub async fn put_sync_cover_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(expected_hash): AxumPath<String>,
    body: Bytes,
) -> CoreResult<Json<serde_json::Value>> {
    if body.is_empty() || body.len() > 16 * 1024 * 1024 {
        return Err(CoreError::InvalidInput("封面大小需在 1B - 16MB 之间".to_string()));
    }
    let st = Arc::clone(&state);
    let raw = body.to_vec();
    let hash = tokio::task::spawn_blocking(move || {
        let stored = sync::store_sync_cover_for_hash(&st.thumb_cache, &expected_hash, &raw)?;
        if let Ok(conn) = st.db.get_conn() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id FROM works WHERE custom_cover_hash = ?1 AND deleted_at IS NULL",
            ) {
                if let Ok(rows) = stmt.query_map([&stored], |r| r.get::<_, i64>(0)) {
                    for wid in rows.flatten() {
                        let _ = crate::server::reader::materialize_work_local_cover_from_db(
                            &conn,
                            &st.thumb_cache,
                            &st.archive_cache,
                            wid,
                            true,
                        );
                    }
                }
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT id FROM chapter_folders WHERE custom_cover_hash = ?1 AND deleted_at IS NULL",
            ) {
                if let Ok(rows) = stmt.query_map([&stored], |r| r.get::<_, i64>(0)) {
                    for fid in rows.flatten() {
                        let _ = crate::server::reader::materialize_folder_local_cover_from_db(
                            &conn,
                            &st.thumb_cache,
                            &st.archive_cache,
                            fid,
                            true,
                        );
                    }
                }
            }
        }
        Ok::<_, CoreError>(stored)
    })
    .await??;
    Ok(Json(serde_json::json!({ "hash": hash })))
}

/// 原生导入 Mihon / Mihon Vienna `.tachibk` 备份文件。
fn resolve_tachibk_bytes(body: Bytes) -> CoreResult<Vec<u8>> {
    if body.is_empty() {
        return Err(CoreError::InvalidInput("备份文件为空".to_string()));
    }
    if body.first() == Some(&b'{') {
        if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&body) {
            if let Some(fp) = val.get("file_path").and_then(|v| v.as_str()) {
                let p = std::path::PathBuf::from(fp.trim());
                if !p.exists() || !p.is_file() {
                    return Err(CoreError::NotFound(format!("备份文件不存在: {}", p.display())));
                }
                let meta = std::fs::metadata(&p)?;
                if meta.len() == 0 || meta.len() > 128 * 1024 * 1024 {
                    return Err(CoreError::InvalidInput(
                        "备份文件大小需在 1B 至 128MB 之间".to_string(),
                    ));
                }
                return Ok(std::fs::read(&p)?);
            }
        }
    }
    Ok(body.to_vec())
}

pub async fn import_tachibk_handler(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> CoreResult<Json<TachibkImportReport>> {
    let raw = resolve_tachibk_bytes(body)?;
    let db = state.db.clone();
    let cache = state.thumb_cache.clone();
    let report = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        import_tachibk_bytes(&mut conn, &cache, &raw)
    })
    .await??;
    Ok(Json(report))
}

/// 将 Mienna 全库本地状态导出为标准 Mihon Vienna `.tachibk` 备份文件。
pub async fn export_tachibk_handler(State(state): State<Arc<AppState>>) -> CoreResult<Response> {
    let db = state.db.clone();
    let cache = state.thumb_cache.clone();
    let bytes = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        export_tachibk_bytes(&conn, &cache)
    })
    .await??;

    let mut resp = (StatusCode::OK, bytes).into_response();
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"mienna-backup.tachibk\""),
    );
    Ok(resp)
}

pub async fn get_relay_config_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<RelayConfig>> {
    let db = state.db.clone();
    let cfg = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        load_relay_config(&conn)
    })
    .await??;
    Ok(Json(cfg))
}

pub async fn update_relay_config_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RelayConfigUpdateRequest>,
) -> CoreResult<Json<RelayConfig>> {
    let db = state.db.clone();
    let (updated, endpoint_changed) = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        let mut cfg = load_relay_config(&conn)?;
        let prev_mode = cfg.mode.clone();
        let prev_cloud_url = cfg.cloud_url.clone();
        let prev_cloud_pass = cfg.cloud_passphrase.clone();
        let prev_webdav_url = cfg.webdav_url.clone();
        if let Some(mode) = req.mode {
            cfg.mode = mode;
        }
        if let Some(url) = req.cloud_url {
            cfg.cloud_url = url.trim().to_string();
        }
        if let Some(pass) = req.cloud_passphrase {
            cfg.cloud_passphrase = pass;
        }
        if let Some(fp) = req.folder_path {
            cfg.folder_path = fp.trim().to_string();
        }
        if let Some(url) = req.webdav_url {
            cfg.webdav_url = url.trim().to_string();
        }
        if let Some(user) = req.webdav_username {
            cfg.webdav_username = user.trim().to_string();
        }
        if let Some(pass) = req.webdav_password {
            cfg.webdav_password = pass;
        }
        if let Some(name) = req.device_name {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                cfg.device_name = trimmed.to_string();
            }
        }
        let changed = cfg.mode != prev_mode
            || cfg.cloud_url != prev_cloud_url
            || cfg.cloud_passphrase != prev_cloud_pass
            || cfg.webdav_url != prev_webdav_url;
        if changed {
            cfg.last_error_code = None;
            cfg.last_error_message = None;
            cfg.last_error_at = None;
        }
        save_relay_config(&conn, &cfg)?;
        Ok::<_, CoreError>((cfg, changed))
    })
    .await??;
    if endpoint_changed {
        state.sync.cancel_active_sync();
    }
    state.sync.refresh_from_config(&updated);
    Ok(Json(updated))
}

pub async fn cancel_relay_sync_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<serde_json::Value>> {
    let cancelled = state.sync.cancel_active_sync();
    Ok(Json(serde_json::json!({ "cancelled": cancelled })))
}

pub async fn run_relay_sync_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<RelaySyncReport>> {
    let report = state.sync.run_sync_now("manual").await?;
    Ok(Json(report))
}

pub async fn check_relay_sync_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<RelaySyncReport>> {
    let report = state.sync.run_sync_now("heartbeat").await?;
    Ok(Json(report))
}

pub async fn get_relay_status_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<SyncStatusSnapshot>> {
    Ok(Json(state.sync.status()))
}

pub async fn list_cloud_room_devices_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<CloudRoomDeviceInfo>>> {
    let db = state.db.clone();
    let cfg = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        load_relay_config(&conn)
    })
    .await??;
    let items = list_cloud_room_devices(state.db.clone(), &cfg).await?;
    Ok(Json(items))
}

pub async fn delete_cloud_room_device_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(filename): AxumPath<String>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let cfg = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        load_relay_config(&conn)
    })
    .await??;
    let deleted = delete_cloud_room_device(&cfg, &filename).await?;
    Ok(Json(serde_json::json!({ "ok": true, "deleted": deleted })))
}

pub async fn list_safety_snapshots_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<SafetySnapshotItem>>> {
    let dir = safety_snapshots_dir_for_db(state.db.path());
    let items = tokio::task::spawn_blocking(move || list_safety_snapshots_in_dir(&dir)).await??;
    Ok(Json(items))
}

pub async fn restore_safety_snapshot_handler(
    State(state): State<Arc<AppState>>,
    AxumPath(filename): AxumPath<String>,
) -> CoreResult<Json<TachibkImportReport>> {
    let db = state.db.clone();
    let cache = state.thumb_cache.clone();
    let dir = safety_snapshots_dir_for_db(db.path());
    let report = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        restore_safety_snapshot_from_dir(&mut conn, &cache, &dir, &filename)
    })
    .await??;
    state.sync.mark_dirty();
    Ok(Json(report))
}

// ============================================================
// 阶段 C：精选单篇双向文件推拉（电脑 ↔ 手机共享服务）
// ============================================================

#[derive(Debug, Deserialize)]
pub struct PullFromPeerRequest {
    pub peer_base_url: String,
    pub peer_token: String,
    pub chapter_id: i64,
    pub target_root_id: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct TransferResultResponse {
    pub rel_path: String,
    pub size_bytes: usize,
    pub scanned: bool,
}

#[derive(Debug, Deserialize)]
pub struct PushToPeerRequest {
    pub peer_base_url: String,
    pub peer_token: String,
    pub chapter_id: i64,
}

fn sanitize_safe_rel_path(raw: &str) -> CoreResult<PathBuf> {
    let cleaned = raw.trim().replace('\\', "/");
    let rel = Path::new(&cleaned);
    let mut out = PathBuf::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            Component::CurDir => {}
            _ => {
                return Err(CoreError::InvalidInput(format!(
                    "非法的目标相对路径: {raw}"
                )));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput("目标相对路径为空".to_string()));
    }
    Ok(out)
}

/// 阶段 C：从手机局域网共享服务拉取单篇到本地书库根目录并立即触发增量扫描。
pub async fn pull_chapter_from_peer_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PullFromPeerRequest>,
) -> CoreResult<Json<TransferResultResponse>> {
    let base = req.peer_base_url.trim().trim_end_matches('/');
    if base.is_empty() || req.peer_token.trim().is_empty() {
        return Err(CoreError::InvalidInput("缺少手机共享地址或 Bearer Token".to_string()));
    }

    let (root_id, root_path): (i64, PathBuf) = {
        let db = state.db.clone();
        let target_id = req.target_root_id;
        tokio::task::spawn_blocking(move || {
            let conn = db.get_conn()?;
            let roots = queries::list_roots(&conn)?;
            let chosen = match target_id {
                Some(id) => roots.into_iter().find(|r| r.id == id),
                None => roots.into_iter().next(),
            }
            .ok_or_else(|| CoreError::InvalidInput("请先在本机添加一个书库根目录".to_string()))?;
            Ok::<_, CoreError>((chosen.id, PathBuf::from(chosen.path)))
        })
        .await??
    };

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| CoreError::InvalidInput(format!("创建 HTTP 客户端失败: {e}")))?;

    let url = format!("{base}/api/v1/transfer/chapters/{}/download", req.chapter_id);
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {}", req.peer_token.trim()))
        .send()
        .await
        .map_err(|e| CoreError::InvalidInput(format!("连接手机下载失败: {e}")))?;

    if !resp.status().is_success() {
        return Err(CoreError::InvalidInput(format!(
            "手机端返回错误: HTTP {}",
            resp.status()
        )));
    }

    let raw_rel = resp
        .headers()
        .get("X-Mienna-Rel-Path")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("FromPhone/chapter-{}.cbz", req.chapter_id));
    let safe_rel = sanitize_safe_rel_path(&raw_rel)?;
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| CoreError::InvalidInput(format!("读取手机端文件流失败: {e}")))?;
    if bytes.is_empty() {
        return Err(CoreError::InvalidInput("下载到的篇目文件为空".to_string()));
    }

    let dest = root_path.join(&safe_rel);
    let size_bytes = bytes.len();
    let dest_clone = dest.clone();
    tokio::task::spawn_blocking(move || {
        if let Some(parent) = dest_clone.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = dest_clone.with_extension("mienna_tmp");
        std::fs::write(&tmp, &bytes)?;
        std::fs::rename(&tmp, &dest_clone)?;
        Ok::<_, CoreError>(())
    })
    .await??;

    // 立即增量扫描该根目录使新拉取的篇目立刻可见
    let scanner = state.scanner.clone();
    let db = state.db.clone();
    let scanned = tokio::task::spawn_blocking(move || scanner.scan_root_sync(&db, root_id).is_ok())
        .await
        .unwrap_or(false);
    Ok(Json(TransferResultResponse {
        rel_path: safe_rel.to_string_lossy().replace('\\', "/"),
        size_bytes,
        scanned,
    }))
}

/// 阶段 C：把本机单篇（压缩包直传 / 图片目录内存无损打包为 CBZ）推送到手机本地库。
pub async fn push_chapter_to_peer_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PushToPeerRequest>,
) -> CoreResult<Json<TransferResultResponse>> {
    let base = req.peer_base_url.trim().trim_end_matches('/');
    if base.is_empty() || req.peer_token.trim().is_empty() {
        return Err(CoreError::InvalidInput("缺少手机共享地址或 Bearer Token".to_string()));
    }

    let db = state.db.clone();
    let chapter_id = req.chapter_id;
    let (rel_path, payload): (String, Vec<u8>) = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        let item = queries::get_chapter_item(&conn, chapter_id)?;
        let loc = queries::get_chapter_disk_location(&conn, chapter_id)?;
        let (target_rel, data) = match loc.source_type {
            SourceType::Dir => {
                // 无损 Store 模式内存打包为 CBZ
                let mut cursor = std::io::Cursor::new(Vec::<u8>::new());
                {
                    let mut zip = ZipWriter::new(&mut cursor);
                    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                    let mut files: Vec<PathBuf> = std::fs::read_dir(&loc.abs_path)?
                        .flatten()
                        .map(|e| e.path())
                        .filter(|p| p.is_file())
                        .collect();
                    files.sort();
                    for file in files {
                        let Some(name) = file.file_name().and_then(|s| s.to_str()) else {
                            continue;
                        };
                        let bytes = std::fs::read(&file)?;
                        zip.start_file(name, opts)
                            .map_err(|e| CoreError::InvalidInput(format!("打包 CBZ 失败: {e}")))?;
                        zip.write_all(&bytes)?;
                    }
                    zip.finish()
                        .map_err(|e| CoreError::InvalidInput(format!("完成 CBZ 打包失败: {e}")))?;
                }
                let base_rel = item.rel_path.trim_end_matches('/');
                let cbz_rel = if base_rel.to_ascii_lowercase().ends_with(".cbz") {
                    base_rel.to_string()
                } else {
                    format!("{base_rel}.cbz")
                };
                (cbz_rel, cursor.into_inner())
            }
            _ => (item.rel_path, std::fs::read(&loc.abs_path)?),
        };
        Ok::<_, CoreError>((target_rel, data))
    })
    .await??;

    let size_bytes = payload.len();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| CoreError::InvalidInput(format!("创建 HTTP 客户端失败: {e}")))?;

    let resp = client
        .post(format!("{base}/api/v1/transfer/upload"))
        .query(&[("rel_path", rel_path.as_str())])
        .header("Authorization", format!("Bearer {}", req.peer_token.trim()))
        .header("Content-Type", "application/octet-stream")
        .body(payload)
        .send()
        .await
        .map_err(|e| CoreError::InvalidInput(format!("推送文件到手机失败: {e}")))?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(CoreError::InvalidInput(format!(
            "手机端接收失败: {text}"
        )));
    }

    Ok(Json(TransferResultResponse {
        rel_path,
        size_bytes,
        scanned: true,
    }))
}
