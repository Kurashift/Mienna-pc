use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Serialize;
use thiserror::Error;

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("数据库错误: {0}")]
    Database(#[from] rusqlite::Error),

    #[error("数据库连接池错误: {0}")]
    Pool(#[from] r2d2::Error),

    #[error("数据库迁移失败（v{version} {name}）: {source}")]
    Migration {
        version: i64,
        name: &'static str,
        #[source]
        source: rusqlite::Error,
    },

    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),

    #[error("内部任务执行错误: {0}")]
    TaskJoin(#[from] tokio::task::JoinError),

    #[error("配置或参数无效: {0}")]
    InvalidInput(String),

    #[error("{0}")]
    Sync(String),

    #[error("资源不存在: {0}")]
    NotFound(String),

    #[error("资源已存在或冲突: {0}")]
    Conflict(String),

    #[error("归档或页面解析失败: {0}")]
    Archive(String),

    #[error("当前格式暂不可用: {0}")]
    Unsupported(String),
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: String,
    message: String,
}

impl IntoResponse for CoreError {
    fn into_response(self) -> Response {
        let (status, code) = match &self {
            CoreError::InvalidInput(_) => (StatusCode::BAD_REQUEST, "invalid_input"),
            CoreError::Sync(_) => (StatusCode::BAD_GATEWAY, "sync_error"),
            CoreError::NotFound(_) => (StatusCode::NOT_FOUND, "not_found"),
            CoreError::Conflict(_) => (StatusCode::CONFLICT, "conflict"),
            CoreError::Unsupported(_) => (StatusCode::NOT_IMPLEMENTED, "unsupported"),
            CoreError::Archive(_) => (StatusCode::UNPROCESSABLE_ENTITY, "archive_error"),
            CoreError::Database(_)
            | CoreError::Pool(_)
            | CoreError::Migration { .. }
            | CoreError::Io(_)
            | CoreError::TaskJoin(_) => (StatusCode::INTERNAL_SERVER_ERROR, "internal_error"),
        };

        let body = ErrorBody {
            error: code.to_string(),
            message: self.to_string(),
        };
        (status, Json(body)).into_response()
    }
}
