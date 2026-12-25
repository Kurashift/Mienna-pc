-- 为 reading_ledger 补齐二级索引，消除翻页写进度/隐藏历史/同步投影时的全表扫描
CREATE INDEX IF NOT EXISTS idx_reading_ledger_source_chapter
    ON reading_ledger(source_id, chapter_url);

CREATE INDEX IF NOT EXISTS idx_reading_ledger_work_key
    ON reading_ledger(work_key);
