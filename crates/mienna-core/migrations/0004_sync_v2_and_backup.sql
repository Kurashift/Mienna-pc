-- Mienna PC 迁移（v4）：对称双端同步 v2 + Mihon .tachibk 互通 + 离线错峰中转
-- 1) works / chapters 补齐 notes、bookmark、custom_cover_hash 与变更时间戳
-- 2) good_doujins / chapter_flags / collection_items 补齐 deleted_at 墓碑与 updated_at
-- 3) 新增 reading_duration_buckets（按设备分桶 CRDT 累计阅读时长）与 reading_ledger（永久阅读记录）
-- 4) 新增 sync_relay_peers（离线错峰中转中每个远端设备的已消费水位）

ALTER TABLE works ADD COLUMN notes TEXT NOT NULL DEFAULT '';
ALTER TABLE works ADD COLUMN custom_cover_hash TEXT;
ALTER TABLE works ADD COLUMN custom_cover_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE works ADD COLUMN hidden_updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE chapters ADD COLUMN bookmark INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chapters ADD COLUMN bookmark_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chapters ADD COLUMN custom_cover_path TEXT;
ALTER TABLE chapters ADD COLUMN custom_cover_hash TEXT;
ALTER TABLE chapters ADD COLUMN custom_cover_updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE good_doujins ADD COLUMN deleted_at INTEGER;
ALTER TABLE good_doujins ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE good_doujins SET updated_at = marked_at WHERE updated_at = 0;

ALTER TABLE chapter_flags ADD COLUMN deleted_at INTEGER;
ALTER TABLE chapter_flags ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE chapter_flags SET updated_at = marked_at WHERE updated_at = 0;

ALTER TABLE collection_items ADD COLUMN deleted_at INTEGER;
ALTER TABLE collection_items ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE collection_items SET updated_at = added_at WHERE updated_at = 0;

CREATE INDEX IF NOT EXISTS idx_good_doujins_updated_at ON good_doujins(updated_at);
CREATE INDEX IF NOT EXISTS idx_chapter_flags_updated_at ON chapter_flags(updated_at);
CREATE INDEX IF NOT EXISTS idx_collection_items_updated_at ON collection_items(updated_at);

CREATE TABLE IF NOT EXISTS reading_duration_buckets (
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (chapter_id, client_id)
);

CREATE INDEX IF NOT EXISTS idx_reading_duration_updated_at
    ON reading_duration_buckets(updated_at);

CREATE TABLE IF NOT EXISTS reading_ledger (
    record_key TEXT PRIMARY KEY,
    work_key TEXT NOT NULL,
    source_id INTEGER NOT NULL DEFAULT 0,
    manga_url TEXT NOT NULL,
    manga_title TEXT NOT NULL,
    chapter_url TEXT NOT NULL,
    chapter_name TEXT NOT NULL,
    read_at INTEGER NOT NULL DEFAULT 0,
    read_duration INTEGER NOT NULL DEFAULT 0,
    has_read_activity INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    state_version INTEGER NOT NULL DEFAULT 0,
    state_actor TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_relay_peers (
    client_id TEXT PRIMARY KEY,
    device_name TEXT NOT NULL DEFAULT '',
    last_consumed_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
