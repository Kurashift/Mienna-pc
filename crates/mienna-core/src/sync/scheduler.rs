use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use serde::Serialize;
use tokio::sync::{Mutex as AsyncMutex, Notify};
use tracing::{debug, info, warn};

use crate::{
    archive::cache::ThumbnailCache,
    db::Database,
    error::{CoreError, CoreResult},
    now_unix_ms,
    sync::relay::{
        classify_cloud_sync_error, load_relay_config, run_cloud_relay_sync, run_folder_relay_sync,
        run_webdav_relay_sync, save_relay_config, RelayConfig, RelayMode, RelaySyncReport,
    },
};

const DEBOUNCE_DURATION: Duration = Duration::from_secs(8);
const BACKOFF_STEPS_SECS: &[u64] = &[30, 120, 300, 900];

#[derive(Debug, Clone, Serialize)]
pub struct SyncStatusSnapshot {
    pub mode: RelayMode,
    pub configured: bool,
    pub syncing: bool,
    pub dirty: bool,
    pub last_sync_at: i64,
    pub last_error_code: Option<String>,
    pub last_error_message: Option<String>,
    pub last_error_at: Option<i64>,
    pub next_retry_at: Option<i64>,
    pub applied_revision: u64,
}

#[derive(Debug, Clone)]
struct SchedulerInner {
    mode: RelayMode,
    configured: bool,
    syncing: bool,
    dirty: bool,
    last_sync_at: i64,
    last_error_code: Option<String>,
    last_error_message: Option<String>,
    last_error_at: Option<i64>,
    backoff_index: usize,
    next_retry_at: Option<i64>,
    applied_revision: u64,
    dirty_seq: u64,
}

fn is_relay_configured(cfg: &RelayConfig) -> bool {
    match cfg.mode {
        RelayMode::Off => false,
        RelayMode::Cloud => {
            !cfg.cloud_url.trim().is_empty() && cfg.cloud_passphrase.trim().len() >= 4
        }
        RelayMode::Folder => !cfg.folder_path.trim().is_empty(),
        RelayMode::Webdav => !cfg.webdav_url.trim().is_empty(),
    }
}

/// PC 端统一同步调度器：提供全局并发互斥锁、本地写操作 8 秒防抖自动推、失败指数退避重连与退出前快速兜底。
pub struct SyncScheduler {
    db: Database,
    thumb_cache: ThumbnailCache,
    sync_lock: Arc<AsyncMutex<()>>,
    inner: Mutex<SchedulerInner>,
    active_cancel: Mutex<Option<Arc<Notify>>>,
    notify: Arc<Notify>,
    stopped: AtomicBool,
}

impl SyncScheduler {
    pub fn new(db: Database, thumb_cache: ThumbnailCache, initial_cfg: &RelayConfig) -> Arc<Self> {
        Arc::new(Self {
            db,
            thumb_cache,
            sync_lock: Arc::new(AsyncMutex::new(())),
            inner: Mutex::new(SchedulerInner {
                mode: initial_cfg.mode.clone(),
                configured: is_relay_configured(initial_cfg),
                syncing: false,
                dirty: initial_cfg.local_dirty,
                last_sync_at: initial_cfg.last_sync_at,
                last_error_code: initial_cfg.last_error_code.clone(),
                last_error_message: initial_cfg.last_error_message.clone(),
                last_error_at: initial_cfg.last_error_at,
                backoff_index: 0,
                next_retry_at: None,
                applied_revision: 0,
                dirty_seq: if initial_cfg.local_dirty { 1 } else { 0 },
            }),
            active_cancel: Mutex::new(None),
            notify: Arc::new(Notify::new()),
            stopped: AtomicBool::new(false),
        })
    }

    /// 主动打断当前正在进行的同步请求（如用户切换了服务器地址或手动点击取消）。
    pub fn cancel_active_sync(&self) -> bool {
        let cancel_handle = {
            let mut slot = self
                .active_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            slot.take()
        };
        if let Some(handle) = cancel_handle {
            handle.notify_waiters();
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.syncing = false;
            g.next_retry_at = None;
            info!("已主动取消进行中的中继同步任务");
            true
        } else {
            false
        }
    }

    /// 启动后台防抖与指数退避重试任务（需在 Tokio 运行时内调用）。
    pub fn spawn_background_worker(self: &Arc<Self>) {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            me.background_loop().await;
        });
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn refresh_from_config(&self, cfg: &RelayConfig) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.mode = cfg.mode.clone();
        g.configured = is_relay_configured(cfg);
        g.last_sync_at = cfg.last_sync_at;
        g.dirty = cfg.local_dirty;
        g.last_error_code = cfg.last_error_code.clone();
        g.last_error_message = cfg.last_error_message.clone();
        g.last_error_at = cfg.last_error_at;
        if g.configured && g.dirty {
            g.dirty_seq = g.dirty_seq.wrapping_add(1);
            drop(g);
            self.notify.notify_one();
        }
    }

    pub fn status(&self) -> SyncStatusSnapshot {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        SyncStatusSnapshot {
            mode: g.mode.clone(),
            configured: g.configured,
            syncing: g.syncing,
            dirty: g.dirty,
            last_sync_at: g.last_sync_at,
            last_error_code: g.last_error_code.clone(),
            last_error_message: g.last_error_message.clone(),
            last_error_at: g.last_error_at,
            next_retry_at: g.next_retry_at,
            applied_revision: g.applied_revision,
        }
    }

    /// 本地发生任何需要跨端同步的写操作后调用：立即标记 dirty 并重置 8 秒防抖计时器。
    pub fn mark_dirty(&self) {
        let should_persist = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let was_dirty = g.dirty;
            g.dirty = true;
            g.dirty_seq = g.dirty_seq.wrapping_add(1);
            // 新的用户修改重置退避时间，让防抖到期后能立刻再试一次
            g.next_retry_at = None;
            !was_dirty
        };

        if should_persist {
            let db = self.db.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    if let Ok(conn) = db.get_conn() {
                        if let Ok(mut cfg) = load_relay_config(&conn) {
                            if !cfg.local_dirty {
                                cfg.local_dirty = true;
                                let _ = save_relay_config(&conn, &cfg);
                            }
                        }
                    }
                });
            }
        }
        self.notify.notify_one();
    }

    /// 串行执行一次中继同步（手动点击、防抖自动推、前台心跳共用同一把并发互斥锁）。
    pub async fn run_sync_now(&self, trigger: &'static str) -> CoreResult<RelaySyncReport> {
        let _guard = self.sync_lock.lock().await;

        let db = self.db.clone();
        let mut cfg = tokio::task::spawn_blocking(move || {
            let conn = db.get_conn()?;
            load_relay_config(&conn)
        })
        .await??;

        let configured = is_relay_configured(&cfg);
        if cfg.mode == RelayMode::Off {
            self.refresh_from_config(&cfg);
            return Err(CoreError::InvalidInput(
                "云同步与离线中转当前处于关闭状态".to_string(),
            ));
        }

        let start_dirty_seq = {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.mode = cfg.mode.clone();
            g.configured = configured;
            g.syncing = true;
            // 确保把内存里的 dirty 状态带入本次执行
            if g.dirty {
                cfg.local_dirty = true;
            }
            g.dirty_seq
        };

        let cancel_notify = Arc::new(Notify::new());
        {
            let mut slot = self
                .active_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            *slot = Some(Arc::clone(&cancel_notify));
        }

        let sync_fut = async {
            match cfg.mode {
                RelayMode::Off => unreachable!(),
                RelayMode::Cloud => {
                    run_cloud_relay_sync(self.db.clone(), self.thumb_cache.clone(), cfg).await
                }
                RelayMode::Folder => {
                    let db_f = self.db.clone();
                    let cache_f = self.thumb_cache.clone();
                    tokio::task::spawn_blocking(move || {
                        let mut conn = db_f.get_conn()?;
                        let rep = run_folder_relay_sync(&mut conn, &cache_f, &mut cfg)?;
                        cfg.local_dirty = false;
                        cfg.last_error_code = None;
                        cfg.last_error_message = None;
                        cfg.last_error_at = None;
                        save_relay_config(&conn, &cfg)?;
                        Ok::<_, CoreError>(rep)
                    })
                    .await?
                }
                RelayMode::Webdav => {
                    run_webdav_relay_sync(self.db.clone(), self.thumb_cache.clone(), cfg).await
                }
            }
        };

        let result_opt = tokio::select! {
            biased;
            _ = cancel_notify.notified() => None,
            res = sync_fut => Some(res),
        };

        {
            let mut slot = self
                .active_cancel
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if slot
                .as_ref()
                .is_some_and(|cur| Arc::ptr_eq(cur, &cancel_notify))
            {
                *slot = None;
            }
        }

        let Some(result) = result_opt else {
            let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.syncing = false;
            g.next_retry_at = None;
            return Err(CoreError::Sync("已取消当前同步".to_string()));
        };

        match result {
            Ok(report) => {
                let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.syncing = false;
                // 若同步过程中用户又产生了新改动，保持 dirty=true 让防抖再推一次
                if g.dirty_seq == start_dirty_seq {
                    g.dirty = false;
                }
                g.backoff_index = 0;
                g.next_retry_at = None;
                if !report.partial_failure {
                    g.last_sync_at = report.synced_at;
                    g.last_error_code = None;
                    g.last_error_message = None;
                    g.last_error_at = None;
                } else if let Some(first) = report.skipped_peers.first() {
                    g.last_error_code = Some("partial_peer_failure".to_string());
                    g.last_error_message = Some(format!(
                        "部分设备包拉取失败（{}：{}），下次将自动重试",
                        first.filename, first.reason
                    ));
                    g.last_error_at = Some(now_unix_ms());
                }
                if report.total_applied() > 0 {
                    g.applied_revision = g.applied_revision.wrapping_add(1);
                }
                debug!(
                    trigger,
                    applied = report.total_applied(),
                    skipped_peers = report.skipped_unchanged_peers,
                    skipped_upload = report.skipped_upload,
                    "中继同步完成"
                );
                Ok(report)
            }
            Err(err) => {
                let (code, msg) = classify_cloud_sync_error(&err.to_string());
                let now = now_unix_ms();
                {
                    let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.syncing = false;
                    g.last_error_code = Some(code.to_string());
                    g.last_error_message = Some(msg.clone());
                    g.last_error_at = Some(now);
                    let step = BACKOFF_STEPS_SECS
                        .get(g.backoff_index)
                        .copied()
                        .unwrap_or(900);
                    g.backoff_index = (g.backoff_index + 1).min(BACKOFF_STEPS_SECS.len() - 1);
                    // 仅当有待推送改动且并非口令/证书/时钟配置错误时自动退避重试
                    if g.dirty
                        && !matches!(code, "auth_failed" | "tls_pin_mismatch" | "clock_skew")
                    {
                        g.next_retry_at = Some(now + (step as i64) * 1000);
                    } else {
                        g.next_retry_at = None;
                    }
                }
                warn!(trigger, code, error = %msg, "中继同步失败");
                Err(err)
            }
        }
    }

    /// 应用退出前的快速兜底推送（若有未推送改动，最多等待 2.5 秒，绝不卡死退出）。
    pub async fn flush_before_shutdown(&self) {
        let need_flush = {
            let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.configured && g.dirty && g.mode != RelayMode::Off
        };
        if !need_flush {
            return;
        }
        info!("检测到未推送的本地同步改动，退出前尝试快速兜底同步");
        let _ = tokio::time::timeout(Duration::from_millis(2500), self.run_sync_now("shutdown"))
            .await;
    }

    async fn background_loop(self: Arc<Self>) {
        loop {
            if self.stopped.load(Ordering::SeqCst) {
                break;
            }

            let (should_run_now, wait_duration) = {
                let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !g.configured || g.mode == RelayMode::Off || !g.dirty {
                    (false, None)
                } else if let Some(retry_at) = g.next_retry_at {
                    let now = now_unix_ms();
                    if retry_at > now {
                        (false, Some(Duration::from_millis((retry_at - now) as u64)))
                    } else {
                        (true, None)
                    }
                } else {
                    (true, None)
                }
            };

            if !should_run_now {
                if let Some(dur) = wait_duration {
                    tokio::select! {
                        _ = self.notify.notified() => {},
                        _ = tokio::time::sleep(dur) => {},
                    }
                } else {
                    self.notify.notified().await;
                }
                continue;
            }

            // 8 秒防抖：期间每次收到新的 mark_dirty 通知都会重置等待，直到停手满 8 秒
            let mut seq_before = {
                let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.dirty_seq
            };
            loop {
                if self.stopped.load(Ordering::SeqCst) {
                    return;
                }
                let notified = tokio::select! {
                    _ = self.notify.notified() => true,
                    _ = tokio::time::sleep(DEBOUNCE_DURATION) => false,
                };
                if !notified {
                    break;
                }
                let current_seq = {
                    let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    g.dirty_seq
                };
                if current_seq != seq_before {
                    seq_before = current_seq;
                    continue;
                }
            }

            if self.stopped.load(Ordering::SeqCst) {
                break;
            }

            let still_ready = {
                let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                g.configured && g.mode != RelayMode::Off && g.dirty
            };
            if still_ready {
                let _ = self.run_sync_now("debounced_dirty").await;
            }
        }
    }
}
