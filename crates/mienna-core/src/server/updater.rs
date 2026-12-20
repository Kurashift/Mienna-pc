use std::sync::Arc;

use axum::{extract::State, Json};

use crate::{
    error::CoreResult,
    server::AppState,
    updater::{UpdaterPrefsPatch, UpdaterSnapshot},
};

pub async fn get_updater_state_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<UpdaterSnapshot>> {
    Ok(Json(state.updater.snapshot()))
}

pub async fn check_updates_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<UpdaterSnapshot>> {
    let snap = state.updater.check_for_updates(&state.db).await?;
    Ok(Json(snap))
}

pub async fn patch_updater_prefs_handler(
    State(state): State<Arc<AppState>>,
    Json(patch): Json<UpdaterPrefsPatch>,
) -> CoreResult<Json<UpdaterSnapshot>> {
    let updater = Arc::clone(&state.updater);
    let db = state.db.clone();
    let snap = tokio::task::spawn_blocking(move || updater.update_prefs(&db, patch)).await??;
    Ok(Json(snap))
}

pub async fn start_download_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<UpdaterSnapshot>> {
    let snap = state.updater.start_download()?;
    Ok(Json(snap))
}

pub async fn cancel_download_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<UpdaterSnapshot>> {
    Ok(Json(state.updater.cancel_download()))
}
