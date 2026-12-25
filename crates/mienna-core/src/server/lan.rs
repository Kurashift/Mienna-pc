use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
};

use axum::{
    extract::{ConnectInfo, Query, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use tokio::{net::TcpListener, sync::oneshot};
use tracing::{info, warn};

use crate::{
    error::{CoreError, CoreResult},
    lan::{
        self,
        firewall::{
            allow_lan_firewall_elevated, inspect_lan_firewall, LanFirewallAllowResult,
            LanFirewallStatus,
        },
        generate_bearer_token, is_private_or_loopback_ip, list_sync_clients, save_lan_settings,
        upsert_sync_client, verify_token_ct, LanSettingsUpdateRequest, LanStatusResponse,
        SyncClientItem,
    },
    server::{build_lan_router, AppState},
};

#[derive(Debug, Deserialize)]
pub struct PairVerifyRequest {
    pub client_id: String,
    pub device_name: String,
}

#[derive(Debug, Serialize)]
pub struct PairVerifyResponse {
    pub paired: bool,
    pub service: &'static str,
    pub version: &'static str,
    pub device_name: String,
}

#[derive(Debug, Deserialize)]
pub struct QrQuery {
    pub text: String,
}

/// 仅本机可用：将任意短链接/配对码渲染为 SVG 二维码（用于下载引导或云同步口令分享）。
pub async fn render_qr_handler(Query(query): Query<QrQuery>) -> CoreResult<Response> {
    let trimmed = query.text.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return Err(CoreError::InvalidInput("二维码内容长度需在 1 - 1024 之间".to_string()));
    }
    let svg = lan::render_qr_svg(trimmed);
    let mut resp = Response::new(axum::body::Body::from(svg));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("image/svg+xml; charset=utf-8"),
    );
    Ok(resp)
}

pub async fn get_lan_status_handler(
    State(state): State<Arc<AppState>>,
) -> Json<LanStatusResponse> {
    Json(state.lan.status_response())
}

/// 仅本机可用：只读检测当前主局域网网卡配置档下的 Windows 防火墙状态（无需提权，不弹窗）。
pub async fn get_lan_firewall_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<LanFirewallStatus>> {
    let status = state.lan.status_response();
    let primary_ip = status.primary_ip;
    let port = status.port;
    let fw = tokio::task::spawn_blocking(move || inspect_lan_firewall(&primary_ip, port)).await?;
    Ok(Json(fw))
}

/// 仅本机可用：发起系统 UAC 提权，为当前 `mienna.exe` 放行专用+公用网络 TCP 入站并复检。
pub async fn allow_lan_firewall_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<LanFirewallAllowResult>> {
    let status = state.lan.status_response();
    let primary_ip = status.primary_ip;
    let port = status.port;
    let result = tokio::task::spawn_blocking(move || allow_lan_firewall_elevated(&primary_ip, port))
        .await?
        .map_err(CoreError::InvalidInput)?;
    Ok(Json(result))
}

pub async fn update_lan_settings_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<LanSettingsUpdateRequest>,
) -> CoreResult<Json<LanStatusResponse>> {
    let mut settings = state.lan.settings();
    let prev_enabled = settings.enabled;
    let prev_port = settings.port;

    if let Some(enabled) = req.enabled {
        settings.enabled = enabled;
    }
    if let Some(port) = req.port {
        if port < 1024 {
            return Err(CoreError::InvalidInput(
                "局域网端口需在 1024 - 65535 之间".to_string(),
            ));
        }
        settings.port = port;
    }
    if let Some(name) = req.device_name {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            settings.device_name = trimmed.to_string();
        }
    }
    if req.rotate_token {
        settings.token = generate_bearer_token();
    }

    // 持久化新配置
    let db = state.db.clone();
    let settings_to_save = settings.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        save_lan_settings(&conn, &settings_to_save)
    })
    .await??;

    state.lan.set_settings(settings.clone());

    // 按需动态启停或重建局域网监听端口
    if !settings.enabled {
        state.lan.stop();
        info!("局域网访问已关闭");
    } else if !prev_enabled || prev_port != settings.port || !state.lan.status_response().running {
        start_lan_listener(Arc::clone(&state), settings.port).await?;
    }

    Ok(Json(state.lan.status_response()))
}

pub async fn list_sync_clients_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<SyncClientItem>>> {
    let db = state.db.clone();
    let list = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        list_sync_clients(&conn)
    })
    .await??;
    Ok(Json(list))
}

/// 供手机/平板配对验证 Token 并登记设备名称（经局域网 Bearer Token 中间件鉴权后到达）。
pub async fn verify_pair_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<PairVerifyRequest>,
) -> CoreResult<Json<PairVerifyResponse>> {
    if req.client_id.trim().is_empty() {
        return Err(CoreError::InvalidInput("client_id 不能为空".to_string()));
    }
    let db = state.db.clone();
    let cid = req.client_id.clone();
    let dname = if req.device_name.trim().is_empty() {
        "Mihon Client".to_string()
    } else {
        req.device_name.clone()
    };

    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        upsert_sync_client(&conn, &cid, &dname, None)
    })
    .await??;

    Ok(Json(PairVerifyResponse {
        paired: true,
        service: "mienna",
        version: env!("CARGO_PKG_VERSION"),
        device_name: state.lan.settings().device_name,
    }))
}

/// 脱敏局域网健康检查：不泄露本机数据库物理路径。
pub async fn lan_health_handler(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "service": "mienna",
        "version": env!("CARGO_PKG_VERSION"),
        "device_name": state.lan.settings().device_name,
        "auth_required": true
    }))
}

/// 局域网安全中间件：
/// 1. 仅允许内网 / 私网 / 回环客户端 IP；
/// 2. 强制校验 `Authorization: Bearer <token>` 或 `?token=<token>`（常量时间比对）。
pub async fn lan_auth_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    if let Some(ConnectInfo(remote)) = req.extensions().get::<ConnectInfo<SocketAddr>>() {
        if !is_private_or_loopback_ip(remote.ip()) {
            warn!(ip = %remote.ip(), "拒绝非内网 IP 访问局域网接口");
            return (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "forbidden_network",
                    "message": "仅允许局域网/内网设备访问"
                })),
            )
                .into_response();
        }
    }

    // 放行 CORS 预检与脱敏健康探测
    if req.method() == axum::http::Method::OPTIONS || req.uri().path() == "/api/v1/health" {
        return next.run(req).await;
    }

    let expected = state.lan.current_token();
    let provided_header = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim);

    let provided_query = req.uri().query().and_then(|q| {
        q.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            (k == "token").then_some(v)
        })
    });

    let authorized = provided_header
        .map(|t| verify_token_ct(t, &expected))
        .unwrap_or(false)
        || provided_query
            .map(|t| verify_token_ct(t, &expected))
            .unwrap_or(false);

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({
                "error": "unauthorized",
                "message": "缺少或无效的局域网配对 Bearer Token"
            })),
        )
            .into_response();
    }

    next.run(req).await
}

/// 动态绑定 `0.0.0.0:<port>` 并运行带鉴权的局域网 HTTP 服务。
pub async fn start_lan_listener(state: Arc<AppState>, port: u16) -> CoreResult<SocketAddr> {
    // 先关闭旧的局域网监听（释放端口）
    state.lan.stop();

    let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), port);
    let listener = match TcpListener::bind(bind_addr).await {
        Ok(l) => l,
        Err(err) => {
            let msg = format!("绑定局域网端口 {port} 失败: {err}");
            state.lan.set_error(msg.clone());
            return Err(CoreError::InvalidInput(msg));
        }
    };
    let local_addr = listener.local_addr()?;

    let lan_router = build_lan_router(Arc::clone(&state));
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    state.lan.set_running(local_addr.port(), shutdown_tx);

    tokio::spawn(async move {
        let server = axum::serve(
            listener,
            lan_router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });

        if let Err(err) = server.await {
            tracing::error!(error = %err, "局域网 Axum HTTP 服务异常退出");
        }
    });

    info!(
        lan_ip = %lan::detect_primary_lan_ip(),
        port = local_addr.port(),
        "局域网安全访问服务已启动"
    );

    Ok(local_addr)
}
