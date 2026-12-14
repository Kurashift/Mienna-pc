use std::sync::Arc;

use axum::{extract::State, Json};

use crate::{
    db::queries::{self, RandomPickRequest, RandomPickResponse},
    error::CoreResult,
    server::AppState,
};

pub async fn pick_random_handler(
    State(state): State<Arc<AppState>>,
    req: Option<Json<RandomPickRequest>>,
) -> CoreResult<Json<RandomPickResponse>> {
    let payload = req.map(|Json(r)| r).unwrap_or_default();
    let db = state.db.clone();

    let picked = tokio::task::spawn_blocking(move || {
        let mut conn = db.get_conn()?;
        queries::pick_random_chapter(&mut conn, &payload)
    })
    .await??;

    Ok(Json(picked))
}
