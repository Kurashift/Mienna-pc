pub mod health;
pub mod library;
pub mod ops;
pub mod organize;
pub mod random;
pub mod reader;
pub mod roots;

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Instant,
};

use axum::{
    http::{header, HeaderValue, Method},
    routing::{delete, get, patch, post},
    Router,
};
use tokio::{net::TcpListener, sync::oneshot};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    trace::TraceLayer,
};
use tracing::info;

use crate::{
    archive::cache::{ArchiveMemoryCache, ThumbnailCache},
    db::Database,
    error::CoreResult,
    scanner::{watcher::LibraryWatcher, ScanCoordinator},
};

pub struct AppState {
    pub db: Database,
    pub started_at: Instant,
    pub api_base_url: String,
    pub archive_cache: ArchiveMemoryCache,
    pub thumb_cache: ThumbnailCache,
    pub scanner: ScanCoordinator,
    pub watcher: LibraryWatcher,
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub host: IpAddr,
    pub port: u16,
    pub cache_dir: Option<PathBuf>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            cache_dir: None,
        }
    }
}

pub struct ServerHandle {
    addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
    state: Arc<AppState>,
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

    pub fn state(&self) -> Arc<AppState> {
        Arc::clone(&self.state)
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

    let api_v1 = Router::new()
        .route("/health", get(health::health_handler))
        // 根目录管理与扫描
        .route(
            "/roots",
            get(roots::list_roots_handler).post(roots::create_root_handler),
        )
        .route(
            "/roots/{id}",
            patch(roots::update_root_handler).delete(roots::delete_root_handler),
        )
        .route("/roots/scan", post(roots::trigger_scan_handler))
        .route("/scan/status", get(roots::scan_status_handler))
        // 书库视图与作品/篇目查询
        .route("/works", get(library::list_works_handler))
        .route(
            "/works/{id}",
            get(library::get_work_detail_handler).patch(library::patch_work_handler),
        )
        .route("/works/{id}/chapters", get(library::list_work_chapters_handler))
        .route("/chapters", get(library::list_chapters_handler))
        .route("/authors", get(library::list_authors_handler))
        .route("/history", get(library::list_history_handler))
        .route("/tree", get(library::browse_tree_handler))
        // 阅读器页面流、进度与封面
        .route("/chapters/{id}/pages", get(reader::get_chapter_pages_handler))
        .route(
            "/chapters/{id}/pages/{index}",
            get(reader::get_chapter_page_image_handler),
        )
        .route("/chapters/{id}/progress", post(reader::update_progress_handler))
        .route("/chapters/{id}/cover", post(reader::set_cover_handler))
        .route("/covers/{work_id}", get(reader::get_work_cover_handler))
        .route("/covers/works/{work_id}", get(reader::get_work_cover_handler))
        .route(
            "/covers/chapters/{chapter_id}",
            get(reader::get_chapter_cover_handler),
        )
        // 随机「看缘分」
        .route("/random/pick", post(random::pick_random_handler))
        // P2: 标签、合集、篇目译名、元数据重解析与译名互通
        .route("/tags", get(organize::list_tags_handler))
        .route("/works/{id}/tags", post(organize::add_work_tag_handler))
        .route(
            "/works/{id}/tags/{tag_id}",
            delete(organize::remove_work_tag_handler),
        )
        .route(
            "/works/{id}/reparse-metadata",
            post(organize::reparse_work_metadata_handler),
        )
        .route("/chapters/{id}", patch(organize::patch_chapter_handler))
        .route(
            "/collections",
            get(organize::list_collections_handler).post(organize::create_collection_handler),
        )
        .route(
            "/collections/{id}",
            patch(organize::update_collection_handler).delete(organize::delete_collection_handler),
        )
        .route(
            "/collections/{id}/items",
            post(organize::add_collection_item_handler),
        )
        .route(
            "/collections/{id}/items/{work_id}",
            delete(organize::remove_collection_item_handler),
        )
        .route(
            "/translations/export",
            get(organize::export_translations_handler),
        )
        .route(
            "/translations/import",
            post(organize::import_translations_handler),
        )
        // P2: 事务化本地库文件管理
        .route("/ops/import", post(ops::import_paths_handler))
        .route(
            "/ops/chapters/{id}/pack-cbz",
            post(ops::pack_chapter_cbz_handler),
        )
        .route("/ops/chapters/move", post(ops::move_chapters_handler))
        .route("/ops/works/{id}/rename", post(ops::rename_work_handler))
        .route(
            "/ops/chapters/{id}/rename",
            post(ops::rename_chapter_handler),
        )
        .route("/ops/duplicates", get(ops::find_duplicates_handler))
        .route("/ops/duplicates/merge", post(ops::merge_duplicates_handler))
        .route("/ops/journal", get(ops::list_journal_handler));

    Router::new()
        .nest("/api/v1", api_v1)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

fn default_cache_dir_for_db(db: &Database) -> PathBuf {
    db.path()
        .parent()
        .map(|p| p.join("cache"))
        .unwrap_or_else(|| PathBuf::from("cache"))
}

/// 绑定并异步启动内嵌 Axum HTTP 服务，默认只监听本机环回地址。
pub async fn start_server(db: Database, config: ServerConfig) -> CoreResult<ServerHandle> {
    let bind_addr = SocketAddr::new(config.host, config.port);
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let base_url = format!("http://{}:{}", local_addr.ip(), local_addr.port());

    if let Ok(conn) = db.get_conn() {
        let _ = crate::library_ops::recover_pending_journals(&conn);
    }

    let cache_dir = config
        .cache_dir
        .unwrap_or_else(|| default_cache_dir_for_db(&db));
    let thumb_cache = ThumbnailCache::new(&cache_dir)?;
    let scanner = ScanCoordinator::new();
    let watcher = LibraryWatcher::start(db.clone(), scanner.clone());

    let state = Arc::new(AppState {
        db,
        started_at: Instant::now(),
        api_base_url: base_url.clone(),
        archive_cache: ArchiveMemoryCache::with_default_budget(),
        thumb_cache,
        scanner,
        watcher,
    });
    let app = build_router(Arc::clone(&state));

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
        state,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use http_body_util::BodyExt;
    use image::{ImageBuffer, Rgb};
    use std::io::Write;
    use tempfile::tempdir;
    use tower::ServiceExt;

    fn make_test_state(dir: &std::path::Path) -> Arc<AppState> {
        let db = Database::open(dir.join("test.db")).expect("open db");
        let thumb_cache = ThumbnailCache::new(dir.join("cache")).expect("thumb cache");
        let scanner = ScanCoordinator::new();
        let watcher = LibraryWatcher::start(db.clone(), scanner.clone());
        Arc::new(AppState {
            db,
            started_at: Instant::now(),
            api_base_url: "http://127.0.0.1:0".to_string(),
            archive_cache: ArchiveMemoryCache::with_default_budget(),
            thumb_cache,
            scanner,
            watcher,
        })
    }

    fn make_png(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(w, h, Rgb(rgb));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png).unwrap();
        cursor.into_inner()
    }

    #[tokio::test]
    async fn health_endpoint_returns_ok_and_wal_metadata() {
        let dir = tempdir().expect("create tempdir");
        let app = build_router(make_test_state(dir.path()));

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
    async fn end_to_end_root_scan_works_pages_progress_and_random_api() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        std::fs::create_dir_all(&lib).unwrap();

        // 创建一个包含 1 张竖图 + 1 张横图的 CBZ
        let cbz_path = lib.join("Comic1.cbz");
        {
            let file = std::fs::File::create(&cbz_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("01.png", opts).unwrap();
            zip.write_all(&make_png(600, 900, [20, 40, 80])).unwrap();
            zip.start_file("02.png", opts).unwrap();
            zip.write_all(&make_png(1400, 900, [80, 40, 20])).unwrap();
            zip.finish().unwrap();
        }

        let state = make_test_state(dir.path());
        let app = build_router(Arc::clone(&state));

        // 1. 添加根目录并立即扫描
        let create_body = serde_json::json!({
            "path": lib.display().to_string(),
            "name": "测试库",
            "watch_enabled": false,
            "scan_immediately": true
        })
        .to_string();
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/roots")
                    .header("content-type", "application/json")
                    .body(Body::from(create_body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);

        // 2. 查询书架列表 + 计数同源
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/works")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let works_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(works_json["total"], 1);
        assert_eq!(works_json["counts"]["unread"], 1);
        let chapter_id = works_json["items"][0]["first_chapter_id"].as_i64().unwrap();
        let work_id = works_json["items"][0]["id"].as_i64().unwrap();

        // 3. 探测页面列表（校验竖图/横图识别）
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/chapters/{chapter_id}/pages"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let pages_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(pages_json["pages"].as_array().unwrap().len(), 2);
        assert_eq!(pages_json["pages"][0]["is_landscape"], false);
        assert_eq!(pages_json["pages"][1]["is_landscape"], true);

        // 4. 拉取封面缩略图（应返回 WebP）
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/covers/{work_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        assert_eq!(resp.headers()["content-type"], "image/webp");

        // 5. 回写阅读进度并确认状态切换为已读
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/chapters/{chapter_id}/progress"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"read_page": 1}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let prog_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(prog_json["is_read"], true);

        // 6. 随机看缘分接口应抽中该书
        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/random/pick")
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let rand_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(rand_json["chapter_id"], chapter_id);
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
