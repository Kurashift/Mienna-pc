use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

use crate::{
    db::queries::{
        self, ChapterItem, ChapterPatchRequest, CollectionItem, GlobalChapterDisplayModeResponse,
        TagItem, WorkDetailResponse,
    },
    error::CoreResult,
    metadata::translations::{
        self, TranslationExportQuery, TranslationImportReport, TranslationImportRequest,
    },
    server::AppState,
};

#[derive(Debug, Deserialize)]
pub struct TagsQuery {
    pub q: Option<String>,
    pub namespace: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AddWorkTagRequest {
    pub namespace: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateCollectionRequest {
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateCollectionRequest {
    pub name: Option<String>,
    pub sort_order: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct CollectionItemRequest {
    pub work_id: i64,
}

#[derive(Debug, Deserialize)]
pub struct SetWorkCollectionsRequest {
    pub collection_ids: Vec<i64>,
}

pub async fn list_tags_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<TagsQuery>,
) -> CoreResult<Json<Vec<TagItem>>> {
    let db = state.db.clone();
    let tags = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_tags(&conn, query.q.as_deref(), query.namespace.as_deref())
    })
    .await??;
    Ok(Json(tags))
}

pub async fn add_work_tag_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<AddWorkTagRequest>,
) -> CoreResult<Json<TagItem>> {
    let db = state.db.clone();
    let tag = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::add_work_tag(&conn, work_id, &req.namespace, &req.name)
    })
    .await??;
    Ok(Json(tag))
}

pub async fn remove_work_tag_handler(
    State(state): State<Arc<AppState>>,
    Path((work_id, tag_id)): Path<(i64, i64)>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::remove_work_tag(&conn, work_id, tag_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "removed": true })))
}

pub async fn reparse_work_metadata_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<WorkDetailResponse>> {
    let db = state.db.clone();
    let detail = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::reparse_work_metadata(&conn, work_id)
    })
    .await??;
    Ok(Json(detail))
}

pub async fn patch_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<ChapterPatchRequest>,
) -> CoreResult<Json<ChapterItem>> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::patch_chapter(&conn, chapter_id, &req)
    })
    .await??;
    Ok(Json(updated))
}

pub async fn list_collections_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<CollectionItem>>> {
    let db = state.db.clone();
    let items = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::list_collections(&conn)
    })
    .await??;
    Ok(Json(items))
}

pub async fn create_collection_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateCollectionRequest>,
) -> CoreResult<Json<CollectionItem>> {
    let db = state.db.clone();
    let created = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::create_collection(&conn, &req.name)
    })
    .await??;
    Ok(Json(created))
}

pub async fn update_collection_handler(
    State(state): State<Arc<AppState>>,
    Path(collection_id): Path<i64>,
    Json(req): Json<UpdateCollectionRequest>,
) -> CoreResult<Json<CollectionItem>> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::update_collection(&conn, collection_id, req.name.as_deref(), req.sort_order)
    })
    .await??;
    Ok(Json(updated))
}

pub async fn delete_collection_handler(
    State(state): State<Arc<AppState>>,
    Path(collection_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::delete_collection(&conn, collection_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "deleted": true })))
}

pub async fn add_collection_item_handler(
    State(state): State<Arc<AppState>>,
    Path(collection_id): Path<i64>,
    Json(req): Json<CollectionItemRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::add_work_to_collection(&conn, collection_id, req.work_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "added": true })))
}

pub async fn remove_collection_item_handler(
    State(state): State<Arc<AppState>>,
    Path((collection_id, work_id)): Path<(i64, i64)>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::remove_work_from_collection(&conn, collection_id, work_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "removed": true })))
}

pub async fn set_work_collections_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<SetWorkCollectionsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let updated_ids = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        queries::set_work_collections(&mut conn, work_id, &req.collection_ids)
    })
    .await??;
    Ok(Json(serde_json::json!({ "collection_ids": updated_ids })))
}

pub async fn export_translations_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<TranslationExportQuery>,
) -> CoreResult<Response> {
    let db = state.db.clone();
    let fmt = query.format.to_ascii_lowercase();
    let is_csv = fmt == "csv";

    let content = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        if is_csv {
            translations::export_translations_csv(&conn, query.work_id, query.only_untranslated)
        } else {
            translations::export_translations_json(&conn, query.work_id, query.only_untranslated)
        }
    })
    .await??;

    let mut resp = (StatusCode::OK, content).into_response();
    let ct = if is_csv {
        "text/csv; charset=utf-8"
    } else {
        "application/json; charset=utf-8"
    };
    resp.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(ct));
    Ok(resp)
}

#[derive(Debug, Deserialize)]
pub struct UpdateGlobalChapterDisplayModeRequest {
    pub mode: String,
}

pub async fn get_global_chapter_display_mode_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<GlobalChapterDisplayModeResponse>> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::get_global_chapter_display_mode(&conn)
    })
    .await??;
    Ok(Json(res))
}

pub async fn update_global_chapter_display_mode_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdateGlobalChapterDisplayModeRequest>,
) -> CoreResult<Json<GlobalChapterDisplayModeResponse>> {
    let db = state.db.clone();
    let res = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        queries::set_global_chapter_display_mode(&conn, &req.mode)
    })
    .await??;
    Ok(Json(res))
}

pub async fn import_translations_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TranslationImportRequest>,
) -> CoreResult<Json<TranslationImportReport>> {
    let db = state.db.clone();
    let report = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        translations::import_translations(&mut conn, &req)
    })
    .await??;
    Ok(Json(report))
}
