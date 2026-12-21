pub mod migrations;
pub mod personal_lists;
pub mod queries;

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use r2d2::{ManageConnection, Pool, PooledConnection};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use tracing::info;

use crate::error::CoreResult;

const DEFAULT_POOL_SIZE: u32 = 8;
const BUSY_TIMEOUT_MS: u64 = 5_000;

#[derive(Debug, Clone)]
pub struct SqliteConnectionManager {
    path: PathBuf,
}

pub type DbConnection = PooledConnection<SqliteConnectionManager>;

impl SqliteConnectionManager {
    fn new(path: PathBuf) -> Self {
        Self { path }
    }

    fn apply_pragmas(conn: &Connection) -> Result<(), rusqlite::Error> {
        conn.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        Ok(())
    }
}

impl ManageConnection for SqliteConnectionManager {
    type Connection = Connection;
    type Error = rusqlite::Error;

    fn connect(&self) -> Result<Self::Connection, Self::Error> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(&self.path, flags)?;
        Self::apply_pragmas(&conn)?;
        Ok(conn)
    }

    fn is_valid(&self, conn: &mut Self::Connection) -> Result<(), Self::Error> {
        conn.execute_batch("SELECT 1;")
    }

    fn has_broken(&self, _conn: &mut Self::Connection) -> bool {
        false
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DatabaseHealth {
    pub connected: bool,
    pub journal_mode: String,
    pub foreign_keys: bool,
    pub schema_version: i64,
    pub path: String,
}

#[derive(Clone)]
pub struct Database {
    pool: Pool<SqliteConnectionManager>,
    path: PathBuf,
}

impl Database {
    /// 打开（或创建）SQLite 数据库，开启 WAL 模式并执行待定迁移。
    pub fn open(path: impl AsRef<Path>) -> CoreResult<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }

        let manager = SqliteConnectionManager::new(path.clone());
        let pool = Pool::builder()
            .max_size(DEFAULT_POOL_SIZE)
            .build(manager)?;

        {
            let mut conn = pool.get()?;
            let journal_mode: String =
                conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))?;
            let schema_version = migrations::run_migrations(&mut conn)?;
            info!(
                db_path = %path.display(),
                journal_mode = %journal_mode,
                schema_version,
                "SQLite 数据库已初始化"
            );
        }

        Ok(Self { pool, path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get_conn(&self) -> CoreResult<DbConnection> {
        Ok(self.pool.get()?)
    }

    /// 真实探活 SQLite 连接，返回 WAL 模式、外键约束与当前迁移版本。
    pub fn check_health(&self) -> CoreResult<DatabaseHealth> {
        let conn = self.get_conn()?;
        let _: i64 = conn.query_row("SELECT 1", [], |row| row.get(0))?;
        let journal_mode: String =
            conn.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
        let foreign_keys: i64 =
            conn.pragma_query_value(None, "foreign_keys", |row| row.get(0))?;
        let schema_version = migrations::current_schema_version(&conn)?;

        Ok(DatabaseHealth {
            connected: true,
            journal_mode: journal_mode.to_lowercase(),
            foreign_keys: foreign_keys != 0,
            schema_version,
            path: self.path.display().to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn opens_with_wal_and_applies_initial_migration_idempotently() {
        let dir = tempdir().expect("create tempdir");
        let db_path = dir.path().join("mienna.db");

        let db = Database::open(&db_path).expect("open database");
        let health = db.check_health().expect("check health");

        assert!(health.connected);
        assert_eq!(health.journal_mode, "wal");
        assert!(health.foreign_keys);
        assert_eq!(health.schema_version, 10);

        // 验证核心表全部存在
        let conn = db.get_conn().expect("get conn");
        let expected_tables = [
            "schema_migrations",
            "library_roots",
            "works",
            "chapters",
            "chapter_folders",
            "page_meta_cache",
            "tags",
            "work_tags",
            "collections",
            "collection_items",
            "bookmarks",
            "random_cooldown",
            "op_journal",
            "app_settings",
            "sync_clients",
            "good_doujins",
            "chapter_flags",
            "reading_duration_buckets",
            "reading_ledger",
            "sync_relay_peers",
            "personal_lists",
            "personal_list_items",
        ];
        for table in expected_tables {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .expect("query sqlite_master");
            assert_eq!(exists, 1, "表 {table} 应该已通过初始迁移创建");
        }

        // 再次打开确认迁移幂等
        drop(conn);
        drop(db);
        let db_reopened = Database::open(&db_path).expect("reopen database");
        let health2 = db_reopened.check_health().expect("check health after reopen");
        assert_eq!(health2.journal_mode, "wal");
        assert_eq!(health2.schema_version, 10);
    }
}
