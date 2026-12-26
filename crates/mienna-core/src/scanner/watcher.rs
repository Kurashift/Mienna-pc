use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::{db::Database, now_unix_ms, scanner::ScanCoordinator};

const DEBOUNCE_WINDOW: Duration = Duration::from_millis(1500);

/// 管理所有已启用监听的书库根目录（带 1.5s 防抖聚合增量扫描 + 应用内操作静默抑制窗口）。
#[derive(Clone)]
pub struct LibraryWatcher {
    db: Database,
    coordinator: ScanCoordinator,
    watchers: Arc<Mutex<HashMap<i64, RecommendedWatcher>>>,
    tx: mpsc::UnboundedSender<i64>,
    suppress_until_ms: Arc<AtomicI64>,
}

impl LibraryWatcher {
    pub fn start(db: Database, coordinator: ScanCoordinator) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<i64>();
        let db_bg = db.clone();
        let coord_bg = coordinator.clone();
        let suppress_until_ms = Arc::new(AtomicI64::new(0));
        let suppress_bg = Arc::clone(&suppress_until_ms);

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

                if now_unix_ms() < suppress_bg.load(Ordering::SeqCst) {
                    debug!("忽略应用内文件重组期间产生的文件监听扫描事件");
                    continue;
                }

                for root_id in pending {
                    if now_unix_ms() < suppress_bg.load(Ordering::SeqCst) {
                        break;
                    }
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
            suppress_until_ms,
        };
        instance.sync_from_db();
        instance
    }

    /// 在应用内合法磁盘操作（合集拖入/拖出/新建/撤销、移动、重命名等）前后延长静默窗口，
    /// 避免 Windows 文件监听器紧接着发起无意义的全盘重扫与 DB 锁争用。
    pub fn suppress_for(&self, duration: Duration) {
        let target = now_unix_ms() + duration.as_millis() as i64;
        let _ = self
            .suppress_until_ms
            .fetch_max(target, Ordering::SeqCst);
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
        let suppress_cb = Arc::clone(&self.suppress_until_ms);
        let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if now_unix_ms() < suppress_cb.load(Ordering::SeqCst) {
                return;
            }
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
