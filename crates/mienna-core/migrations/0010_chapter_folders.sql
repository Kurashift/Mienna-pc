-- Mienna 迁移（v10）：三层目录适配（作者 → 子文件夹 → 分话篇目）
-- 1) chapters 增补 folder_rel_path 反范式索引列，确保大库下顶层作品计数、筛选与随机抽签 O(log N) 命中索引
-- 2) 新增 chapter_folders 轻量元信息附属表（承载文件夹中文译名、外置/自定义封面、手动排序与 Sync v2 字段）

ALTER TABLE chapters ADD COLUMN folder_rel_path TEXT;

CREATE INDEX IF NOT EXISTS idx_chapters_active_work_folder
    ON chapters(work_id, folder_rel_path)
    WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS chapter_folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_uid TEXT NOT NULL UNIQUE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    original_title TEXT NOT NULL,
    translated_title TEXT,
    title_updated_at INTEGER NOT NULL DEFAULT 0,
    local_cover_path TEXT,
    local_cover_mtime INTEGER NOT NULL DEFAULT 0,
    custom_cover_path TEXT,
    custom_cover_hash TEXT,
    cover_source_chapter_rel TEXT,
    cover_source_page_index INTEGER,
    custom_cover_updated_at INTEGER NOT NULL DEFAULT 0,
    custom_order INTEGER NOT NULL DEFAULT 0,
    custom_order_updated_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_folders_active_work_rel
    ON chapter_folders(work_id, rel_path)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chapter_folders_work_id
    ON chapter_folders(work_id);

CREATE INDEX IF NOT EXISTS idx_chapter_folders_updated_at
    ON chapter_folders(updated_at);
