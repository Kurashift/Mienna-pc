use std::sync::Arc;

use axum::{
    extract::{Query, State},
    Json,
};
use serde::Deserialize;

use crate::{
    error::CoreResult,
    server::AppState,
    sync::{self, SyncChangesResponse, SyncMergeRequest, SyncMergeResponse},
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
