-- Mienna 迁移（v7）：对齐手机端封面同步页指针与导入日期排序
-- 1) works 补齐 date_added（与 updated_at 解耦，改译名/收藏/同步不再打乱导入排序）
-- 2) works / chapters 补齐页定位封面指针（99% 选页封面实现 0 图片字节秒同步）

ALTER TABLE works ADD COLUMN date_added INTEGER NOT NULL DEFAULT 0;
UPDATE works SET date_added = created_at WHERE date_added = 0;

ALTER TABLE works ADD COLUMN cover_source_chapter_rel TEXT;
ALTER TABLE works ADD COLUMN cover_source_page_index INTEGER;

ALTER TABLE chapters ADD COLUMN cover_source_page_index INTEGER;

CREATE INDEX IF NOT EXISTS idx_works_date_added ON works(date_added);
