use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::{db::Database, scanner::ScanCoordinator};

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(1500);

/// 管理所有已启用监听的书库根目录（带 1.5s 防抖聚合增量扫描）。
#[derive(Clone)]
pub struct LibraryWatcher {
    db: Database,
    coordinator: ScanCoordinator,
    watchers: Arc<Mutex<HashMap<i64, RecommendedWatcher>>>,
    tx: mpsc::UnboundedSender<i64>,
}

impl LibraryWatcher {
    pub fn start(db: Database, coordinator: ScanCoordinator) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<i64>();
        let db_bg = db.clone();
        let coord_bg = coordinator.clone();

        tokio::spawn(async move {
            while let Some(first_root) = rx.recv().await {
                let mut pending = HashSet::new();
                pending.insert(first_root);

                let deadline = tokio::time::Instant::now() + DEBOUNCE_WINDOW;
                loop {
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    if remaining.is_zero() {
                        break;
                    }
                    match tokio::time::timeout(remaining, rx.recv()).await {
                        Ok(Some(root_id)) => {
                            pending.insert(root_id);
                        }
                        Ok(None) => return,
                        Err(_) => break,
                    }
                }

                for root_id in pending {
                    let db_task = db_bg.clone();
                    let coord_task = coord_bg.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Err(err) = coord_task.scan_root_sync(&db_task, root_id) {
                            debug!(root_id, error = %err, "防抖增量扫描跳过或失败");
                        }
                    })
                    .await;
                }
            }
        });

        let instance = Self {
            db,
            coordinator,
            watchers: Arc::new(Mutex::new(HashMap::new())),
            tx,
        };
        instance.sync_from_db();
        instance
    }

    /// 按数据库 `library_roots` 中的 `watch_enabled` 同步监听集合。
    pub fn sync_from_db(&self) {
        let rows: Vec<(i64, PathBuf, bool)> = match self.db.get_conn() {
            Ok(conn) => {
                let mut stmt = match conn.prepare(
                    "SELECT id, path, watch_enabled FROM library_roots ORDER BY id ASC",
                ) {
                    Ok(s) => s,
                    Err(err) => {
                        warn!(error = %err, "读取根目录列表失败");
                        return;
                    }
                };
                stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        PathBuf::from(row.get::<_, String>(1)?),
                        row.get::<_, i64>(2)? != 0,
                    ))
                })
                .ok()
                .map(|it| it.flatten().collect())
                .unwrap_or_default()
            }
            Err(err) => {
                warn!(error = %err, "获取数据库连接以同步监听器失败");
                return;
            }
        };

        let mut active_ids = HashSet::new();
        for (root_id, path, enabled) in rows {
            if enabled && path.is_dir() {
                active_ids.insert(root_id);
                self.ensure_watching(root_id, path);
            }
        }

        if let Ok(mut map) = self.watchers.lock() {
            map.retain(|id, _| active_ids.contains(id));
        }
    }

    fn ensure_watching(&self, root_id: i64, path: PathBuf) {
        if let Ok(map) = self.watchers.lock() {
            if map.contains_key(&root_id) {
                return;
            }
        }

        let tx = self.tx.clone();
        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if let Ok(event) = res {
                let relevant = matches!(
                    event.kind,
                    EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
                );
                if relevant {
                    let _ = tx.send(root_id);
                }
            }
        });

        match watcher_res {
            Ok(mut watcher) => {
                if let Err(err) = watcher.watch(&path, RecursiveMode::Recursive) {
                    warn!(root_id, path = %path.display(), error = %err, "启动目录监听失败");
                    return;
                }
                if let Ok(mut map) = self.watchers.lock() {
                    map.insert(root_id, watcher);
                    info!(root_id, path = %path.display(), "已启用书库根目录文件监听");
                }
            }
            Err(err) => {
                warn!(root_id, error = %err, "创建文件监听器失败");
            }
        }
    }

    pub fn coordinator(&self) -> &ScanCoordinator {
        &self.coordinator
    }
}
