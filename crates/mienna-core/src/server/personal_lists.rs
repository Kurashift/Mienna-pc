use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::Deserialize;

use crate::{
    db::{
        personal_lists::{
            self, PersonalListEntry, PersonalListSummary, ReadingOverview, UnifiedHistoryResponse,
        },
        queries::ChapterItem,
    },
    error::CoreResult,
    server::AppState,
    sync::relay::{create_pre_clear_snapshot, safety_snapshots_dir_for_db},
};

#[derive(Debug, Deserialize)]
pub struct CreatePersonalListRequest {
    pub name: String,
    pub color_key: Option<String>,
    pub icon_key: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdatePersonalListRequest {
    pub name: Option<String>,
    pub color_key: Option<String>,
    pub icon_key: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ReorderPersonalListsRequest {
    pub ordered_ids: Vec<i64>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PersonalListItemsQuery {
    pub list_id: Option<i64>,
    pub q: Option<String>,
    pub granularity: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SetEntityPersonalListsRequest {
    pub list_ids: Vec<i64>,
    pub note: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateItemNoteRequest {
    pub note: String,
}

#[derive(Debug, Deserialize)]
pub struct RemoveItemsRequest {
    pub item_ids: Vec<i64>,
}

#[derive(Debug, Deserialize)]
pub struct MoveItemsRequest {
    pub item_ids: Vec<i64>,
    pub target_list_id: i64,
}

#[derive(Debug, Deserialize, Default)]
pub struct SearchLimitQuery {
    pub q: Option<String>,
    pub limit: Option<usize>,
    pub group_by: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct HideHistoryRequest {
    #[serde(default)]
    pub chapter_ids: Vec<i64>,
    #[serde(default)]
    pub work_ids: Vec<i64>,
    #[serde(default)]
    pub ledger_keys: Vec<String>,
}

// ============================================================
// 自定义个人清单路由
// ============================================================

pub async fn list_personal_lists_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<PersonalListSummary>>> {
    let db = state.db.clone();
    let lists = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::list_personal_lists(&conn)
    })
    .await??;
    Ok(Json(lists))
}

pub async fn create_personal_list_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreatePersonalListRequest>,
) -> CoreResult<Json<PersonalListSummary>> {
    let db = state.db.clone();
    let created = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::create_personal_list(
            &conn,
            &req.name,
            req.color_key.as_deref(),
            req.icon_key.as_deref(),
        )
    })
    .await??;
    Ok(Json(created))
}

pub async fn update_personal_list_handler(
    State(state): State<Arc<AppState>>,
    Path(list_id): Path<i64>,
    Json(req): Json<UpdatePersonalListRequest>,
) -> CoreResult<Json<PersonalListSummary>> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::update_personal_list(
            &conn,
            list_id,
            req.name.as_deref(),
            req.color_key.as_deref(),
            req.icon_key.as_deref(),
        )
    })
    .await??;
    Ok(Json(updated))
}

pub async fn reorder_personal_lists_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ReorderPersonalListsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::reorder_personal_lists(&mut conn, &req.ordered_ids)
    })
    .await??;
    Ok(Json(serde_json::json!({ "reordered": true })))
}

pub async fn delete_personal_list_handler(
    State(state): State<Arc<AppState>>,
    Path(list_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::delete_personal_list(&mut conn, list_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "deleted": true })))
}

pub async fn list_personal_list_items_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PersonalListItemsQuery>,
) -> CoreResult<Json<Vec<PersonalListEntry>>> {
    let db = state.db.clone();
    let items = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::list_personal_list_items(
            &conn,
            query.list_id,
            query.q.as_deref(),
            query.granularity.as_deref(),
        )
    })
    .await??;
    Ok(Json(items))
}

pub async fn get_work_personal_lists_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let (list_ids, note) = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::get_work_personal_list_ids(&conn, work_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "list_ids": list_ids, "note": note })))
}

pub async fn set_work_personal_lists_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<SetEntityPersonalListsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::set_work_personal_lists(&mut conn, work_id, &req.list_ids, req.note.as_deref())
    })
    .await??;
    Ok(Json(serde_json::json!({ "list_ids": updated })))
}

pub async fn get_chapter_personal_lists_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let (list_ids, note) = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::get_chapter_personal_list_ids(&conn, chapter_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "list_ids": list_ids, "note": note })))
}

pub async fn set_chapter_personal_lists_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<SetEntityPersonalListsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let updated = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::set_chapter_personal_lists(
            &mut conn,
            chapter_id,
            &req.list_ids,
            req.note.as_deref(),
        )
    })
    .await??;
    Ok(Json(serde_json::json!({ "list_ids": updated })))
}

pub async fn update_personal_list_item_note_handler(
    State(state): State<Arc<AppState>>,
    Path(item_id): Path<i64>,
    Json(req): Json<UpdateItemNoteRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::update_personal_list_item_note(&conn, item_id, &req.note)
    })
    .await??;
    Ok(Json(serde_json::json!({ "updated": true })))
}

pub async fn delete_personal_list_item_handler(
    State(state): State<Arc<AppState>>,
    Path(item_id): Path<i64>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let removed = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::remove_personal_list_items(&mut conn, &[item_id])
    })
    .await??;
    Ok(Json(serde_json::json!({ "removed": removed })))
}

pub async fn batch_remove_personal_list_items_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RemoveItemsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let removed = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::remove_personal_list_items(&mut conn, &req.item_ids)
    })
    .await??;
    Ok(Json(serde_json::json!({ "removed": removed })))
}

pub async fn batch_restore_personal_list_items_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<RemoveItemsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let restored = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::restore_personal_list_items(&mut conn, &req.item_ids)
    })
    .await??;
    Ok(Json(serde_json::json!({ "restored": restored })))
}

pub async fn move_personal_list_items_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MoveItemsRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let moved = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::move_personal_list_items(&mut conn, &req.item_ids, req.target_list_id)
    })
    .await??;
    Ok(Json(serde_json::json!({ "moved": moved })))
}

pub async fn list_good_doujins_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchLimitQuery>,
) -> CoreResult<Json<Vec<ChapterItem>>> {
    let db = state.db.clone();
    let items = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::list_good_doujin_chapters(&conn, query.q.as_deref())
    })
    .await??;
    Ok(Json(items))
}

pub async fn list_read_review_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchLimitQuery>,
) -> CoreResult<Json<Vec<ChapterItem>>> {
    let db = state.db.clone();
    let limit = query.limit.unwrap_or(200);
    let items = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::list_read_review_chapters(&conn, query.q.as_deref(), limit)
    })
    .await??;
    Ok(Json(items))
}

// ============================================================
// 统一历史、隐藏墓碑与阅读统计概览路由
// ============================================================

pub async fn list_unified_history_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchLimitQuery>,
) -> CoreResult<Json<UnifiedHistoryResponse>> {
    let db = state.db.clone();
    let limit = query.limit.unwrap_or(200);
    let resp = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::list_unified_history_grouped(
            &conn,
            query.q.as_deref(),
            limit,
            query.group_by.as_deref(),
        )
    })
    .await??;
    Ok(Json(resp))
}

pub async fn get_reading_overview_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<ReadingOverview>> {
    let db = state.db.clone();
    let overview = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        personal_lists::get_reading_overview(&conn)
    })
    .await??;
    Ok(Json(overview))
}

pub async fn hide_history_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HideHistoryRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let (hidden, hidden_chapter_ids) = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::hide_history_entries_extended(
            &mut conn,
            &req.chapter_ids,
            &req.work_ids,
            &req.ledger_keys,
        )
    })
    .await??;
    Ok(Json(serde_json::json!({
        "hidden": hidden,
        "chapter_ids": hidden_chapter_ids
    })))
}

pub async fn unhide_history_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<HideHistoryRequest>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let restored = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        personal_lists::unhide_history_entries(&mut conn, &req.chapter_ids, &req.ledger_keys)
    })
    .await??;
    Ok(Json(serde_json::json!({ "restored": restored })))
}

pub async fn clear_history_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<serde_json::Value>> {
    let db = state.db.clone();
    let thumb_cache = state.thumb_cache.clone();
    let hidden = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        let snap_dir = safety_snapshots_dir_for_db(db.path());
        if let Err(err) = create_pre_clear_snapshot(&conn, &thumb_cache, &snap_dir, "history") {
            tracing::warn!(error = %err, "清空历史前自动写入安全快照失败（不阻塞清空）");
        }
        personal_lists::clear_all_history(&mut conn)
    })
    .await??;
    Ok(Json(serde_json::json!({ "hidden": hidden })))
}
