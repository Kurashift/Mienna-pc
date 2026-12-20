pub mod archive;
pub mod backup;
pub mod db;
pub mod error;
pub mod lan;
pub mod library_ops;
pub mod logging;
pub mod metadata;
pub mod scanner;
pub mod server;
pub mod sort;
pub mod sync;
pub mod updater;

use std::time::{SystemTime, UNIX_EPOCH};

use uuid::Uuid;

/// 生成全局唯一的 UUID v7（按时间有序，用于 works / chapters 等跨端同步身份）。
pub fn new_sync_uid() -> String {
    Uuid::now_v7().to_string()
}

pub fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
