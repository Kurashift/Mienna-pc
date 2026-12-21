-- Mienna 迁移（v9）：记录作品目录外置 cover.* 的修改时间戳（毫秒）
-- 用于在 Mienna 同步写回 cover.jpg 与外部手动/Syncthing 修改 cover.jpg 之间双向感知，
-- 同时保持老版本尚未落盘的存量自定义封面（local_cover_mtime = 0）不被旧 cover.* 误覆盖。

ALTER TABLE works ADD COLUMN local_cover_mtime INTEGER NOT NULL DEFAULT 0;
