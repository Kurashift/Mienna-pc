use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::Deserialize;

use crate::{
    db::queries::{
        self, AuthorGroupItem, BatchChaptersRequest, BatchFolderRequest, BatchMutationResponse,
        BatchWorksRequest, ChapterItem, ChaptersListResponse, DirectoryTreeResponse,
        FolderPatchRequest, HiddenWorkItem, ReorderWorkChaptersRequest,
        RestoreChaptersSnapshotRequest, WorkDetailResponse, WorkPatchRequest, WorksListResponse,
        WorksQuery,
    },
    error::CoreResult,
    library_ops,
    server::AppState,
    sync::relay::{create_pre_clear_snapshot, safety_snapshots_dir_for_db},
};

#[derive(Debug, Deserialize)]
pub struct ToggleActiveRequest {
    pub active: bool,
}

#[derive(Debug, Deserialize)]
pub struct SetReadStateRequest {
    pub is_read: bool,
}

#[derive(Debug, Deserialize)]
pub struct SetHiddenRequest {
    pub hidden: bool,
}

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

pub async fn list_hidden_works_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<HiddenWorkItem>>> {
    let db = state.db.clone();
    let items = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_hidden_works(&conn)
    })
    .await??;
    Ok(Json(items))
}

pub async fn set_work_hidden_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<SetHiddenRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_work_hidden(&conn, work_id, req.hidden)
    })
    .await??;
    Ok(Json(serde_json::json!({ "work_id": work_id, "hidden": req.hidden })))
}

pub async fn set_work_read_state_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<SetReadStateRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_work_chapters_read(&conn, work_id, req.is_read)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn set_work_good_doujin_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<ToggleActiveRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_work_good_doujin(&conn, work_id, req.active)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn set_work_flag_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<ToggleActiveRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_work_flag(&conn, work_id, req.active)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn set_chapter_good_doujin_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<ToggleActiveRequest>,
) -> CoreResult<Json<ChapterItem>> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_chapter_good_doujin(&conn, chapter_id, req.active)
    })
    .await??;
    Ok(Json(item))
}

pub async fn set_chapter_flag_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<ToggleActiveRequest>,
) -> CoreResult<Json<ChapterItem>> {
    let db = state.db.clone();
    let item = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_chapter_flag(&conn, chapter_id, req.active)
    })
    .await??;
    Ok(Json(item))
}

pub async fn reorder_work_chapters_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<ReorderWorkChaptersRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        if !req.entries.is_empty() {
            queries::reorder_work_top_entries(&mut conn, work_id, &req.entries)
        } else {
            queries::reorder_work_chapters(&mut conn, work_id, &req.chapter_ids)
        }
    })
    .await??;
    Ok(Json(detail))
}

pub async fn reorder_folder_chapters_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<ReorderWorkChaptersRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        queries::reorder_folder_chapters(&mut conn, folder_id, &req.chapter_ids)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn patch_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(patch): Json<FolderPatchRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::patch_folder(&conn, folder_id, &patch)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn batch_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<BatchFolderRequest>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        queries::batch_folder_action(&mut conn, folder_id, &req)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn reset_work_chapter_order_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        queries::reset_work_chapter_order(&mut conn, work_id)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn batch_works_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BatchWorksRequest>,
) -> CoreResult<Json<BatchMutationResponse>> {
    let db = state.db.clone();
    let thumb_cache = state.thumb_cache.clone();
    let resp = tokio::task::spawn_blocking(move || {
        if req.action == "trash" {
            let mut affected = 0usize;
            for wid in req.work_ids {
                if library_ops::trash_work(&db, wid).is_ok() {
                    affected += 1;
                }
            }
            Ok(BatchMutationResponse { affected })
        } else {
            let mut conn = db.get_conn()?;
            if req.action == "set_read_state"
                && req.is_read == Some(false)
                && !req.work_ids.is_empty()
            {
                let snap_dir = safety_snapshots_dir_for_db(db.path());
                if let Err(err) =
                    create_pre_clear_snapshot(&conn, &thumb_cache, &snap_dir, "works-progress")
                {
                    tracing::warn!(error = %err, "批量重置作品阅读进度前自动备份失败（不阻塞清空）");
                }
            }
            queries::batch_update_works(&mut conn, &req)
        }
    })
    .await??;
    Ok(Json(resp))
}

pub async fn batch_chapters_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BatchChaptersRequest>,
) -> CoreResult<Json<BatchMutationResponse>> {
    let db = state.db.clone();
    let thumb_cache = state.thumb_cache.clone();
    let resp = tokio::task::spawn_blocking(move || {
        if req.action == "trash" {
            let mut affected = 0usize;
            for cid in req.chapter_ids {
                if library_ops::trash_chapter(&db, cid).is_ok() {
                    affected += 1;
                }
            }
            Ok(BatchMutationResponse { affected })
        } else {
            let mut conn = db.get_conn()?;
            if req.action == "set_read_state"
                && req.is_read == Some(false)
                && req.chapter_ids.len() >= 3
            {
                let snap_dir = safety_snapshots_dir_for_db(db.path());
                if let Err(err) =
                    create_pre_clear_snapshot(&conn, &thumb_cache, &snap_dir, "chapters-progress")
                {
                    tracing::warn!(error = %err, "批量重置篇目阅读进度前自动备份失败（不阻塞清空）");
                }
            }
            queries::batch_update_chapters(&mut conn, &req)
        }
    })
    .await??;
    Ok(Json(resp))
}

pub async fn restore_chapters_snapshot_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RestoreChaptersSnapshotRequest>,
) -> CoreResult<Json<BatchMutationResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        queries::restore_chapters_snapshot(&mut conn, &req)
    })
    .await??;
    Ok(Json(resp))
}
