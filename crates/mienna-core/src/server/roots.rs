use std::sync::Arc;

use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    db::queries::{self, LibraryRootItem},
    error::CoreResult,
    scanner::{ScanReport, ScanStatus},
    server::AppState,
};

#[derive(Debug, Deserialize)]
pub struct CreateRootRequest {
    pub path: String,
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub watch_enabled: bool,
    #[serde(default = "default_true")]
    pub scan_immediately: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct UpdateRootRequest {
    pub name: Option<String>,
    pub watch_enabled: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct CreateRootResponse {
    pub root: LibraryRootItem,
    pub scan_report: Option<ScanReport>,
}

#[derive(Debug, Deserialize, Default)]
pub struct TriggerScanRequest {
    pub root_id: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct ScanResponse {
    pub reports: Vec<ScanReport>,
}

pub async fn list_roots_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<LibraryRootItem>>> {
    let db = state.db.clone();
    let roots = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_roots(&conn)
    })
    .await??;
    Ok(Json(roots))
}

pub async fn create_root_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateRootRequest>,
) -> CoreResult<Json<CreateRootResponse>> {
    let db = state.db.clone();
    let coordinator = state.scanner.clone();
    let watcher = state.watcher.clone();

    let (root, scan_report) = tokio::task::spawn_blocking(move || {
        let created = {
            let conn = db.get_conn()?;
            queries::create_root(&conn, &req.path, req.name.as_deref(), req.watch_enabled)?
        };
        let report = if req.scan_immediately {
            Some(coordinator.scan_root_sync(&db, created.id)?)
        } else {
            None
        };
        let refreshed = {
            let conn = db.get_conn()?;
            queries::list_roots(&conn)?
                .into_iter()
                .find(|r| r.id == created.id)
                .unwrap_or(created)
        };
        Ok::<_, crate::error::CoreError>((refreshed, report))
    })
    .await??;

    watcher.sync_from_db();
    Ok(Json(CreateRootResponse { root, scan_report }))
}

pub async fn update_root_handler(
    State(state): State<Arc<AppState>>,
    Path(root_id): Path<i64>,
    Json(req): Json<UpdateRootRequest>,
) -> CoreResult<Json<LibraryRootItem>> {
    let db = state.db.clone();
    let watcher = state.watcher.clone();

    let updated = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::update_root(&conn, root_id, req.name.as_deref(), req.watch_enabled)
    })
    .await??;

    watcher.sync_from_db();
    Ok(Json(updated))
}

pub async fn delete_root_handler(
    State(state): State<Arc<AppState>>,
    Path(root_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let watcher = state.watcher.clone();

    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::delete_root(&conn, root_id)
    })
    .await??;

    watcher.sync_from_db();
    Ok(Json(serde_json::json!({ "deleted": true })))
}

pub async fn trigger_scan_handler(
    State(state): State<Arc<AppState>>,
    req: Option<Json<TriggerScanRequest>>,
) -> CoreResult<Json<ScanResponse>> {
    let target_root = req.and_then(|Json(r)| r.root_id);
    let db = state.db.clone();
    let coordinator = state.scanner.clone();

    let reports = tokio::task::spawn_blocking(move || match target_root {
        Some(root_id) => Ok(vec![coordinator.scan_root_sync(&db, root_id)?]),
        None => coordinator.scan_all_roots_sync(&db),
    })
    .await??;

    Ok(Json(ScanResponse { reports }))
}

pub async fn scan_status_handler(State(state): State<Arc<AppState>>) -> Json<ScanStatus> {
    Json(state.scanner.status())
}
