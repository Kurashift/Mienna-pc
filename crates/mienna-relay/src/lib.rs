pub mod tls;

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::UNIX_EPOCH,
};

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, Path as AxumPath, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tower_http::cors::{Any, CorsLayer};

#[derive(Debug, Clone)]
pub struct RelayServerConfig {
    pub bind_addr: String,
    pub data_dir: PathBuf,
    pub tls_enabled: bool,
    pub public_host: Option<String>,
    pub max_room_bytes: u64,
    pub max_total_bytes: u64,
    pub max_rooms: usize,
    pub max_body_bytes: usize,
}

impl Default for RelayServerConfig {
    fn default() -> Self {
        Self {
            bind_addr: "0.0.0.0:8787".to_string(),
            data_dir: PathBuf::from("./data"),
            tls_enabled: true,
            public_host: None,
            max_room_bytes: 200 * 1024 * 1024,
            max_total_bytes: 2048 * 1024 * 1024,
            max_rooms: 500,
            max_body_bytes: 24 * 1024 * 1024,
        }
    }
}

impl RelayServerConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(v) = std::env::var("MIENNA_RELAY_BIND") {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                cfg.bind_addr = trimmed.to_string();
            }
        }
        if let Ok(v) = std::env::var("MIENNA_RELAY_DATA_DIR") {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                cfg.data_dir = PathBuf::from(trimmed);
            }
        }
        if let Ok(v) = std::env::var("MIENNA_RELAY_TLS") {
            let lower = v.trim().to_ascii_lowercase();
            cfg.tls_enabled = !matches!(lower.as_str(), "0" | "false" | "off" | "no");
        }
        if let Ok(v) = std::env::var("MIENNA_RELAY_PUBLIC_HOST") {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                cfg.public_host = Some(trimmed.to_string());
            }
        }
        if let Some(mb) = parse_env_u64("MIENNA_RELAY_MAX_ROOM_MB") {
            cfg.max_room_bytes = mb.saturating_mul(1024 * 1024);
        }
        if let Some(mb) = parse_env_u64("MIENNA_RELAY_MAX_TOTAL_MB") {
            cfg.max_total_bytes = mb.saturating_mul(1024 * 1024);
        }
        if let Some(n) = parse_env_u64("MIENNA_RELAY_MAX_ROOMS") {
            cfg.max_rooms = n as usize;
        }
        if let Some(mb) = parse_env_u64("MIENNA_RELAY_MAX_BODY_MB") {
            cfg.max_body_bytes = (mb as usize).saturating_mul(1024 * 1024);
        }
        cfg
    }
}

fn parse_env_u64(key: &str) -> Option<u64> {
    std::env::var(key).ok()?.trim().parse::<u64>().ok()
}

pub struct RelayServerState {
    pub config: RelayServerConfig,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DeviceEntry {
    pub filename: String,
    pub size: u64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct DeviceListResponse {
    pub devices: Vec<DeviceEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PutOkResponse {
    pub ok: bool,
    pub size: usize,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, msg: impl Into<String>) -> Self {
        Self {
            status,
            message: msg.into(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({ "error": self.message })),
        )
            .into_response()
    }
}

pub fn build_router(config: RelayServerConfig) -> Router {
    let max_body = config.max_body_bytes;
    let state = Arc::new(RelayServerState { config });
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/health", get(health_handler))
        .route("/v1/rooms/{room}/devices", get(list_devices_handler))
        .route(
            "/v1/rooms/{room}/devices/{filename}",
            get(get_device_handler).put(put_device_handler),
        )
        .route(
            "/v1/rooms/{room}/covers/{filename}",
            get(get_cover_handler)
                .head(head_cover_handler)
                .put(put_cover_handler),
        )
        .layer(DefaultBodyLimit::max(max_body))
        .layer(cors)
        .with_state(state)
}

async fn health_handler(State(state): State<Arc<RelayServerState>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "service": "mienna-relay",
        "version": env!("CARGO_PKG_VERSION"),
        "tls": state.config.tls_enabled,
    }))
}

fn validate_room_id(room: &str) -> Result<(), ApiError> {
    if room.len() < 16
        || room.len() > 64
        || !room
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid room id",
        ));
    }
    Ok(())
}

fn validate_device_filename(filename: &str) -> Result<(), ApiError> {
    if filename.len() < 9 || filename.len() > 128 || !filename.ends_with(".json.gz") {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid device filename",
        ));
    }
    let stem = &filename[..filename.len() - ".json.gz".len()];
    if stem.is_empty()
        || !stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid device filename characters",
        ));
    }
    Ok(())
}

fn validate_cover_filename(filename: &str) -> Result<(), ApiError> {
    if !filename.ends_with(".webp") {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid cover filename",
        ));
    }
    let stem = &filename[..filename.len() - ".webp".len()];
    if stem.len() < 16
        || stem.len() > 64
        || !stem
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F'))
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid cover hash",
        ));
    }
    Ok(())
}

fn extract_bearer_token(headers: &HeaderMap) -> Result<String, ApiError> {
    let raw = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "missing bearer token"))?;
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|s| s.len() >= 16 && s.len() <= 256)
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "invalid bearer token"))?;
    Ok(token.to_string())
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

fn room_dir(data_dir: &Path, room: &str) -> PathBuf {
    data_dir.join("rooms").join(room)
}

/// 校验房间访问令牌；若 `create_if_missing` 为真且房间尚未初始化，则在容量限额内自动建房并锁定 token hash。
fn verify_or_init_room(
    cfg: &RelayServerConfig,
    room: &str,
    token: &str,
    create_if_missing: bool,
) -> Result<Option<PathBuf>, ApiError> {
    let rooms_root = cfg.data_dir.join("rooms");
    let rdir = room_dir(&cfg.data_dir, room);
    let token_hash_path = rdir.join(".token_hash");
    let provided_hash = sha256_hex(token.as_bytes());

    if token_hash_path.exists() {
        let stored = std::fs::read_to_string(&token_hash_path).map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("read room token hash failed: {e}"),
            )
        })?;
        let stored_bytes = stored.trim().as_bytes();
        let provided_bytes = provided_hash.as_bytes();
        let matched = stored_bytes.len() == provided_bytes.len()
            && bool::from(stored_bytes.ct_eq(provided_bytes));
        if !matched {
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid sync passphrase token",
            ));
        }
        return Ok(Some(rdir));
    }

    if !create_if_missing {
        return Ok(None);
    }

    // 检查房间数量上限
    if rooms_root.exists() {
        let count = std::fs::read_dir(&rooms_root)
            .map(|it| it.flatten().filter(|e| e.path().is_dir()).count())
            .unwrap_or(0);
        if count >= cfg.max_rooms {
            return Err(ApiError::new(
                StatusCode::INSUFFICIENT_STORAGE,
                "server room limit reached",
            ));
        }
    }

    std::fs::create_dir_all(rdir.join("devices")).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("create room devices dir failed: {e}"),
        )
    })?;
    std::fs::create_dir_all(rdir.join("covers")).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("create room covers dir failed: {e}"),
        )
    })?;
    let tmp = rdir.join(".token_hash.tmp");
    std::fs::write(&tmp, &provided_hash).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("write token hash failed: {e}"),
        )
    })?;
    std::fs::rename(&tmp, &token_hash_path).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("commit token hash failed: {e}"),
        )
    })?;

    Ok(Some(rdir))
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&p));
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn check_quota(
    cfg: &RelayServerConfig,
    rdir: &Path,
    target_path: &Path,
    incoming_len: u64,
) -> Result<(), ApiError> {
    let existing_len = std::fs::metadata(target_path).map(|m| m.len()).unwrap_or(0);
    let delta = incoming_len.saturating_sub(existing_len);
    if delta == 0 {
        return Ok(());
    }
    let room_used = dir_size_bytes(rdir);
    if room_used.saturating_add(delta) > cfg.max_room_bytes {
        return Err(ApiError::new(
            StatusCode::INSUFFICIENT_STORAGE,
            "room storage quota exceeded",
        ));
    }
    let total_used = dir_size_bytes(&cfg.data_dir.join("rooms"));
    if total_used.saturating_add(delta) > cfg.max_total_bytes {
        return Err(ApiError::new(
            StatusCode::INSUFFICIENT_STORAGE,
            "server total storage quota exceeded",
        ));
    }
    Ok(())
}

fn atomic_write(target: &Path, bytes: &[u8]) -> Result<(), ApiError> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("create parent dir failed: {e}"),
            )
        })?;
    }
    let tmp_name = format!(
        ".{}.{}.tmp",
        target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("payload"),
        std::process::id()
    );
    let tmp = target.with_file_name(tmp_name);
    std::fs::write(&tmp, bytes).map_err(|e| {
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("write payload failed: {e}"),
        )
    })?;
    std::fs::rename(&tmp, target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        ApiError::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("commit payload failed: {e}"),
        )
    })?;
    Ok(())
}

async fn list_devices_handler(
    State(state): State<Arc<RelayServerState>>,
    AxumPath(room): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Json<DeviceListResponse>, ApiError> {
    validate_room_id(&room)?;
    let token = extract_bearer_token(&headers)?;
    let cfg = state.config.clone();

    let devices = tokio::task::spawn_blocking(move || {
        let Some(rdir) = verify_or_init_room(&cfg, &room, &token, false)? else {
            return Ok::<_, ApiError>(Vec::new());
        };
        let ddir = rdir.join("devices");
        let mut out = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&ddir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                if !fname.ends_with(".json.gz") || fname.starts_with('.') {
                    continue;
                }
                if let Ok(meta) = entry.metadata() {
                    let updated_at = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
                    out.push(DeviceEntry {
                        filename: fname.to_string(),
                        size: meta.len(),
                        updated_at,
                    });
                }
            }
        }
        out.sort_by(|a, b| a.filename.cmp(&b.filename));
        Ok(out)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(Json(DeviceListResponse { devices }))
}

async fn get_device_handler(
    State(state): State<Arc<RelayServerState>>,
    AxumPath((room, filename)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    validate_room_id(&room)?;
    validate_device_filename(&filename)?;
    let token = extract_bearer_token(&headers)?;
    let cfg = state.config.clone();

    let bytes = tokio::task::spawn_blocking(move || {
        let Some(rdir) = verify_or_init_room(&cfg, &room, &token, false)? else {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "room not found"));
        };
        let target = rdir.join("devices").join(&filename);
        if !target.exists() {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "device not found"));
        }
        std::fs::read(&target).map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("read device payload failed: {e}"),
            )
        })
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    let mut resp = Response::new(axum::body::Body::from(bytes));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/gzip"),
    );
    Ok(resp)
}

async fn put_device_handler(
    State(state): State<Arc<RelayServerState>>,
    AxumPath((room, filename)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<PutOkResponse>, ApiError> {
    validate_room_id(&room)?;
    validate_device_filename(&filename)?;
    let token = extract_bearer_token(&headers)?;
    if body.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "empty payload"));
    }
    let cfg = state.config.clone();
    let size = body.len();

    tokio::task::spawn_blocking(move || {
        let rdir = verify_or_init_room(&cfg, &room, &token, true)?
            .ok_or_else(|| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "init room failed"))?;
        let target = rdir.join("devices").join(&filename);
        check_quota(&cfg, &rdir, &target, body.len() as u64)?;
        atomic_write(&target, &body)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(Json(PutOkResponse { ok: true, size }))
}

async fn head_cover_handler(
    State(state): State<Arc<RelayServerState>>,
    AxumPath((room, filename)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    validate_room_id(&room)?;
    validate_cover_filename(&filename)?;
    let token = extract_bearer_token(&headers)?;
    let cfg = state.config.clone();

    let exists = tokio::task::spawn_blocking(move || {
        let Some(rdir) = verify_or_init_room(&cfg, &room, &token, false)? else {
            return Ok::<_, ApiError>(false);
        };
        Ok(rdir.join("covers").join(&filename).exists())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    if exists {
        Ok(StatusCode::OK)
    } else {
        Err(ApiError::new(StatusCode::NOT_FOUND, "cover not found"))
    }
}

async fn get_cover_handler(
    State(state): State<Arc<RelayServerState>>,
    AxumPath((room, filename)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    validate_room_id(&room)?;
    validate_cover_filename(&filename)?;
    let token = extract_bearer_token(&headers)?;
    let cfg = state.config.clone();

    let bytes = tokio::task::spawn_blocking(move || {
        let Some(rdir) = verify_or_init_room(&cfg, &room, &token, false)? else {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "room not found"));
        };
        let target = rdir.join("covers").join(&filename);
        if !target.exists() {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "cover not found"));
        }
        std::fs::read(&target).map_err(|e| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("read cover failed: {e}"),
            )
        })
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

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

async fn put_cover_handler(
    State(state): State<Arc<RelayServerState>>,
    AxumPath((room, filename)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<PutOkResponse>, ApiError> {
    validate_room_id(&room)?;
    validate_cover_filename(&filename)?;
    let token = extract_bearer_token(&headers)?;
    if body.is_empty() || body.len() > 16 * 1024 * 1024 {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "cover size must be between 1B and 16MB",
        ));
    }
    let cfg = state.config.clone();
    let size = body.len();

    tokio::task::spawn_blocking(move || {
        let rdir = verify_or_init_room(&cfg, &room, &token, true)?
            .ok_or_else(|| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "init room failed"))?;
        let target = rdir.join("covers").join(&filename);
        check_quota(&cfg, &rdir, &target, body.len() as u64)?;
        atomic_write(&target, &body)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(Json(PutOkResponse { ok: true, size }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use tempfile::tempdir;
    use tower::ServiceExt;

    #[tokio::test]
    async fn zero_reg_room_auth_and_roundtrip() {
        let dir = tempdir().unwrap();
        let cfg = RelayServerConfig {
            data_dir: dir.path().to_path_buf(),
            max_room_bytes: 1024 * 1024,
            max_total_bytes: 2 * 1024 * 1024,
            max_rooms: 10,
            ..Default::default()
        };
        let app = build_router(cfg);
        let room = "0123456789abcdef01234567";
        let good_token = "a".repeat(64);
        let bad_token = "b".repeat(64);

        // 1. 房间不存在时列举返回空列表
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/rooms/{room}/devices"))
                    .header(header::AUTHORIZATION, format!("Bearer {good_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let list: DeviceListResponse = serde_json::from_slice(&body).unwrap();
        assert!(list.devices.is_empty());

        // 2. 首次上传自动初始化房间并绑定 token hash
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri(format!("/v1/rooms/{room}/devices/pc-1.json.gz"))
                    .header(header::AUTHORIZATION, format!("Bearer {good_token}"))
                    .body(Body::from(b"gzip-bytes-here".to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // 3. 错误口令被 401 拦截
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/rooms/{room}/devices"))
                    .header(header::AUTHORIZATION, format!("Bearer {bad_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        // 4. 正确口令可列举并下载
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/rooms/{room}/devices/pc-1.json.gz"))
                    .header(header::AUTHORIZATION, format!("Bearer {good_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let got = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&got[..], b"gzip-bytes-here");

        // 5. 封面上传与 HEAD/GET 校验
        let cover_hash = "0123456789abcdef0123456789abcdef";
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("HEAD")
                    .uri(format!("/v1/rooms/{room}/covers/{cover_hash}.webp"))
                    .header(header::AUTHORIZATION, format!("Bearer {good_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri(format!("/v1/rooms/{room}/covers/{cover_hash}.webp"))
                    .header(header::AUTHORIZATION, format!("Bearer {good_token}"))
                    .body(Body::from(b"webp-data".to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("HEAD")
                    .uri(format!("/v1/rooms/{room}/covers/{cover_hash}.webp"))
                    .header(header::AUTHORIZATION, format!("Bearer {good_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }
}
