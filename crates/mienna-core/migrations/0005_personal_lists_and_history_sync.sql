-- Mienna PC 迁移（v5）：自定义个人清单工作台 + 历史隐藏墓碑双向同步 + 永久阅读账本融合
-- 1) chapters / reading_ledger 补齐历史隐藏时间戳与可见性更新时间
-- 2) 新增 personal_lists / personal_list_items（100% 对齐 Mihon PersonalListStore，原生支持墓碑与同步 UID）
-- 3) 初始化 Mihon 同源预置清单（标记清单 / 已放弃 / 关注作者），无损迁入既有 chapter_flags 数据
-- 4) 修正既有 chapters.last_opened_at 落后于 last_read_at 的历史数据

ALTER TABLE chapters ADD COLUMN history_hidden_at INTEGER;
ALTER TABLE chapters ADD COLUMN history_visibility_updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE reading_ledger ADD COLUMN visibility_updated_at INTEGER NOT NULL DEFAULT 0;

UPDATE chapters
SET last_opened_at = last_read_at
WHERE last_read_at IS NOT NULL
  AND (last_opened_at IS NULL OR last_read_at > last_opened_at);

CREATE TABLE IF NOT EXISTS personal_lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_uid TEXT NOT NULL UNIQUE,
    slug TEXT UNIQUE,
    name TEXT NOT NULL,
    color_key TEXT NOT NULL DEFAULT 'amber',
    icon_key TEXT NOT NULL DEFAULT 'flag',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS personal_list_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    list_id INTEGER NOT NULL REFERENCES personal_lists(id) ON DELETE CASCADE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,
    -- chapter_key = 0 表示作品/作者级条目，> 0 等于 chapter_id 表示单篇条目
    chapter_key INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    UNIQUE(list_id, work_id, chapter_key)
);

CREATE INDEX IF NOT EXISTS idx_personal_lists_updated_at ON personal_lists(updated_at);
CREATE INDEX IF NOT EXISTS idx_personal_list_items_list_id ON personal_list_items(list_id);
CREATE INDEX IF NOT EXISTS idx_personal_list_items_work_id ON personal_list_items(work_id);
CREATE INDEX IF NOT EXISTS idx_personal_list_items_chapter_id ON personal_list_items(chapter_id);
CREATE INDEX IF NOT EXISTS idx_personal_list_items_updated_at ON personal_list_items(updated_at);

-- 预置 Mihon Vienna 同源三张清单（确定性 sync_uid 避免多端重复建表）
INSERT OR IGNORE INTO personal_lists (sync_uid, slug, name, color_key, icon_key, sort_order, created_at, updated_at, deleted_at)
VALUES
    ('preset:default_marks', 'default_marks', '标记清单', 'amber', 'flag', 0, 1, 1, NULL),
    ('preset:preset_dropped', 'preset_dropped', '已放弃', 'coral', 'block', 1, 1, 1, NULL),
    ('preset:preset_authors', 'preset_authors', '关注作者', 'teal', 'person', 2, 1, 1, NULL);

-- 无损迁入既有 chapter_flags 到默认「标记清单」
INSERT OR IGNORE INTO personal_list_items (
    list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at
)
SELECT
    (SELECT id FROM personal_lists WHERE slug = 'default_marks'),
    cf.work_id,
    cf.chapter_id,
    cf.chapter_id,
    '',
    cf.marked_at,
    CASE WHEN cf.updated_at > 0 THEN cf.updated_at ELSE cf.marked_at END,
    cf.deleted_at
FROM chapter_flags cf
WHERE EXISTS (SELECT 1 FROM personal_lists WHERE slug = 'default_marks');
