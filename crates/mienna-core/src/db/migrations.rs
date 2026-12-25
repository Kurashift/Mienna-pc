use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::Connection;
use tracing::info;

use crate::error::{CoreError, CoreResult};

pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "0001_init",
        sql: include_str!("../../migrations/0001_init.sql"),
    },
    Migration {
        version: 2,
        name: "0002_p3_lan_sync",
        sql: include_str!("../../migrations/0002_p3_lan_sync.sql"),
    },
    Migration {
        version: 3,
        name: "0003_mihon_parity",
        sql: include_str!("../../migrations/0003_mihon_parity.sql"),
    },
    Migration {
        version: 4,
        name: "0004_sync_v2_and_backup",
        sql: include_str!("../../migrations/0004_sync_v2_and_backup.sql"),
    },
    Migration {
        version: 5,
        name: "0005_personal_lists_and_history_sync",
        sql: include_str!("../../migrations/0005_personal_lists_and_history_sync.sql"),
    },
    Migration {
        version: 6,
        name: "0006_sync_reliability",
        sql: include_str!("../../migrations/0006_sync_reliability.sql"),
    },
    Migration {
        version: 7,
        name: "0007_parity_covers_and_sort",
        sql: include_str!("../../migrations/0007_parity_covers_and_sort.sql"),
    },
    Migration {
        version: 8,
        name: "0008_chapter_order_and_display_prefs",
        sql: include_str!("../../migrations/0008_chapter_order_and_display_prefs.sql"),
    },
    Migration {
        version: 9,
        name: "0009_local_cover_sync",
        sql: include_str!("../../migrations/0009_local_cover_sync.sql"),
    },
    Migration {
        version: 10,
        name: "0010_chapter_folders",
        sql: include_str!("../../migrations/0010_chapter_folders.sql"),
    },
    Migration {
        version: 11,
        name: "0011_reading_ledger_indexes",
        sql: include_str!("../../migrations/0011_reading_ledger_indexes.sql"),
    },
];

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 在单个数据库连接上按顺序幂等执行所有待迁移脚本。
pub fn run_migrations(conn: &mut Connection) -> CoreResult<i64> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at INTEGER NOT NULL
        );",
    )?;

    let current_version = current_schema_version(conn)?;

    for migration in MIGRATIONS {
        if migration.version <= current_version {
            continue;
        }

        let tx = conn.transaction()?;
        tx.execute_batch(migration.sql)
            .map_err(|source| CoreError::Migration {
                version: migration.version,
                name: migration.name,
                source,
            })?;

        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![migration.version, migration.name, now_unix_ms()],
        )
        .map_err(|source| CoreError::Migration {
            version: migration.version,
            name: migration.name,
            source,
        })?;

        tx.commit().map_err(|source| CoreError::Migration {
            version: migration.version,
            name: migration.name,
            source,
        })?;

        info!(
            version = migration.version,
            name = migration.name,
            "已应用 SQLite 迁移"
        );
    }

    current_schema_version(conn)
}

pub fn current_schema_version(conn: &Connection) -> CoreResult<i64> {
    let version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;
    Ok(version)
}
