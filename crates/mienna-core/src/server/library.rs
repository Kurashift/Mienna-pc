use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::Deserialize;

use crate::{
    db::queries::{
        self, AuthorGroupItem, ChapterItem, ChaptersListResponse, DirectoryTreeResponse,
        WorkDetailResponse, WorkPatchRequest, WorksListResponse, WorksQuery,
    },
    error::CoreResult,
    server::AppState,
};

#[derive(Debug, Deserialize)]
pub struct TreeQuery {
    pub root_id: i64,
    #[serde(default)]
    pub prefix: String,
}

#[derive(Debug, Deserialize)]
pub struct HistoryQuery {
    pub limit: Option<usize>,
}

pub async fn list_works_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<WorksQuery>,
) -> CoreResult<Json<WorksListResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_works(&conn, &query)
    })
    .await??;
    Ok(Json(resp))
}

pub async fn get_work_detail_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::get_work_detail(&conn, work_id)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn list_work_chapters_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<Vec<ChapterItem>>> {
    let db = state.db.clone();
    let chapters = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_chapters_for_work(&conn, work_id)
    })
    .await??;
    Ok(Json(chapters))
}

pub async fn patch_work_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(patch): Json<WorkPatchRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::patch_work(&conn, work_id, &patch)?;
        queries::get_work_detail(&conn, work_id)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn list_chapters_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<WorksQuery>,
) -> CoreResult<Json<ChaptersListResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_chapters_flat(&conn, &query)
    })
    .await??;
    Ok(Json(resp))
}

pub async fn list_authors_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<AuthorGroupItem>>> {
    let db = state.db.clone();
    let authors = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_authors(&conn)
    })
    .await??;
    Ok(Json(authors))
}

pub async fn list_history_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<HistoryQuery>,
) -> CoreResult<Json<Vec<ChapterItem>>> {
    let db = state.db.clone();
    let limit = query.limit.unwrap_or(100);
    let items = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_history(&conn, limit)
    })
    .await??;
    Ok(Json(items))
}

pub async fn browse_tree_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<TreeQuery>,
) -> CoreResult<Json<DirectoryTreeResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::browse_directory_tree(&conn, query.root_id, &query.prefix)
    })
    .await??;
    Ok(Json(resp))
}
