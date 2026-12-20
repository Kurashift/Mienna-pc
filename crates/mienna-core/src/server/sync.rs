use std::sync::Arc;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

use crate::{
    backup::{export_tachibk_bytes, import_tachibk_bytes, TachibkImportReport},
    error::{CoreError, CoreResult},
    server::AppState,
    sync::{
        self,
        relay::{
            load_relay_config, run_folder_relay_sync, run_webdav_relay_sync, save_relay_config,
            RelayConfig, RelayConfigUpdateRequest, RelayMode, RelaySyncReport,
        },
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
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        sync::merge_sync_changes(&mut conn, &req)
    })
    .await??;
    Ok(Json(resp))
}

/// 按内容寻址 SHA-256 获取自定义封面（用于双端按需去重同步）。
pub async fn get_sync_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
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

/// 上传内容寻址自定义封面，返回实际存储的 SHA-256 哈希。
pub async fn put_sync_cover_handler(
    State(state): State<Arc<AppState>>,
    Path(_expected_hash): Path<String>,
    body: Bytes,
) -> CoreResult<Json<serde_json::Value>> {
    if body.is_empty() || body.len() > 16 * 1024 * 1024 {
        return Err(CoreError::InvalidInput("封面大小需在 1B - 16MB 之间".to_string()));
    }
    let cache = state.thumb_cache.clone();
    let raw = body.to_vec();
    let hash = tokio::task::spawn_blocking(move || sync::store_sync_cover(&cache, &raw))
        .await??;
    Ok(Json(serde_json::json!({ "hash": hash })))
}

/// 原生导入 Mihon / Mihon Vienna `.tachibk` 备份文件。
pub async fn import_tachibk_handler(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> CoreResult<Json<TachibkImportReport>> {
    if body.is_empty() {
        return Err(CoreError::InvalidInput("备份文件为空".to_string()));
    }
    let db = state.db.clone();
    let cache = state.thumb_cache.clone();
    let raw = body.to_vec();
    let report = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        import_tachibk_bytes(&mut conn, &cache, &raw)
    })
    .await??;
    Ok(Json(report))
}

/// 将 Mienna PC 全库本地状态导出为标准 Mihon Vienna `.tachibk` 备份文件。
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
        HeaderValue::from_static("attachment; filename=\"mienna-pc-backup.tachibk\""),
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
    let updated = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        let mut cfg = load_relay_config(&conn)?;
        if let Some(mode) = req.mode {
            cfg.mode = mode;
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
        save_relay_config(&conn, &cfg)?;
        Ok::<_, CoreError>(cfg)
    })
    .await??;
    Ok(Json(updated))
}

pub async fn run_relay_sync_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<RelaySyncReport>> {
    let db = state.db.clone();
    let mut cfg = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        load_relay_config(&conn)
    })
    .await??;

    match cfg.mode {
        RelayMode::Off => Err(CoreError::InvalidInput(
            "离线错峰中转当前处于关闭状态，请先选择共享目录或 WebDAV 模式".to_string(),
        )),
        RelayMode::Folder => {
            let db = state.db.clone();
            let cache = state.thumb_cache.clone();
            let report = tokio::task::spawn_blocking(move || {
                let mut conn = db.get_conn()?;
                run_folder_relay_sync(&mut conn, &cache, &mut cfg)
            })
            .await??;
            Ok(Json(report))
        }
        RelayMode::Webdav => {
            let report =
                run_webdav_relay_sync(state.db.clone(), state.thumb_cache.clone(), cfg).await?;
            Ok(Json(report))
        }
    }
}
