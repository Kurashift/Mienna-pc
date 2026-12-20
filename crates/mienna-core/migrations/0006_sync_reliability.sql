-- Mienna 迁移（v6）：同步可靠性升级（作品字段级时间戳 + 对端消费指纹与错误追踪）
-- 1) works 增补 title_updated_at / favorite_updated_at / notes_updated_at / reader_prefs_updated_at，
--    彻底避免双端同时修改不同字段时按整行 updated_at 互相覆盖。
-- 2) sync_relay_peers 增补 last_consumed_sha256 / last_error / last_error_at，
--    支持 SHA-256 零浪费跳过未变更对端包及部分失败可观测。

ALTER TABLE works ADD COLUMN title_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE works ADD COLUMN favorite_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE works ADD COLUMN notes_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE works ADD COLUMN reader_prefs_updated_at INTEGER NOT NULL DEFAULT 0;

UPDATE works
SET title_updated_at = updated_at,
    favorite_updated_at = updated_at,
    notes_updated_at = updated_at,
    reader_prefs_updated_at = updated_at
WHERE title_updated_at = 0;

ALTER TABLE sync_relay_peers ADD COLUMN last_consumed_sha256 TEXT NOT NULL DEFAULT '';
ALTER TABLE sync_relay_peers ADD COLUMN last_error TEXT;
ALTER TABLE sync_relay_peers ADD COLUMN last_error_at INTEGER;
