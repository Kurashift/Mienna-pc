-- Mienna PC 迁移（v3）：Mihon Vienna 深度对齐
-- 1) works 增补 hidden_at（可选前端隐藏，不动磁盘）与 local_cover_path（Mihon 目录原生 cover.* 封面）
-- 2) chapters 增补 marked_read_at（稳定读完时间戳）与 last_opened_at（最近打开时间）
-- 3) 新增章节级 good_doujins（好本子）与 chapter_flags（标记）
-- 4) 升级 random_cooldown 为作品级唯一去重（配合 50 部 / 1 小时智能冷却池）

ALTER TABLE works ADD COLUMN hidden_at INTEGER;
ALTER TABLE works ADD COLUMN local_cover_path TEXT;

CREATE INDEX IF NOT EXISTS idx_works_hidden_at
    ON works(hidden_at)
    WHERE deleted_at IS NULL;

ALTER TABLE chapters ADD COLUMN marked_read_at INTEGER;
ALTER TABLE chapters ADD COLUMN last_opened_at INTEGER;

UPDATE chapters
SET marked_read_at = COALESCE(last_read_at, updated_at)
WHERE is_read = 1 AND marked_read_at IS NULL;

UPDATE chapters
SET last_opened_at = last_read_at
WHERE last_read_at IS NOT NULL AND last_opened_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chapters_marked_read_at
    ON chapters(marked_read_at);

CREATE INDEX IF NOT EXISTS idx_chapters_last_opened_at
    ON chapters(last_opened_at);

CREATE TABLE IF NOT EXISTS good_doujins (
    chapter_id INTEGER PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    marked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_good_doujins_work_id
    ON good_doujins(work_id, marked_at DESC);

CREATE TABLE IF NOT EXISTS chapter_flags (
    chapter_id INTEGER PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    marked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chapter_flags_work_id
    ON chapter_flags(work_id, marked_at DESC);

-- 清理旧表同作品重复冷却记录并升级为作品级唯一索引
DELETE FROM random_cooldown
WHERE id NOT IN (
    SELECT MAX(id)
    FROM random_cooldown
    GROUP BY work_id
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_random_cooldown_work_id
    ON random_cooldown(work_id);
