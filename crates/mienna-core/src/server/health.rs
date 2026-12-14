use std::sync::Arc;

use axum::{extract::State, Json};
use serde::Serialize;

use crate::{db::DatabaseHealth, error::CoreResult, server::AppState};

#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: &'static str,
    pub service: &'static str,
    pub version: &'static str,
    pub uptime_ms: u64,
    pub api_base_url: String,
    pub database: DatabaseHealth,
}

pub async fn health_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<HealthResponse>> {
    let db = state.db.clone();
    let db_health = tokio::task::spawn_blocking(move || db.check_health()).await??;

    Ok(Json(HealthResponse {
        status: "ok",
        service: "mienna-pc",
        version: env!("CARGO_PKG_VERSION"),
        uptime_ms: state.started_at.elapsed().as_millis() as u64,
        api_base_url: state.api_base_url.clone(),
        database: db_health,
    }))
}
