use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::Deserialize;

use crate::{
    error::CoreResult,
    library_ops::{
        self, DuplicateGroup, ImportPathsRequest, ImportPathsResponse, MergeDuplicatesRequest,
        MergeDuplicatesResponse, MoveChaptersRequest, MoveChaptersResponse, OpJournalEntry,
        PackCbzResponse, RenameRequest, RenameResponse, TrashResponse,
    },
    server::AppState,
};

#[derive(Debug, Deserialize)]
pub struct JournalQuery {
    pub limit: Option<usize>,
}

pub async fn import_paths_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ImportPathsRequest>,
) -> CoreResult<Json<ImportPathsResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || library_ops::import_paths(&db, &req)).await??;
    Ok(Json(resp))
}

pub async fn pack_chapter_cbz_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<PackCbzResponse>> {
    let db = state.db.clone();
    let resp =
        tokio::task::spawn_blocking(move || library_ops::pack_chapter_to_cbz(&db, chapter_id))
            .await??;
    Ok(Json(resp))
}

pub async fn move_chapters_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MoveChaptersRequest>,
) -> CoreResult<Json<MoveChaptersResponse>> {
    let db = state.db.clone();
    let resp =
        tokio::task::spawn_blocking(move || library_ops::move_chapters_to_work(&db, &req))
            .await??;
    Ok(Json(resp))
}

pub async fn rename_work_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<RenameRequest>,
) -> CoreResult<Json<RenameResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        library_ops::rename_work_on_disk(&db, work_id, &req.new_name)
    })
    .await??;
    Ok(Json(resp))
}

pub async fn rename_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<RenameRequest>,
) -> CoreResult<Json<RenameResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        library_ops::rename_chapter_on_disk(&db, chapter_id, &req.new_name)
    })
    .await??;
    Ok(Json(resp))
}

pub async fn find_duplicates_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<DuplicateGroup>>> {
    let db = state.db.clone();
    let groups = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        library_ops::find_duplicates(&conn)
    })
    .await??;
    Ok(Json(groups))
}

pub async fn merge_duplicates_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MergeDuplicatesRequest>,
) -> CoreResult<Json<MergeDuplicatesResponse>> {
    let db = state.db.clone();
    let resp =
        tokio::task::spawn_blocking(move || library_ops::merge_duplicates(&db, &req)).await??;
    Ok(Json(resp))
}

pub async fn list_journal_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<JournalQuery>,
) -> CoreResult<Json<Vec<OpJournalEntry>>> {
    let db = state.db.clone();
    let limit = query.limit.unwrap_or(50);
    let rows = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        library_ops::list_op_journal(&conn, limit)
    })
    .await??;
    Ok(Json(rows))
}

pub async fn trash_work_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<TrashResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || library_ops::trash_work(&db, work_id)).await??;
    Ok(Json(resp))
}

pub async fn trash_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<TrashResponse>> {
    let db = state.db.clone();
    let resp =
        tokio::task::spawn_blocking(move || library_ops::trash_chapter(&db, chapter_id)).await??;
    Ok(Json(resp))
}
