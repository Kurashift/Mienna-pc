pub mod db;
pub mod error;
pub mod logging;
pub mod server;

use uuid::Uuid;

/// 生成全局唯一的 UUID v7（按时间有序，用于 works / chapters 等跨端同步身份）。
pub fn new_sync_uid() -> String {
    Uuid::now_v7().to_string()
}
