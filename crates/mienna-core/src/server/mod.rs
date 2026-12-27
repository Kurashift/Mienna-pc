pub mod health;
pub mod lan;
pub mod library;
pub mod ops;
pub mod organize;
pub mod personal_lists;
pub mod random;
pub mod reader;
pub mod roots;
pub mod sync;
pub mod updater;

use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Instant,
};

use axum::{
    extract::DefaultBodyLimit,
    http::{header, HeaderValue, Method},
    middleware,
    routing::{delete, get, patch, post, put},
    Router,
};
use tokio::{net::TcpListener, sync::oneshot};
use tower_http::{
    cors::{AllowOrigin, Any, CorsLayer},
    trace::TraceLayer,
};
use tracing::{info, warn};

use crate::{
    archive::cache::{ArchiveMemoryCache, ThumbnailCache},
    db::Database,
    error::CoreResult,
    lan::{load_or_init_lan_settings, LanRuntime},
    scanner::{watcher::LibraryWatcher, ScanCoordinator},
    sync::{relay::load_relay_config, scheduler::SyncScheduler},
    updater::{load_updater_prefs, UpdaterRuntime},
};

pub struct AppState {
    pub db: Database,
    pub started_at: Instant,
    pub api_base_url: String,
    pub archive_cache: ArchiveMemoryCache,
    pub thumb_cache: ThumbnailCache,
    pub scanner: ScanCoordinator,
    pub watcher: LibraryWatcher,
    pub lan: Arc<LanRuntime>,
    pub sync: Arc<SyncScheduler>,
    pub updater: Arc<UpdaterRuntime>,
    pub cover_undo: reader::CoverUndoStore,
    pub folder_move_undo: crate::library_ops::FolderMoveUndoStore,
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
        self.state.sync.stop();
        self.state.lan.stop();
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

/// 识别会影响跨端同步数据的写操作路径：成功返回 2xx 后自动标记 dirty 并触发 8 秒防抖推送。
fn is_syncable_mutation_path(path: &str) -> bool {
    path.starts_with("/api/v1/works/")
        || path.starts_with("/api/v1/folders/")
        || path.starts_with("/api/v1/chapters/")
        || path.starts_with("/api/v1/personal-lists")
        || path.starts_with("/api/v1/collections")
        || path.starts_with("/api/v1/history/")
        || path.starts_with("/api/v1/translations/import")
        || path.starts_with("/api/v1/translations/display-mode")
        || path.starts_with("/api/v1/backup/tachibk/import")
        || path == "/api/v1/random"
        || path.starts_with("/api/v1/random/")
}

async fn mark_sync_dirty_middleware(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let is_write = matches!(
        *req.method(),
        Method::POST | Method::PATCH | Method::PUT | Method::DELETE
    );
    let path = req.uri().path().to_string();
    let resp = next.run(req).await;
    if is_write && resp.status().is_success() && is_syncable_mutation_path(&path) {
        state.sync.mark_dirty();
    }
    resp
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

/// 本机桌面与局域网/手机 Mihon 共享的核心阅读、书库与双向同步路由（API 单一事实来源）。
fn shared_library_and_sync_routes() -> Router<Arc<AppState>> {
    Router::new()
        // 书库浏览、同源筛选、标记与标签/合集查看
        .route("/works", get(library::list_works_handler))
        .route("/works/batch", post(library::batch_works_handler))
        .route("/works/hidden", get(library::list_hidden_works_handler))
        .route(
            "/works/{id}",
            get(library::get_work_detail_handler).patch(library::patch_work_handler),
        )
        .route("/works/{id}/chapters", get(library::list_work_chapters_handler))
        .route(
            "/works/{id}/chapters/reorder",
            put(library::reorder_work_chapters_handler)
                .delete(library::reset_work_chapter_order_handler),
        )
        .route(
            "/works/{id}/cover/upload",
            post(reader::upload_work_cover_handler).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/works/{id}/cover/from-chapter",
            post(reader::set_work_cover_from_chapter_handler),
        )
        .route(
            "/works/{id}/cover/restore",
            post(reader::restore_work_cover_handler),
        )
        .route("/works/{id}/cover", delete(reader::reset_work_cover_handler))
        .route(
            "/works/{id}/read-state",
            post(library::set_work_read_state_handler),
        )
        .route(
            "/works/{id}/good-doujin",
            post(library::set_work_good_doujin_handler),
        )
        .route("/works/{id}/flag", post(library::set_work_flag_handler))
        .route("/works/{id}/hide", post(library::set_work_hidden_handler))
        .route("/chapters", get(library::list_chapters_handler))
        .route("/chapters/batch", post(library::batch_chapters_handler))
        .route(
            "/chapters/restore-snapshot",
            post(library::restore_chapters_snapshot_handler),
        )
        .route(
            "/chapters/{id}",
            get(reader::get_chapter_handler).patch(organize::patch_chapter_handler),
        )
        .route("/folders/{id}", patch(library::patch_folder_handler))
        .route("/folders/{id}/batch", post(library::batch_folder_handler))
        .route(
            "/folders/{id}/chapters/reorder",
            put(library::reorder_folder_chapters_handler),
        )
        .route(
            "/folders/{id}/cover/upload",
            post(reader::upload_folder_cover_handler)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/folders/{id}/cover/from-chapter",
            post(reader::set_folder_cover_from_chapter_handler),
        )
        .route(
            "/folders/{id}/cover/restore",
            post(reader::restore_folder_cover_handler),
        )
        .route(
            "/folders/{id}/cover",
            delete(reader::reset_folder_cover_handler),
        )
        .route(
            "/chapters/{id}/good-doujin",
            post(library::set_chapter_good_doujin_handler),
        )
        .route(
            "/chapters/{id}/flag",
            post(library::set_chapter_flag_handler),
        )
        .route("/authors", get(library::list_authors_handler))
        .route("/history", get(library::list_history_handler))
        .route(
            "/history/unified",
            get(personal_lists::list_unified_history_handler),
        )
        .route(
            "/history/overview",
            get(personal_lists::get_reading_overview_handler),
        )
        .route("/history/hide", post(personal_lists::hide_history_handler))
        .route("/history/unhide", post(personal_lists::unhide_history_handler))
        .route("/history/clear", post(personal_lists::clear_history_handler))
        .route(
            "/personal-lists",
            get(personal_lists::list_personal_lists_handler)
                .post(personal_lists::create_personal_list_handler),
        )
        .route(
            "/personal-lists/reorder",
            post(personal_lists::reorder_personal_lists_handler),
        )
        .route(
            "/personal-lists/{id}",
            patch(personal_lists::update_personal_list_handler)
                .delete(personal_lists::delete_personal_list_handler),
        )
        .route(
            "/personal-lists/items",
            get(personal_lists::list_personal_list_items_handler),
        )
        .route(
            "/personal-lists/items/remove",
            post(personal_lists::batch_remove_personal_list_items_handler),
        )
        .route(
            "/personal-lists/items/restore",
            post(personal_lists::batch_restore_personal_list_items_handler),
        )
        .route(
            "/personal-lists/items/move",
            post(personal_lists::move_personal_list_items_handler),
        )
        .route(
            "/personal-lists/items/{id}",
            patch(personal_lists::update_personal_list_item_note_handler)
                .delete(personal_lists::delete_personal_list_item_handler),
        )
        .route(
            "/works/{id}/personal-lists",
            get(personal_lists::get_work_personal_lists_handler)
                .post(personal_lists::set_work_personal_lists_handler),
        )
        .route(
            "/chapters/{id}/personal-lists",
            get(personal_lists::get_chapter_personal_lists_handler)
                .post(personal_lists::set_chapter_personal_lists_handler),
        )
        .route(
            "/good-doujins",
            get(personal_lists::list_good_doujins_handler),
        )
        .route(
            "/read-review",
            get(personal_lists::list_read_review_handler),
        )
        .route("/tree", get(library::browse_tree_handler))
        .route("/tags", get(organize::list_tags_handler))
        .route("/collections", get(organize::list_collections_handler))
        // 阅读器页面流（含移动端缩放）、原档直下、打开/进度回写、封面与双随机池
        .route("/chapters/{id}/pages", get(reader::get_chapter_pages_handler))
        .route(
            "/chapters/{id}/pages/{index}",
            get(reader::get_chapter_page_image_handler),
        )
        .route(
            "/chapters/{id}/download",
            get(reader::download_chapter_handler),
        )
        .route("/chapters/{id}/open", post(reader::open_chapter_handler))
        .route("/chapters/{id}/progress", post(reader::update_progress_handler))
        .route(
            "/chapters/{id}/cover",
            post(reader::set_cover_handler).delete(reader::reset_chapter_cover_handler),
        )
        .route(
            "/chapters/{id}/cover/upload",
            post(reader::upload_chapter_cover_handler)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route("/covers/{work_id}", get(reader::get_work_cover_handler))
        .route("/covers/works/{work_id}", get(reader::get_work_cover_handler))
        .route(
            "/covers/chapters/{chapter_id}",
            get(reader::get_chapter_cover_handler),
        )
        .route(
            "/covers/folders/{folder_id}",
            get(reader::get_folder_cover_handler),
        )
        .route("/random/pick", post(random::pick_random_handler))
        // 译名互通、设备配对校验与 P3 增量双向同步
        .route(
            "/translations/export",
            get(organize::export_translations_handler),
        )
        .route(
            "/translations/import",
            post(organize::import_translations_handler)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/translations/display-mode",
            get(organize::get_global_chapter_display_mode_handler)
                .put(organize::update_global_chapter_display_mode_handler),
        )
        .route("/lan/pair/verify", post(lan::verify_pair_handler))
        .route("/sync/changes", get(sync::get_sync_changes_handler))
        .route(
            "/sync/merge",
            post(sync::merge_sync_handler).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route(
            "/sync/covers/{hash}",
            get(sync::get_sync_cover_handler)
                .put(sync::put_sync_cover_handler)
                .layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
}

/// 仅供本机环回（`127.0.0.1`）访问的完整桌面路由（包含根目录配置、磁盘事务与局域网开关管理）。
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

    let api_v1 = shared_library_and_sync_routes()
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
        // 仅本机写操作的标签/合集管理与元数据重解析
        .route("/works/{id}/tags", post(organize::add_work_tag_handler))
        .route(
            "/works/{id}/tags/{tag_id}",
            delete(organize::remove_work_tag_handler),
        )
        .route(
            "/works/{id}/reparse-metadata",
            post(organize::reparse_work_metadata_handler),
        )
        .route(
            "/works/{id}/collections",
            post(organize::set_work_collections_handler),
        )
        .route("/collections", post(organize::create_collection_handler))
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
        // P2: 事务化本地库文件管理
        .route("/ops/import", post(ops::import_paths_handler))
        .route(
            "/ops/chapters/{id}/pack-cbz",
            post(ops::pack_chapter_cbz_handler),
        )
        .route("/ops/chapters/move", post(ops::move_chapters_handler))
        .route("/ops/works/{id}/rename", post(ops::rename_work_handler))
        .route("/ops/works/{id}/trash", post(ops::trash_work_handler))
        .route(
            "/ops/chapters/{id}/rename",
            post(ops::rename_chapter_handler),
        )
        .route("/ops/chapters/{id}/trash", post(ops::trash_chapter_handler))
        .route("/ops/folders/{id}/rename", post(ops::rename_folder_handler))
        .route("/ops/folders/{id}/move", post(ops::move_folder_handler))
        .route("/ops/folders/{id}/trash", post(ops::trash_folder_handler))
        .route(
            "/works/{id}/folders/create-from-chapters",
            post(ops::create_folder_from_chapters_handler),
        )
        .route(
            "/folders/{id}/absorb-chapters",
            post(ops::absorb_chapters_into_folder_handler),
        )
        .route(
            "/folders/{id}/eject-chapters",
            post(ops::eject_chapters_from_folder_handler),
        )
        .route(
            "/ops/folder-move/undo",
            post(ops::undo_folder_move_handler),
        )
        .route(
            "/chapters/{id}/pages/delete",
            post(reader::delete_chapter_pages_handler),
        )
        .route("/ops/duplicates", get(ops::find_duplicates_handler))
        .route("/ops/duplicates/merge", post(ops::merge_duplicates_handler))
        .route(
            "/ops/covers/materialize",
            post(reader::materialize_work_covers_handler),
        )
        .route("/ops/journal", get(ops::list_journal_handler))
        .route("/ops/reveal", post(ops::reveal_path_handler))
        // P3: 局域网安全访问管理（仅本机环回可开关和轮换 Token）
        .route(
            "/lan/settings",
            get(lan::get_lan_status_handler).patch(lan::update_lan_settings_handler),
        )
        .route("/lan/firewall", get(lan::get_lan_firewall_handler))
        .route("/lan/firewall/allow", post(lan::allow_lan_firewall_handler))
        .route("/lan/qr", get(lan::render_qr_handler))
        // 对称同步阶段 A：Mihon .tachibk 通用备份与离线错峰中转（共享目录 / WebDAV）
        .route(
            "/backup/tachibk/import",
            post(sync::import_tachibk_handler).layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route("/backup/tachibk/export", get(sync::export_tachibk_handler))
        .route(
            "/sync/relay/config",
            get(sync::get_relay_config_handler).put(sync::update_relay_config_handler),
        )
        .route("/sync/relay/run", post(sync::run_relay_sync_handler))
        .route("/sync/relay/cancel", post(sync::cancel_relay_sync_handler))
        .route("/sync/relay/status", get(sync::get_relay_status_handler))
        .route("/sync/relay/check", post(sync::check_relay_sync_handler))
        .route(
            "/sync/relay/devices",
            get(sync::list_cloud_room_devices_handler),
        )
        .route(
            "/sync/relay/devices/{filename}",
            delete(sync::delete_cloud_room_device_handler),
        )
        .route(
            "/sync/snapshots",
            get(sync::list_safety_snapshots_handler),
        )
        .route(
            "/sync/snapshots/{filename}/restore",
            post(sync::restore_safety_snapshot_handler),
        )
        // 对称同步阶段 C：精选单篇双向文件推拉
        .route(
            "/transfer/pull-from-peer",
            post(sync::pull_chapter_from_peer_handler),
        )
        .route(
            "/transfer/push-to-peer",
            post(sync::push_chapter_to_peer_handler),
        )
        .route("/lan/clients", get(lan::list_sync_clients_handler))
        // 端内版本检查与安装包下载（仅本机环回）
        .route("/updater/state", get(updater::get_updater_state_handler))
        .route("/updater/check", post(updater::check_updates_handler))
        .route("/updater/prefs", patch(updater::patch_updater_prefs_handler))
        .route("/updater/download", post(updater::start_download_handler))
        .route(
            "/updater/download/cancel",
            post(updater::cancel_download_handler),
        );

    Router::new()
        .nest("/api/v1", api_v1)
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            mark_sync_dirty_middleware,
        ))
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

/// 仅供局域网开启时绑定（`0.0.0.0:<lan_port>`）的安全路由器：
/// 强制校验私网 IP 与 Bearer Token，屏蔽本机磁盘运维与局域网配置修改接口。
pub fn build_lan_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::OPTIONS,
        ])
        .allow_headers([header::CONTENT_TYPE, header::AUTHORIZATION, header::ACCEPT]);

    let api_v1 = shared_library_and_sync_routes()
        .route("/health", get(lan::lan_health_handler))
        .route("/roots", get(roots::list_roots_handler));

    Router::new()
        .nest("/api/v1", api_v1)
        .layer(middleware::from_fn_with_state(
            Arc::clone(&state),
            lan::lan_auth_middleware,
        ))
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

/// 绑定并异步启动内嵌 Axum HTTP 服务（默认只监听本机环回；若已开启局域网则按配置自动拉起局域网监听）。
pub async fn start_server(db: Database, config: ServerConfig) -> CoreResult<ServerHandle> {
    let bind_addr = SocketAddr::new(config.host, config.port);
    let listener = TcpListener::bind(bind_addr).await?;
    let local_addr = listener.local_addr()?;
    let base_url = format!("http://{}:{}", local_addr.ip(), local_addr.port());

    let (lan_settings, relay_cfg, updater_prefs) = {
        let conn = db.get_conn()?;
        let _ = crate::library_ops::recover_pending_journals(&conn);
        (
            load_or_init_lan_settings(&conn)?,
            load_relay_config(&conn)?,
            load_updater_prefs(&conn)?,
        )
    };
    let lan_auto_start = lan_settings.enabled;
    let lan_port = lan_settings.port;

    let cache_dir = config
        .cache_dir
        .unwrap_or_else(|| default_cache_dir_for_db(&db));
    let updates_dir = db
        .path()
        .parent()
        .map(|p| p.join("updates"))
        .unwrap_or_else(|| cache_dir.join("updates"));
    let thumb_cache = ThumbnailCache::new(&cache_dir)?;
    let scanner = ScanCoordinator::new();
    let watcher = LibraryWatcher::start(db.clone(), scanner.clone());
    let lan_runtime = Arc::new(LanRuntime::new(lan_settings));
    let sync_scheduler = SyncScheduler::new(db.clone(), thumb_cache.clone(), &relay_cfg);
    sync_scheduler.spawn_background_worker();
    let updater_runtime = Arc::new(UpdaterRuntime::new(updates_dir, updater_prefs));

    let state = Arc::new(AppState {
        db,
        started_at: Instant::now(),
        api_base_url: base_url.clone(),
        archive_cache: ArchiveMemoryCache::with_default_budget(),
        thumb_cache,
        scanner,
        watcher,
        lan: lan_runtime,
        sync: sync_scheduler,
        updater: updater_runtime,
        cover_undo: reader::CoverUndoStore::new(),
        folder_move_undo: crate::library_ops::FolderMoveUndoStore::new(),
    });
    let app = build_router(Arc::clone(&state));

    // 启动后后台静默幂等补齐尚未落盘目录 cover.jpg 的存量自定义主封面（不阻塞启动、零 UI 负担）
    let bg_cover_state = Arc::clone(&state);
    tokio::task::spawn_blocking(move || {
        match reader::materialize_pending_work_covers(&bg_cover_state) {
            Ok(report) if report.written > 0 || report.failed > 0 => {
                info!(
                    total = report.total_custom_works,
                    written = report.written,
                    already_synced = report.already_synced,
                    skipped_no_dir = report.skipped_no_dir,
                    failed = report.failed,
                    "后台已静默同步作品目录 cover.jpg"
                );
            }
            Ok(_) => {}
            Err(err) => {
                warn!(error = %err, "后台静默同步作品目录 cover.jpg 失败");
            }
        }
    });

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });

        if let Err(err) = server.await {
            tracing::error!(error = %err, "内嵌 Axum HTTP 服务异常退出");
        }
    });

    if lan_auto_start {
        if let Err(err) = lan::start_lan_listener(Arc::clone(&state), lan_port).await {
            warn!(error = %err, "自动恢复局域网监听失败");
        }
    }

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
        let (lan_settings, relay_cfg, updater_prefs) = {
            let conn = db.get_conn().expect("conn");
            (
                load_or_init_lan_settings(&conn).expect("lan settings"),
                load_relay_config(&conn).expect("relay cfg"),
                load_updater_prefs(&conn).expect("updater prefs"),
            )
        };
        let thumb_cache = ThumbnailCache::new(dir.join("cache")).expect("thumb cache");
        let scanner = ScanCoordinator::new();
        let watcher = LibraryWatcher::start(db.clone(), scanner.clone());
        let sync_scheduler = SyncScheduler::new(db.clone(), thumb_cache.clone(), &relay_cfg);
        Arc::new(AppState {
            db,
            started_at: Instant::now(),
            api_base_url: "http://127.0.0.1:0".to_string(),
            archive_cache: ArchiveMemoryCache::with_default_budget(),
            thumb_cache,
            scanner,
            watcher,
            lan: Arc::new(LanRuntime::new(lan_settings)),
            sync: sync_scheduler,
            updater: Arc::new(UpdaterRuntime::new(dir.join("updates"), updater_prefs)),
            cover_undo: reader::CoverUndoStore::new(),
            folder_move_undo: crate::library_ops::FolderMoveUndoStore::new(),
        })
    }

    fn make_png(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(w, h, Rgb(rgb));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png).unwrap();
        cursor.into_inner()
    }

    fn make_cbz(path: &std::path::Path, pages: &[(&str, [u8; 3])]) {
        let file = std::fs::File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (entry_name, rgb) in pages {
            zip.start_file(*entry_name, opts).unwrap();
            zip.write_all(&make_png(400, 600, *rgb)).unwrap();
        }
        zip.finish().unwrap();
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
        assert_eq!(json["service"], "mienna");
        assert_eq!(json["database"]["connected"], true);
        assert_eq!(json["database"]["journal_mode"], "wal");
        assert_eq!(json["database"]["foreign_keys"], true);
        assert_eq!(json["database"]["schema_version"], 11);
    }

    #[tokio::test]
    async fn lan_router_enforces_bearer_token_and_serves_scaled_mobile_stream() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        std::fs::create_dir_all(&lib).unwrap();

        let cbz_path = lib.join("MobileComic.cbz");
        {
            let file = std::fs::File::create(&cbz_path).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("01.png", opts).unwrap();
            zip.write_all(&make_png(1600, 2400, [40, 80, 120])).unwrap();
            zip.finish().unwrap();
        }

        let state = make_test_state(dir.path());
        let local_app = build_router(Arc::clone(&state));
        let lan_app = build_lan_router(Arc::clone(&state));
        let token = state.lan.current_token();

        // 通过本机环回建库扫描
        let create_body = serde_json::json!({
            "path": lib.display().to_string(),
            "name": "MobileLib",
            "watch_enabled": false,
            "scan_immediately": true
        })
        .to_string();
        let r = local_app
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
        assert_eq!(r.status(), axum::http::StatusCode::OK);

        // 1. 局域网无 Token 访问作品列表 → 401
        let unauth = lan_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/works")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), axum::http::StatusCode::UNAUTHORIZED);

        // 2. 携带 Bearer Token 访问作品列表 → 200
        let auth_works = lan_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/works")
                    .header("Authorization", format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(auth_works.status(), axum::http::StatusCode::OK);
        let bytes = auth_works.into_body().collect().await.unwrap().to_bytes();
        let works_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let ch_id = works_json["items"][0]["first_chapter_id"].as_i64().unwrap();

        // 3. 携带 ?token=... 请求移动端自适应缩放 WebP 流（max_width=400）→ 200 且宽高已等比缩小
        let scaled_resp = lan_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/api/v1/chapters/{ch_id}/pages/0?max_width=400&format=webp&token={token}"
                    ))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(scaled_resp.status(), axum::http::StatusCode::OK);
        assert_eq!(scaled_resp.headers()["content-type"], "image/webp");
        let img_bytes = scaled_resp.into_body().collect().await.unwrap().to_bytes();
        let dim = imagesize::blob_size(&img_bytes).expect("probe scaled webp");
        assert_eq!(dim.width, 400);
        assert_eq!(dim.height, 600);

        // 4. 局域网脱敏健康检查不泄露本地数据库路径
        let lan_health = lan_app
            .oneshot(
                Request::builder()
                    .uri("/api/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(lan_health.status(), axum::http::StatusCode::OK);
        let h_bytes = lan_health.into_body().collect().await.unwrap().to_bytes();
        let h_json: serde_json::Value = serde_json::from_slice(&h_bytes).unwrap();
        assert_eq!(h_json["auth_required"], true);
        assert!(h_json.get("database").is_none());
    }

    #[tokio::test]
    async fn end_to_end_root_scan_works_pages_progress_and_random_api() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        std::fs::create_dir_all(&lib).unwrap();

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
        assert_eq!(works_json["counts"]["remaining"], 1);
        let chapter_id = works_json["items"][0]["first_chapter_id"].as_i64().unwrap();
        let work_id = works_json["items"][0]["id"].as_i64().unwrap();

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

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/chapters/{chapter_id}/progress"))
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"read_page": 1, "completed": true}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let prog_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(prog_json["is_read"], true);
        assert!(prog_json["marked_read_at"].is_i64());

        // 全部已读后，默认 All 筛选随机绝不再把已读本混入，返回 404 提示已读完
        let resp = app
            .clone()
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
        assert_eq!(resp.status(), axum::http::StatusCode::NOT_FOUND);

        // 显式切至 Finished 筛选随机，才可抽中已读本回顾
        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/random/pick")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"status":"finished"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let rand_json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(rand_json["chapter_id"], chapter_id);
        assert_eq!(rand_json["is_read"], true);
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

    #[tokio::test]
    async fn updater_prefs_endpoint_persists_ignore_and_auto_check() {
        let dir = tempdir().expect("create tempdir");
        let state = make_test_state(dir.path());
        let app = build_router(Arc::clone(&state));

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/updater/state")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let initial: serde_json::Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(initial["current_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(initial["auto_check"], true);
        assert!(initial["ignored_version"].is_null());

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri("/api/v1/updater/prefs")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        r#"{"auto_check":false,"ignored_version":"v0.1.5"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let updated: serde_json::Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(updated["auto_check"], false);
        assert_eq!(updated["ignored_version"], "0.1.5");

        // 清空忽略版本
        let resp = app
            .oneshot(
                Request::builder()
                    .method("PATCH")
                    .uri("/api/v1/updater/prefs")
                    .header("content-type", "application/json")
                    .body(Body::from(r#"{"ignored_version":""}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
        let cleared: serde_json::Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert!(cleared["ignored_version"].is_null());
    }

    #[tokio::test]
    async fn set_work_cover_from_chapter_updates_hash_and_pointer() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        let work_dir = lib.join("AuthorA");
        std::fs::create_dir_all(&work_dir).unwrap();

        for (name, rgb) in [("ch01.cbz", [10, 20, 30]), ("ch02.cbz", [200, 100, 50])] {
            let file = std::fs::File::create(work_dir.join(name)).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("01.png", opts).unwrap();
            zip.write_all(&make_png(400, 600, rgb)).unwrap();
            zip.finish().unwrap();
        }

        let state = make_test_state(dir.path());
        let app = build_router(Arc::clone(&state));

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

        let works_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/works")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let works_json: serde_json::Value = serde_json::from_slice(
            &works_resp.into_body().collect().await.unwrap().to_bytes(),
        )
        .unwrap();
        let work_id = works_json["items"][0]["id"].as_i64().unwrap();
        assert!(works_json["items"][0]["first_chapter_id"].as_i64().unwrap() > 0);
        assert!(works_json["items"][0]["resume_chapter_id"].as_i64().unwrap() > 0);

        let detail_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/works/{work_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let detail_json: serde_json::Value = serde_json::from_slice(
            &detail_resp.into_body().collect().await.unwrap().to_bytes(),
        )
        .unwrap();
        let ch2_id = detail_json["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["rel_path"].as_str().unwrap().ends_with("ch02.cbz"))
            .unwrap()["id"]
            .as_i64()
            .unwrap();

        let set_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/works/{work_id}/cover/from-chapter"))
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"chapter_id":{ch2_id}}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(set_resp.status(), axum::http::StatusCode::OK);
        let set_json: serde_json::Value =
            serde_json::from_slice(&set_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let hash = set_json["cover_hash"].as_str().unwrap();
        assert!(!hash.is_empty());
        assert_eq!(set_json["local_cover_written"].as_bool(), Some(true));

        // 确认作品目录下已自动写出标准 JPEG 格式的 cover.jpg
        let local_cover_file = work_dir.join("cover.jpg");
        assert!(local_cover_file.exists());
        let cover_disk_bytes = std::fs::read(&local_cover_file).unwrap();
        assert!(cover_disk_bytes.starts_with(&[0xFF, 0xD8, 0xFF]));

        let conn = state.db.get_conn().unwrap();
        let (db_hash, db_rel, db_page, db_local_path, db_local_mtime): (
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<String>,
            i64,
        ) = conn
            .query_row(
                "SELECT custom_cover_hash, cover_source_chapter_rel, cover_source_page_index, local_cover_path, local_cover_mtime FROM works WHERE id = ?1",
                [work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(db_hash.as_deref(), Some(hash));
        assert!(db_rel.as_deref().unwrap().ends_with("ch02.cbz"));
        assert_eq!(db_page, Some(0));
        assert!(db_local_path.as_deref().unwrap().ends_with("cover.jpg"));
        assert!(db_local_mtime > 0);
        drop(conn);

        // 确认 /api/v1/covers/{work_id} 可正常返回 WebP
        let cover_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/covers/{work_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cover_resp.status(), axum::http::StatusCode::OK);
        let cover_bytes = cover_resp.into_body().collect().await.unwrap().to_bytes();
        assert!(cover_bytes.starts_with(b"RIFF"));

        // 还原默认封面应同时清除目录中的 cover.jpg 并清空 local_cover_path
        let reset_resp = app
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/api/v1/works/{work_id}/cover"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(reset_resp.status(), axum::http::StatusCode::OK);
        assert!(!local_cover_file.exists());
    }

    #[tokio::test]
    async fn materialize_work_covers_writes_legacy_custom_and_skips_loose_archive() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        let work_dir = lib.join("AuthorDir");
        std::fs::create_dir_all(&work_dir).unwrap();

        // 1) 目录形态作品（含 2 篇）
        for (name, rgb) in [("a.cbz", [20, 30, 40]), ("b.cbz", [220, 40, 40])] {
            let file = std::fs::File::create(work_dir.join(name)).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("01.png", opts).unwrap();
            zip.write_all(&make_png(400, 600, rgb)).unwrap();
            zip.finish().unwrap();
        }
        // 2) 根目录裸放的单文件压缩包（无独立目录，绝不拆包）
        {
            let file = std::fs::File::create(lib.join("solo.cbz")).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            zip.start_file("01.png", opts).unwrap();
            zip.write_all(&make_png(400, 600, [40, 200, 80])).unwrap();
            zip.finish().unwrap();
        }

        let state = make_test_state(dir.path());
        let app = build_router(Arc::clone(&state));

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

        // 模拟老版本存量自定义主封面：只存在于 sync_covers 与 DB，磁盘无 cover.jpg（local_cover_mtime = 0）
        let custom_png = make_png(360, 540, [90, 120, 240]);
        let webp = crate::archive::cache::encode_thumbnail_webp(&custom_png, 480, 720).unwrap();
        let hash = crate::sync::store_sync_cover(&state.thumb_cache, &webp).unwrap();
        let now = crate::now_unix_ms();
        {
            let conn = state.db.get_conn().unwrap();
            conn.execute(
                "UPDATE works SET custom_cover_hash = ?1, custom_cover_updated_at = ?2, local_cover_mtime = 0",
                rusqlite::params![&hash, now],
            )
            .unwrap();
        }

        // 第一次一键补写：目录作品写入 cover.jpg，裸单包跳过
        let mat_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/ops/covers/materialize")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(mat_resp.status(), axum::http::StatusCode::OK);
        let mat_json: serde_json::Value =
            serde_json::from_slice(&mat_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(mat_json["total_custom_works"].as_u64(), Some(2));
        assert_eq!(mat_json["written"].as_u64(), Some(1));
        assert_eq!(mat_json["skipped_no_dir"].as_u64(), Some(1));
        assert!(work_dir.join("cover.jpg").exists());
        assert!(!lib.join("cover.jpg").exists());

        // 第二次一键补写：幂等，已一致直接跳过不重复写盘
        let mat_resp2 = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/ops/covers/materialize")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let mat_json2: serde_json::Value =
            serde_json::from_slice(&mat_resp2.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(mat_json2["written"].as_u64(), Some(0));
        assert_eq!(mat_json2["already_synced"].as_u64(), Some(1));
        assert_eq!(mat_json2["skipped_no_dir"].as_u64(), Some(1));

        // 模拟用户在资源管理器手动替换目录中的 cover.jpg（确保 mtime 前进），GET /covers 应自动感知新图
        let dir_work_id: i64 = state
            .db
            .get_conn()
            .unwrap()
            .query_row(
                "SELECT id FROM works WHERE rel_path = 'AuthorDir'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        let external_png = make_png(360, 540, [250, 220, 10]);
        let external_jpg = crate::archive::local_cover::encode_local_cover_jpeg(&external_png).unwrap();
        std::fs::write(work_dir.join("cover.jpg"), &external_jpg).unwrap();

        let cover_resp = app
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/covers/{dir_work_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cover_resp.status(), axum::http::StatusCode::OK);
        let new_hash: Option<String> = state
            .db
            .get_conn()
            .unwrap()
            .query_row(
                "SELECT custom_cover_hash FROM works WHERE id = ?1",
                [dir_work_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_ne!(new_hash.as_deref(), Some(hash.as_str()));
    }

    #[tokio::test]
    async fn sync_merge_accepts_payload_larger_than_axum_default_2mb() {
        let dir = tempdir().unwrap();
        let state = make_test_state(dir.path());
        let lan_app = build_lan_router(Arc::clone(&state));
        let token = state.lan.current_token();

        // 构造大于 Axum 默认 2MB 限制的合法 /sync/merge 请求体（约 2.4MB）
        let pad = "a".repeat(2_400_000);
        let body = format!(
            r#"{{"client_id":"test-large","device_name":"{}","works":[],"chapters":[],"marks":[],"durations":[]}}"#,
            pad
        );
        assert!(body.len() > 2 * 1024 * 1024);

        let resp = lan_app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/sync/merge")
                    .header("authorization", format!("Bearer {token}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), axum::http::StatusCode::OK);
    }

    #[tokio::test]
    async fn cover_undo_work_restores_default_and_previous_custom_cover() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        let work_dir = lib.join("AuthorUndo");
        std::fs::create_dir_all(&work_dir).unwrap();
        make_cbz(&work_dir.join("ch01.cbz"), &[("01.png", [210, 40, 40])]);
        make_cbz(&work_dir.join("ch02.cbz"), &[("01.png", [40, 180, 70])]);

        let state = make_test_state(dir.path());
        let app = build_router(Arc::clone(&state));
        let root_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/roots")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": lib.display().to_string(),
                            "name": "undo",
                            "watch_enabled": false,
                            "scan_immediately": true
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(root_resp.status(), axum::http::StatusCode::OK);

        let works_resp = app
            .clone()
            .oneshot(Request::builder().uri("/api/v1/works").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let works_json: serde_json::Value =
            serde_json::from_slice(&works_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let work_id = works_json["items"][0]["id"].as_i64().unwrap();

        let detail_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/works/{work_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let detail_json: serde_json::Value =
            serde_json::from_slice(&detail_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let chapters = detail_json["chapters"].as_array().unwrap();
        let ch1_id = chapters
            .iter()
            .find(|c| c["rel_path"].as_str().unwrap().ends_with("ch01.cbz"))
            .unwrap()["id"]
            .as_i64()
            .unwrap();
        let ch2_id = chapters
            .iter()
            .find(|c| c["rel_path"].as_str().unwrap().ends_with("ch02.cbz"))
            .unwrap()["id"]
            .as_i64()
            .unwrap();

        // 1) 从默认封面替换成 ch02 后撤销，应清除 cover.jpg 并恢复 custom_cover_hash=NULL，同时推进 LWW 时间戳
        let set_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/works/{work_id}/cover/from-chapter"))
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"chapter_id":{ch2_id}}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(set_resp.status(), axum::http::StatusCode::OK);
        let set_json: serde_json::Value =
            serde_json::from_slice(&set_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let token_default = set_json["undo_token"].as_str().unwrap().to_string();
        let ts_after_set = set_json["updated_at"].as_i64().unwrap();
        assert!(work_dir.join("cover.jpg").exists());

        let undo_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/works/{work_id}/cover/restore"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "undo_token": token_default }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(undo_resp.status(), axum::http::StatusCode::OK);
        let undo_json: serde_json::Value =
            serde_json::from_slice(&undo_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert!(undo_json["updated_at"].as_i64().unwrap() > ts_after_set);
        assert!(!work_dir.join("cover.jpg").exists());
        {
            let conn = state.db.get_conn().unwrap();
            let db_hash: Option<String> = conn
                .query_row(
                    "SELECT custom_cover_hash FROM works WHERE id = ?1",
                    [work_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(db_hash.is_none());
        }

        // 2) 先设 ch01 再改设 ch02，撤销第二次后应精确回到 ch01 的封面与哈希
        let set1_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/works/{work_id}/cover/from-chapter"))
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"chapter_id":{ch1_id}}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        let set1_json: serde_json::Value =
            serde_json::from_slice(&set1_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let hash1 = set1_json["cover_hash"].as_str().unwrap().to_string();
        let bytes1 = std::fs::read(work_dir.join("cover.jpg")).unwrap();

        let set2_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/works/{work_id}/cover/from-chapter"))
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"chapter_id":{ch2_id}}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        let set2_json: serde_json::Value =
            serde_json::from_slice(&set2_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let token2 = set2_json["undo_token"].as_str().unwrap().to_string();

        let undo2_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/works/{work_id}/cover/restore"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "undo_token": token2 }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(undo2_resp.status(), axum::http::StatusCode::OK);
        assert_eq!(std::fs::read(work_dir.join("cover.jpg")).unwrap(), bytes1);
        {
            let conn = state.db.get_conn().unwrap();
            let (db_hash, db_rel): (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT custom_cover_hash, cover_source_chapter_rel FROM works WHERE id = ?1",
                    [work_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(db_hash.as_deref(), Some(hash1.as_str()));
            assert!(db_rel.as_deref().unwrap().ends_with("ch01.cbz"));
        }
    }

    #[tokio::test]
    async fn cover_undo_folder_restores_default_and_previous_custom_cover() {
        let dir = tempdir().unwrap();
        let lib = dir.path().join("library");
        let folder_dir = lib.join("AuthorFolderUndo").join("SeriesA");
        std::fs::create_dir_all(&folder_dir).unwrap();
        make_cbz(&folder_dir.join("ep01.cbz"), &[("01.png", [220, 120, 30])]);
        make_cbz(&folder_dir.join("ep02.cbz"), &[("01.png", [30, 120, 220])]);

        let state = make_test_state(dir.path());
        let app = build_router(Arc::clone(&state));
        let root_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/v1/roots")
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({
                            "path": lib.display().to_string(),
                            "name": "f-undo",
                            "watch_enabled": false,
                            "scan_immediately": true
                        })
                        .to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(root_resp.status(), axum::http::StatusCode::OK);

        let works_resp = app
            .clone()
            .oneshot(Request::builder().uri("/api/v1/works").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let works_json: serde_json::Value =
            serde_json::from_slice(&works_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let work_id = works_json["items"][0]["id"].as_i64().unwrap();

        let detail_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/api/v1/works/{work_id}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let detail_json: serde_json::Value =
            serde_json::from_slice(&detail_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let folder_id = detail_json["folders"][0]["id"].as_i64().unwrap();
        let ep2_id = detail_json["chapters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["rel_path"].as_str().unwrap().ends_with("ep02.cbz"))
            .unwrap()["id"]
            .as_i64()
            .unwrap();

        let set_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/folders/{folder_id}/cover/from-chapter"))
                    .header("content-type", "application/json")
                    .body(Body::from(format!(r#"{{"chapter_id":{ep2_id}}}"#)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(set_resp.status(), axum::http::StatusCode::OK);
        let set_json: serde_json::Value =
            serde_json::from_slice(&set_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let token = set_json["undo_token"].as_str().unwrap().to_string();
        assert!(folder_dir.join("cover.jpg").exists());

        let undo_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/api/v1/folders/{folder_id}/cover/restore"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({ "undo_token": token }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(undo_resp.status(), axum::http::StatusCode::OK);
        assert!(!folder_dir.join("cover.jpg").exists());
        {
            let conn = state.db.get_conn().unwrap();
            let db_hash: Option<String> = conn
                .query_row(
                    "SELECT custom_cover_hash FROM chapter_folders WHERE id = ?1",
                    [folder_id],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(db_hash.is_none());
        }
    }
}
