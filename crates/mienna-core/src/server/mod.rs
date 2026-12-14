pub mod health;

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Instant,
};

use axum::{
    http::{header, HeaderValue, Method},
    routing::get,
    Router,
};
use tokio::{net::TcpListener, sync::oneshot};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    trace::TraceLayer,
};
use tracing::info;

use crate::{db::Database, error::CoreResult};

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub started_at: Instant,
    pub api_base_url: String,
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub host: IpAddr,
    pub port: u16,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
        }
    }
}

pub struct ServerHandle {
    addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl ServerHandle {
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn base_url(&self) -> String {
        format!("http://{}:{}", self.addr.ip(), self.addr.port())
    }

    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn is_allowed_local_origin(origin: &HeaderValue) -> bool {
    let Ok(s) = origin.to_str() else {
        return false;
    };
    s.starts_with("http://localhost:")
        || s == "http://localhost"
        || s.starts_with("http://127.0.0.1:")
        || s == "http://127.0.0.1"
        || s == "http://tauri.localhost"
        || s == "https://tauri.localhost"
        || s == "tauri://localhost"
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            is_allowed_local_origin(origin)
        }))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers([header::CONTENT_TYPE, header::AUTHORIZATION, header::ACCEPT]);

    let api_v1 = Router::new().route("/health", get(health::health_handler));

    Router::new()
        .nest("/api/v1", api_v1)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// 绑定并异步启动内嵌 Axum HTTP 服务，默认只监听本机环回地址。
pub async fn start_server(db: Database, config: ServerConfig) -> CoreResult<ServerHandle> {
    let bind_addr = SocketAddr::new(config.host, config.port);
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let base_url = format!("http://{}:{}", local_addr.ip(), local_addr.port());

    let state = Arc::new(AppState {
        db,
        started_at: Instant::now(),
        api_base_url: base_url.clone(),
    });
    let app = build_router(state);

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });

        if let Err(err) = server.await {
            tracing::error!(error = %err, "内嵌 Axum HTTP 服务异常退出");
        }
    });

    info!(api_base_url = %base_url, "内嵌 Axum HTTP 服务已启动");

    Ok(ServerHandle {
        addr: local_addr,
        shutdown_tx: Some(shutdown_tx),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use tempfile::tempdir;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_endpoint_returns_ok_and_wal_metadata() {
        let dir = tempdir().expect("create tempdir");
        let db = Database::open(dir.path().join("test.db")).expect("open db");

        let state = Arc::new(AppState {
            db,
            started_at: Instant::now(),
            api_base_url: "http://127.0.0.1:0".to_string(),
        });
        let app = build_router(state);

        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .header("Origin", "http://localhost:1420")
                    .body(Body::empty())
                    .expect("build request"),
            )
            .await
            .expect("call service");

        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("http://localhost:1420")
        );

        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&bytes).expect("parse json");

        assert_eq!(json["status"], "ok");
        assert_eq!(json["service"], "mienna-pc");
        assert_eq!(json["database"]["connected"], true);
        assert_eq!(json["database"]["journal_mode"], "wal");
        assert_eq!(json["database"]["foreign_keys"], true);
        assert_eq!(json["database"]["schema_version"], 1);
    }

    #[tokio::test]
    async fn server_binds_loopback_and_shuts_down_cleanly() {
        let dir = tempdir().expect("create tempdir");
        let db = Database::open(dir.path().join("tcp.db")).expect("open db");

        let mut handle = start_server(db, ServerConfig::default())
            .await
            .expect("start server");
        assert!(handle.port() > 0);
        assert!(handle.base_url().starts_with("http://127.0.0.1:"));

        // 验证 TCP 端口可连且返回 HTTP 200
        let mut stream = tokio::net::TcpStream::connect(handle.addr())
            .await
            .expect("connect to local axum server");
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        stream
            .write_all(b"GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
            .await
            .expect("write http request");
        let mut buf = String::new();
        stream
            .read_to_string(&mut buf)
            .await
            .expect("read http response");
        assert!(buf.starts_with("HTTP/1.1 200 OK"));
        assert!(buf.contains("\"journal_mode\":\"wal\""));

        handle.shutdown();
    }
}
