-- Mienna PC 初始数据库结构（v1）
-- 遵循 docs/architecture.md 第 7 节，从 P0 预埋同步字段与事务日志表。

CREATE TABLE IF NOT EXISTS library_roots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    watch_enabled INTEGER NOT NULL DEFAULT 1,
    last_scan_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS works (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_uid TEXT NOT NULL UNIQUE,
    root_id INTEGER NOT NULL REFERENCES library_roots(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    is_single_chapter INTEGER NOT NULL DEFAULT 0,
    original_title TEXT NOT NULL,
    translated_title TEXT,
    artist TEXT,
    circle TEXT,
    rating REAL,
    favorite INTEGER NOT NULL DEFAULT 0,
    custom_cover_path TEXT,
    reading_mode TEXT NOT NULL DEFAULT 'smart_spread',
    spread_offset INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_works_active_root_rel_path
    ON works(root_id, rel_path)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_works_root_id
    ON works(root_id);

CREATE INDEX IF NOT EXISTS idx_works_updated_at
    ON works(updated_at);

CREATE INDEX IF NOT EXISTS idx_works_favorite
    ON works(favorite)
    WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS chapters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_uid TEXT NOT NULL UNIQUE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK (source_type IN ('dir', 'zip', 'rar', '7z', 'tar', 'pdf', 'epub')),
    content_hash TEXT,
    original_title TEXT NOT NULL,
    translated_title TEXT,
    page_count INTEGER NOT NULL DEFAULT 0,
    read_page INTEGER NOT NULL DEFAULT 0,
    is_read INTEGER NOT NULL DEFAULT 0,
    last_read_at INTEGER,
    file_size INTEGER NOT NULL DEFAULT 0,
    file_mtime INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_chapters_active_work_rel_path
    ON chapters(work_id, rel_path)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_chapters_work_id
    ON chapters(work_id);

CREATE INDEX IF NOT EXISTS idx_chapters_content_hash
    ON chapters(content_hash)
    WHERE content_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chapters_last_read_at
    ON chapters(last_read_at);

CREATE INDEX IF NOT EXISTS idx_chapters_updated_at
    ON chapters(updated_at);

CREATE TABLE IF NOT EXISTS page_meta_cache (
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    page_index INTEGER NOT NULL,
    entry_name TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    PRIMARY KEY (chapter_id, page_index)
);

CREATE TABLE IF NOT EXISTS tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    namespace TEXT NOT NULL CHECK (namespace IN ('artist', 'circle', 'parody', 'genre', 'custom')),
    name TEXT NOT NULL,
    UNIQUE (namespace, name)
);

CREATE TABLE IF NOT EXISTS work_tags (
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('auto', 'manual')),
    PRIMARY KEY (work_id, tag_id)
);

CREATE INDEX IF NOT EXISTS idx_work_tags_tag_id
    ON work_tags(tag_id);

CREATE TABLE IF NOT EXISTS collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_uid TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL UNIQUE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);

CREATE TABLE IF NOT EXISTS collection_items (
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (collection_id, work_id)
);

CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sync_uid TEXT NOT NULL UNIQUE,
    chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
    page_index INTEGER NOT NULL,
    note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_bookmarks_chapter_id
    ON bookmarks(chapter_id)
    WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS random_cooldown (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    chapter_id INTEGER REFERENCES chapters(id) ON DELETE CASCADE,
    picked_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_random_cooldown_picked_at
    ON random_cooldown(picked_at);

CREATE TABLE IF NOT EXISTS op_journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    op_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'rolled_back', 'failed')),
    error_message TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_op_journal_status
    ON op_journal(status);
