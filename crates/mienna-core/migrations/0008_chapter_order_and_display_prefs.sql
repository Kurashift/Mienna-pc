-- Mienna 迁移（v8）：作品详情篇目排序/显示偏好与手动拖拽排序持久化（双端同步字段）
-- 1) works 补齐篇目排序/显示模式与独立 LWW 时间戳（对齐 Mihon Manga.chapterFlags）
-- 2) chapters 补齐手动拖拽排序 custom_order 与独立 LWW 时间戳（对齐 Mihon Chapter.customOrder）

ALTER TABLE works ADD COLUMN chapter_sort_mode TEXT NOT NULL DEFAULT 'alphabet';
ALTER TABLE works ADD COLUMN chapter_sort_dir TEXT NOT NULL DEFAULT 'asc';
ALTER TABLE works ADD COLUMN chapter_display_mode TEXT NOT NULL DEFAULT 'translated_only';
ALTER TABLE works ADD COLUMN chapter_prefs_updated_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE chapters ADD COLUMN custom_order INTEGER NOT NULL DEFAULT 0;
ALTER TABLE chapters ADD COLUMN custom_order_updated_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_chapters_work_custom_order ON chapters(work_id, custom_order);
