use std::{
    cmp::Ordering,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use tracing::{info, warn};

use crate::{
    db::Database,
    error::{CoreError, CoreResult},
    now_unix_ms,
};

pub const GITHUB_REPO_URL: &str = "https://github.com/Kurashift/Mienna-pc";
pub const GITHUB_RELEASES_URL: &str = "https://github.com/Kurashift/Mienna-pc/releases";
const GITHUB_LATEST_API: &str = "https://api.github.com/repos/Kurashift/Mienna-pc/releases/latest";
const GITHUB_LATEST_WEB_URL: &str = "https://github.com/Kurashift/Mienna-pc/releases/latest";
const GITHUB_RAW_BASE_URL: &str = "https://raw.githubusercontent.com/Kurashift/Mienna-pc";
const UPDATER_PREFS_KEY: &str = "updater_prefs";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdaterPrefs {
    #[serde(default = "default_auto_check")]
    pub auto_check: bool,
    #[serde(default)]
    pub ignored_version: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<i64>,
}

fn default_auto_check() -> bool {
    true
}

impl Default for UpdaterPrefs {
    fn default() -> Self {
        Self {
            auto_check: true,
            ignored_version: None,
            last_checked_at: None,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdaterPrefsPatch {
    pub auto_check: Option<bool>,
    /// 传入 `Some("")` 清空忽略版本；传入 `Some("0.1.3")` 忽略该版本；传入 `None` 不修改。
    pub ignored_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseInfo {
    pub version: String,
    pub tag_name: String,
    pub name: String,
    pub body: String,
    pub html_url: String,
    pub published_at: Option<String>,
    pub asset_name: Option<String>,
    pub asset_url: Option<String>,
    pub asset_size: Option<u64>,
    pub sha256_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DownloadState {
    #[default]
    Idle,
    Downloading {
        version: String,
        asset_name: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        speed_bps: u64,
    },
    Verifying {
        version: String,
        asset_name: String,
    },
    Ready {
        version: String,
        asset_name: String,
        file_path: String,
        file_size: u64,
        verified_sha256: bool,
    },
    Error {
        version: String,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdaterSnapshot {
    pub current_version: String,
    pub repo_url: String,
    pub releases_url: String,
    pub auto_check: bool,
    pub ignored_version: Option<String>,
    pub last_checked_at: Option<i64>,
    pub update_available: bool,
    pub is_ignored: bool,
    pub latest_release: Option<ReleaseInfo>,
    pub download: DownloadState,
}

#[derive(Debug, Deserialize)]
struct GithubReleaseAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct GithubReleasePayload {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: String,
    published_at: Option<String>,
    draft: Option<bool>,
    prerelease: Option<bool>,
    #[serde(default)]
    assets: Vec<GithubReleaseAsset>,
}

struct UpdaterInner {
    prefs: UpdaterPrefs,
    latest_release: Option<ReleaseInfo>,
    download: DownloadState,
    download_id: u64,
    cancel_tx: Option<watch::Sender<bool>>,
}

pub struct UpdaterRuntime {
    updates_dir: PathBuf,
    inner: Mutex<UpdaterInner>,
}

impl UpdaterRuntime {
    pub fn new(updates_dir: PathBuf, prefs: UpdaterPrefs) -> Self {
        Self {
            updates_dir,
            inner: Mutex::new(UpdaterInner {
                prefs,
                latest_release: None,
                download: DownloadState::Idle,
                download_id: 0,
                cancel_tx: None,
            }),
        }
    }

    pub fn current_version() -> &'static str {
        env!("CARGO_PKG_VERSION")
    }

    pub fn snapshot(&self) -> UpdaterSnapshot {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let current = Self::current_version().to_string();
        let update_available = guard
            .latest_release
            .as_ref()
            .is_some_and(|rel| is_newer_version(&current, &rel.version));
        let is_ignored = match (&guard.latest_release, &guard.prefs.ignored_version) {
            (Some(rel), Some(ignored)) if update_available => {
                normalize_version(&rel.version) == normalize_version(ignored)
            }
            _ => false,
        };

        UpdaterSnapshot {
            current_version: current,
            repo_url: GITHUB_REPO_URL.to_string(),
            releases_url: GITHUB_RELEASES_URL.to_string(),
            auto_check: guard.prefs.auto_check,
            ignored_version: guard.prefs.ignored_version.clone(),
            last_checked_at: guard.prefs.last_checked_at,
            update_available,
            is_ignored,
            latest_release: guard.latest_release.clone(),
            download: guard.download.clone(),
        }
    }

    pub fn update_prefs(&self, db: &Database, patch: UpdaterPrefsPatch) -> CoreResult<UpdaterSnapshot> {
        let next_prefs = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(auto) = patch.auto_check {
                guard.prefs.auto_check = auto;
            }
            if let Some(raw_ignored) = patch.ignored_version {
                let normalized = normalize_version(&raw_ignored);
                guard.prefs.ignored_version = if normalized.is_empty() {
                    None
                } else {
                    Some(normalized)
                };
            }
            guard.prefs.clone()
        };

        let conn = db.get_conn()?;
        save_updater_prefs(&conn, &next_prefs)?;
        Ok(self.snapshot())
    }

    /// 检查 GitHub Releases 最新稳定版本。
    pub async fn check_for_updates(&self, db: &Database) -> CoreResult<UpdaterSnapshot> {
        let client = build_updater_http_client(Duration::from_secs(15))?;
        let resp = client
            .get(GITHUB_LATEST_API)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .await
            .map_err(|e| CoreError::InvalidInput(format!("无法连接更新服务器: {e}")))?;

        let checked_at = now_unix_ms();

        // 仓库尚未发布任何 Release 时按「已是最新版本」温和返回
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            let prefs_to_save = {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.prefs.last_checked_at = Some(checked_at);
                guard.latest_release = None;
                guard.prefs.clone()
            };
            let db_clone = db.clone();
            tokio::task::spawn_blocking(move || {
                let conn = db_clone.get_conn()?;
                save_updater_prefs(&conn, &prefs_to_save)
            })
            .await??;
            return Ok(self.snapshot());
        }

        let release = if matches!(
            resp.status(),
            reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS
        ) {
            let status_code = resp.status().as_u16();
            warn!(
                status = status_code,
                "GitHub Releases API 触发匿名限流，自动回退至网页重定向与静态附件链路"
            );
            fetch_latest_release_via_web_fallback(&client)
                .await
                .map_err(|fallback_err| {
                    CoreError::InvalidInput(format!(
                        "GitHub 接口限流（HTTP {status_code}），备用链路也未能连通（{fallback_err}），请切换代理节点或稍后重试"
                    ))
                })?
        } else if !resp.status().is_success() {
            return Err(CoreError::InvalidInput(format!(
                "检查更新失败（HTTP {}）",
                resp.status().as_u16()
            )));
        } else {
            let payload: GithubReleasePayload = resp
                .json()
                .await
                .map_err(|e| CoreError::InvalidInput(format!("解析版本信息失败: {e}")))?;

            if payload.draft.unwrap_or(false) || payload.prerelease.unwrap_or(false) {
                None
            } else {
                Some(build_release_info(payload))
            }
        };

        let recovered_ready = match release.as_ref() {
            Some(rel) if is_newer_version(Self::current_version(), &rel.version) => {
                try_recover_cached_installer(&self.updates_dir, rel).await
            }
            _ => None,
        };

        let prefs_to_save = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.prefs.last_checked_at = Some(checked_at);

            // 若之前 Ready 的是旧版本而现在已有更新版本，或不再有可用更新，则重置为 Idle
            if let DownloadState::Ready { ref version, .. } = guard.download {
                let matches_latest = release
                    .as_ref()
                    .is_some_and(|rel| normalize_version(&rel.version) == normalize_version(version));
                if !matches_latest {
                    guard.download = DownloadState::Idle;
                }
            }

            if matches!(guard.download, DownloadState::Idle | DownloadState::Error { .. }) {
                if let Some(ready_state) = recovered_ready {
                    guard.download = ready_state;
                }
            }

            guard.latest_release = release;
            guard.prefs.clone()
        };

        let db_clone = db.clone();
        tokio::task::spawn_blocking(move || {
            let conn = db_clone.get_conn()?;
            save_updater_prefs(&conn, &prefs_to_save)
        })
        .await??;

        Ok(self.snapshot())
    }

    /// 启动端内后台流式下载（支持进度轮询、取消与可选 SHA-256 校验）。
    pub fn start_download(self: &Arc<Self>) -> CoreResult<UpdaterSnapshot> {
        let release = {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(
                guard.download,
                DownloadState::Downloading { .. } | DownloadState::Verifying { .. }
            ) {
                return Ok(self.snapshot());
            }
            guard
                .latest_release
                .clone()
                .ok_or_else(|| CoreError::NotFound("请先检查更新".to_string()))?
        };

        if !is_newer_version(Self::current_version(), &release.version) {
            return Err(CoreError::InvalidInput("当前已是最新版本".to_string()));
        }

        let asset_name_raw = release
            .asset_name
            .clone()
            .ok_or_else(|| CoreError::NotFound("该版本未提供 Windows 安装包".to_string()))?;
        let asset_url = release
            .asset_url
            .clone()
            .ok_or_else(|| CoreError::NotFound("安装包下载地址缺失".to_string()))?;

        if !asset_url.starts_with("https://") {
            return Err(CoreError::InvalidInput(
                "仅允许通过 HTTPS 下载更新包".to_string(),
            ));
        }

        let safe_name = sanitize_asset_filename(&asset_name_raw)
            .ok_or_else(|| CoreError::InvalidInput("安装包文件名不合法".to_string()))?;

        fs::create_dir_all(&self.updates_dir)?;
        let final_path = self.updates_dir.join(&safe_name);

        let (cancel_tx, cancel_rx) = watch::channel(false);
        let task_id = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(
                guard.download,
                DownloadState::Downloading { .. } | DownloadState::Verifying { .. }
            ) {
                return Ok(self.snapshot());
            }
            guard.download_id = guard.download_id.wrapping_add(1);
            let id = guard.download_id;
            guard.cancel_tx = Some(cancel_tx);
            guard.download = DownloadState::Downloading {
                version: release.version.clone(),
                asset_name: safe_name.clone(),
                downloaded_bytes: 0,
                total_bytes: release.asset_size,
                speed_bps: 0,
            };
            id
        };

        // 每次下载使用独立 .part 文件名，避免取消后立即重试时新旧任务争抢或误删临时文件
        let part_path = self.updates_dir.join(format!("{safe_name}.{task_id}.part"));

        let runtime = Arc::clone(self);
        let version = release.version.clone();
        let expected_size = release.asset_size;
        let sha256_url = release.sha256_url.clone();

        tokio::spawn(async move {
            let result = run_download_task(
                Arc::clone(&runtime),
                task_id,
                version.clone(),
                safe_name.clone(),
                asset_url,
                sha256_url,
                expected_size,
                final_path,
                part_path.clone(),
                cancel_rx,
            )
            .await;

            // 先清理本任务专属的临时文件（若尚未重命名落盘）
            if !matches!(result, Ok(DownloadOutcome::Ready(_))) {
                let _ = fs::remove_file(&part_path);
            }

            finish_download_task(&runtime, task_id, version, result);
        });

        Ok(self.snapshot())
    }

    pub fn cancel_download(&self) -> UpdaterSnapshot {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // 递增 download_id，使正在退出的旧异步任务彻底失去写状态权限
        guard.download_id = guard.download_id.wrapping_add(1);
        if let Some(tx) = guard.cancel_tx.take() {
            let _ = tx.send(true);
        }
        if matches!(
            guard.download,
            DownloadState::Downloading { .. } | DownloadState::Verifying { .. }
        ) {
            guard.download = DownloadState::Idle;
        }
        drop(guard);
        self.snapshot()
    }

    /// 供桌面壳安装前校验：仅返回当前处于 `Ready` 状态、且确实位于 `updates_dir` 内的安装包路径。
    pub fn ready_installer_path(&self) -> Option<PathBuf> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let DownloadState::Ready { ref file_path, .. } = guard.download else {
            return None;
        };
        let candidate = PathBuf::from(file_path);
        if !candidate.is_file() {
            return None;
        }
        let canon_dir = fs::canonicalize(&self.updates_dir).ok()?;
        let canon_file = fs::canonicalize(&candidate).ok()?;
        if !canon_file.starts_with(&canon_dir) {
            return None;
        }
        let ext = canon_file
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())?;
        if ext != "exe" && ext != "msi" {
            return None;
        }
        // Windows 上 canonicalize 会带 `\\?\` 扩展路径前缀，explorer.exe 无法识别，需剥离后再返回
        Some(strip_windows_verbatim_prefix(canon_file))
    }
}

fn strip_windows_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(s) = path.to_str() {
            if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{unc}"));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

/// 检查本地缓存安装包是否可安全复用：
/// - 若 Release 提供了 `.sha256`，必须通过 SHA-256 核验才恢复为 Ready（不匹配则删掉坏包，拉取失败则保持 Idle）；
/// - 若 Release 未提供 `.sha256`，则仅在文件大小一致时恢复。
async fn try_recover_cached_installer(
    updates_dir: &Path,
    rel: &ReleaseInfo,
) -> Option<DownloadState> {
    let (Some(name), Some(expected_size)) = (&rel.asset_name, rel.asset_size) else {
        return None;
    };
    let safe = sanitize_asset_filename(name)?;
    let existing = updates_dir.join(&safe);
    let meta = fs::metadata(&existing).ok()?;
    if !meta.is_file() || meta.len() != expected_size {
        return None;
    }

    if let Some(ref sum_url) = rel.sha256_url {
        if !sum_url.starts_with("https://") {
            return None;
        }
        let expected_hex = match fetch_expected_sha256(sum_url).await {
            Ok(hex) => hex,
            Err(err) => {
                warn!(error = %err, "检查缓存安装包校验值失败，暂不直接复用");
                return None;
            }
        };
        let path_for_hash = existing.clone();
        let actual_hex = tokio::task::spawn_blocking(move || compute_file_sha256(&path_for_hash))
            .await
            .ok()?
            .ok()?;
        if !actual_hex.eq_ignore_ascii_case(&expected_hex) {
            warn!(
                path = %existing.display(),
                "本地缓存安装包 SHA-256 不匹配，已清理"
            );
            let _ = fs::remove_file(&existing);
            return None;
        }
        return Some(DownloadState::Ready {
            version: rel.version.clone(),
            asset_name: safe,
            file_path: existing.display().to_string(),
            file_size: meta.len(),
            verified_sha256: true,
        });
    }

    Some(DownloadState::Ready {
        version: rel.version.clone(),
        asset_name: safe,
        file_path: existing.display().to_string(),
        file_size: meta.len(),
        verified_sha256: false,
    })
}

fn is_active_download_task(runtime: &UpdaterRuntime, task_id: u64) -> bool {
    let guard = runtime.inner.lock().unwrap_or_else(|e| e.into_inner());
    guard.download_id == task_id
}

fn finish_download_task(
    runtime: &UpdaterRuntime,
    task_id: u64,
    version: String,
    result: Result<DownloadOutcome, String>,
) {
    let mut guard = runtime.inner.lock().unwrap_or_else(|e| e.into_inner());
    if guard.download_id != task_id {
        return;
    }
    guard.cancel_tx = None;
    match result {
        Ok(DownloadOutcome::Ready(ready_state)) => {
            guard.download = ready_state;
        }
        Ok(DownloadOutcome::Cancelled) => {
            guard.download = DownloadState::Idle;
        }
        Err(err) => {
            warn!(error = %err, version = %version, "更新包下载失败");
            guard.download = DownloadState::Error {
                version,
                message: err,
            };
        }
    }
}

enum DownloadOutcome {
    Ready(DownloadState),
    Cancelled,
}

#[allow(clippy::too_many_arguments)]
async fn run_download_task(
    runtime: Arc<UpdaterRuntime>,
    task_id: u64,
    version: String,
    asset_name: String,
    asset_url: String,
    sha256_url: Option<String>,
    expected_size: Option<u64>,
    final_path: PathBuf,
    part_path: PathBuf,
    cancel_rx: watch::Receiver<bool>,
) -> Result<DownloadOutcome, String> {
    // 若目标文件已完整存在，优先复用；若发布页提供了 .sha256 则必须严格校验通过才可复用
    if let (Ok(meta), Some(exp_size)) = (fs::metadata(&final_path), expected_size) {
        if meta.is_file() && meta.len() == exp_size {
            let mut verified = false;
            if let Some(ref sum_url) = sha256_url {
                if sum_url.starts_with("https://") {
                    if !set_verifying(&runtime, task_id, &version, &asset_name) {
                        return Ok(DownloadOutcome::Cancelled);
                    }
                    let expected_hex = fetch_expected_sha256(sum_url).await?;
                    if *cancel_rx.borrow() || !is_active_download_task(&runtime, task_id) {
                        return Ok(DownloadOutcome::Cancelled);
                    }
                    let path_for_hash = final_path.clone();
                    let actual_hex =
                        tokio::task::spawn_blocking(move || compute_file_sha256(&path_for_hash))
                            .await
                            .map_err(|e| format!("校验任务异常: {e}"))??;
                    if actual_hex.eq_ignore_ascii_case(&expected_hex) {
                        verified = true;
                    } else {
                        warn!(path = %final_path.display(), "旧安装包校验不通过，准备重新下载");
                        let _ = fs::remove_file(&final_path);
                    }
                }
            }
            if final_path.is_file() {
                if *cancel_rx.borrow() || !is_active_download_task(&runtime, task_id) {
                    return Ok(DownloadOutcome::Cancelled);
                }
                info!(path = %final_path.display(), verified, "复用已下载的更新安装包");
                return Ok(DownloadOutcome::Ready(DownloadState::Ready {
                    version,
                    asset_name,
                    file_path: final_path.display().to_string(),
                    file_size: exp_size,
                    verified_sha256: verified,
                }));
            }
        }
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .user_agent(format!("Mienna/{}", UpdaterRuntime::current_version()))
        .build()
        .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

    let mut resp = client
        .get(&asset_url)
        .send()
        .await
        .map_err(|e| format!("下载连接失败: {e}"))?;

    if *cancel_rx.borrow() || !is_active_download_task(&runtime, task_id) {
        return Ok(DownloadOutcome::Cancelled);
    }

    if !resp.status().is_success() {
        return Err(format!("下载失败（HTTP {}）", resp.status().as_u16()));
    }

    let total_bytes = resp.content_length().or(expected_size);
    let mut file = File::create(&part_path).map_err(|e| format!("创建临时安装包失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let started_at = Instant::now();
    let mut last_report = Instant::now();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取下载数据失败: {e}"))?
    {
        if *cancel_rx.borrow() || !is_active_download_task(&runtime, task_id) {
            drop(file);
            return Ok(DownloadOutcome::Cancelled);
        }

        file.write_all(&chunk)
            .map_err(|e| format!("写入临时安装包失败: {e}"))?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;

        let now = Instant::now();
        if now.duration_since(last_report) >= Duration::from_millis(120)
            || total_bytes.is_some_and(|t| downloaded >= t)
        {
            let elapsed = now.duration_since(started_at).as_secs_f64().max(0.05);
            let speed_bps = (downloaded as f64 / elapsed) as u64;
            let mut guard = runtime.inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.download_id != task_id {
                drop(guard);
                drop(file);
                return Ok(DownloadOutcome::Cancelled);
            }
            guard.download = DownloadState::Downloading {
                version: version.clone(),
                asset_name: asset_name.clone(),
                downloaded_bytes: downloaded,
                total_bytes,
                speed_bps,
            };
            last_report = now;
        }
    }

    if *cancel_rx.borrow() || !is_active_download_task(&runtime, task_id) {
        drop(file);
        return Ok(DownloadOutcome::Cancelled);
    }

    file.flush()
        .map_err(|e| format!("刷新安装包缓冲区失败: {e}"))?;
    drop(file);

    if let Some(exp) = total_bytes {
        if downloaded != exp {
            return Err(format!(
                "安装包大小不完整（已下载 {} / 期望 {} 字节）",
                downloaded, exp
            ));
        }
    }

    let mut verified_sha256 = false;
    if let Some(ref sum_url) = sha256_url {
        if sum_url.starts_with("https://") {
            if !set_verifying(&runtime, task_id, &version, &asset_name) {
                return Ok(DownloadOutcome::Cancelled);
            }
            let expected_hex = fetch_expected_sha256(sum_url).await?;
            let actual_hex = hex_encode(&hasher.finalize());
            if !actual_hex.eq_ignore_ascii_case(&expected_hex) {
                return Err("安装包 SHA-256 校验未通过，请重试".to_string());
            }
            verified_sha256 = true;
        }
    }

    // 落盘前再次确认本任务仍为当前有效下载，避免已取消的旧任务覆写新文件
    if *cancel_rx.borrow() || !is_active_download_task(&runtime, task_id) {
        return Ok(DownloadOutcome::Cancelled);
    }

    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    fs::rename(&part_path, &final_path).map_err(|e| format!("保存安装包失败: {e}"))?;

    info!(
        version = %version,
        path = %final_path.display(),
        bytes = downloaded,
        verified_sha256,
        "更新安装包下载完成"
    );

    Ok(DownloadOutcome::Ready(DownloadState::Ready {
        version,
        asset_name,
        file_path: final_path.display().to_string(),
        file_size: downloaded,
        verified_sha256,
    }))
}

fn set_verifying(
    runtime: &UpdaterRuntime,
    task_id: u64,
    version: &str,
    asset_name: &str,
) -> bool {
    let mut guard = runtime.inner.lock().unwrap_or_else(|e| e.into_inner());
    if guard.download_id != task_id {
        return false;
    }
    guard.download = DownloadState::Verifying {
        version: version.to_string(),
        asset_name: asset_name.to_string(),
    };
    true
}

fn build_updater_http_client(timeout: Duration) -> CoreResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .user_agent(format!("Mienna/{}", UpdaterRuntime::current_version()))
        .build()
        .map_err(|e| CoreError::InvalidInput(format!("初始化网络客户端失败: {e}")))
}

fn build_updater_no_redirect_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(format!("Mienna/{}", UpdaterRuntime::current_version()))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

fn extract_tag_from_release_location(location: &str) -> Option<String> {
    let (_, after) = location.split_once("/releases/tag/")?;
    let tag = after
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_end_matches('/');
    if tag.is_empty() || tag.contains('/') || tag.contains("..") {
        return None;
    }
    Some(tag.to_string())
}

fn strip_markdown_h1_heading(raw: &str) -> String {
    let trimmed = raw.trim_start_matches('\u{feff}');
    let mut lines = trimmed.lines().peekable();
    if let Some(first) = lines.peek() {
        if first.trim_start().starts_with("# ") {
            lines.next();
            while let Some(next) = lines.peek() {
                if next.trim().is_empty() {
                    lines.next();
                } else {
                    break;
                }
            }
        }
    }
    lines.collect::<Vec<_>>().join("\n").trim().to_string()
}

/// 当 `api.github.com` 因共享代理出口 IP 触发 60 次/小时匿名限流（HTTP 403/429）时，
/// 改走不受 API 限流约束的 `github.com/.../releases/latest` 302 重定向 + `.sha256` 校验文件 + `raw.githubusercontent.com` 发布正文。
async fn fetch_latest_release_via_web_fallback(
    client: &reqwest::Client,
) -> Result<Option<ReleaseInfo>, String> {
    let no_redirect = build_updater_no_redirect_client(Duration::from_secs(15))?;
    let redir_resp = no_redirect
        .get(GITHUB_LATEST_WEB_URL)
        .send()
        .await
        .map_err(|e| format!("无法获取最新版本跳转: {e}"))?;

    if redir_resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }

    let location = redir_resp
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let Some(loc) = location else {
        return Err(format!("跳转响应缺少 Location（HTTP {}）", redir_resp.status().as_u16()));
    };

    let Some(tag_name) = extract_tag_from_release_location(&loc) else {
        // 仓库尚无任何正式 Release 时 GitHub 会重定向回 /releases
        if loc.trim_end_matches('/').ends_with("/releases") {
            return Ok(None);
        }
        return Err(format!("无法从重定向地址解析版本标签: {loc}"));
    };

    let version = normalize_version(&tag_name);
    let asset_name = format!("Mienna-{version}-windows-x64-setup.exe");
    let asset_url = format!("{GITHUB_RELEASES_URL}/download/{tag_name}/{asset_name}");
    let sha256_url = format!("{asset_url}.sha256");
    let html_url = format!("{GITHUB_RELEASES_URL}/tag/{tag_name}");

    // 通过 .sha256 文件确认该版本 Windows 安装包已实际上传；缺失时仍可展示版本信息但引导网页查看
    let sha256_exists = match client.get(&sha256_url).send().await {
        Ok(r) if r.status().is_success() => r
            .text()
            .await
            .ok()
            .and_then(|t| parse_sha256_text(&t))
            .is_some(),
        _ => false,
    };

    let asset_size = if sha256_exists {
        client
            .head(&asset_url)
            .send()
            .await
            .ok()
            .filter(|r| r.status().is_success())
            .and_then(|r| r.content_length())
    } else {
        None
    };

    let mut body = String::new();
    for git_ref in ["main", tag_name.as_str()] {
        let notes_url = format!("{GITHUB_RAW_BASE_URL}/{git_ref}/docs/release-post-{tag_name}.md");
        if let Ok(r) = client.get(&notes_url).send().await {
            if r.status().is_success() {
                if let Ok(text) = r.text().await {
                    let stripped = strip_markdown_h1_heading(&text);
                    if !stripped.is_empty() {
                        body = stripped;
                        break;
                    }
                }
            }
        }
    }

    Ok(Some(ReleaseInfo {
        version,
        name: format!("Mienna {tag_name}"),
        tag_name,
        body,
        html_url,
        published_at: None,
        asset_name: sha256_exists.then_some(asset_name),
        asset_url: sha256_exists.then_some(asset_url),
        asset_size,
        sha256_url: sha256_exists.then_some(sha256_url),
    }))
}

async fn fetch_expected_sha256(url: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("Mienna/{}", UpdaterRuntime::current_version()))
        .build()
        .map_err(|e| format!("初始化校验请求失败: {e}"))?;
    let text = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("拉取校验文件失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("拉取校验文件失败: {e}"))?
        .text()
        .await
        .map_err(|e| format!("读取校验文件失败: {e}"))?;

    parse_sha256_text(&text).ok_or_else(|| "校验文件格式无效".to_string())
}

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| format!("打开安装包失败: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取安装包失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn parse_sha256_text(text: &str) -> Option<String> {
    for token in text.split_whitespace() {
        let trimmed = token.trim();
        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(trimmed.to_ascii_lowercase());
        }
    }
    None
}

fn build_release_info(payload: GithubReleasePayload) -> ReleaseInfo {
    let version = normalize_version(&payload.tag_name);
    let picked = pick_windows_asset(&payload.assets);
    let sha256_url = picked.and_then(|asset| {
        let target = format!("{}.sha256", asset.name).to_ascii_lowercase();
        payload
            .assets
            .iter()
            .find(|a| a.name.to_ascii_lowercase() == target)
            .map(|a| a.browser_download_url.clone())
    });

    ReleaseInfo {
        version,
        tag_name: payload.tag_name.clone(),
        name: payload
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Mienna {}", payload.tag_name)),
        body: payload.body.unwrap_or_default().trim().to_string(),
        html_url: payload.html_url,
        published_at: payload.published_at,
        asset_name: picked.map(|a| a.name.clone()),
        asset_url: picked.map(|a| a.browser_download_url.clone()),
        asset_size: picked.map(|a| a.size),
        sha256_url,
    }
}

fn pick_windows_asset(assets: &[GithubReleaseAsset]) -> Option<&GithubReleaseAsset> {
    let candidates: Vec<&GithubReleaseAsset> = assets
        .iter()
        .filter(|a| {
            let lower = a.name.to_ascii_lowercase();
            (lower.ends_with(".exe") || lower.ends_with(".msi"))
                && !lower.contains("relay")
                && a.browser_download_url.starts_with("https://")
        })
        .collect();

    candidates
        .iter()
        .copied()
        .find(|a| {
            let lower = a.name.to_ascii_lowercase();
            lower.ends_with(".exe")
                && (lower.contains("setup") || lower.contains("x64") || lower.contains("nsis"))
        })
        .or_else(|| {
            candidates
                .iter()
                .copied()
                .find(|a| a.name.to_ascii_lowercase().ends_with(".exe"))
        })
        .or_else(|| candidates.first().copied())
}

fn sanitize_asset_filename(raw: &str) -> Option<String> {
    let file_name = Path::new(raw).file_name()?.to_str()?.trim();
    if file_name.is_empty()
        || file_name.contains("..")
        || file_name.contains('/')
        || file_name.contains('\\')
    {
        return None;
    }
    let clean: String = file_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
        .collect();
    let lower = clean.to_ascii_lowercase();
    if !lower.ends_with(".exe") && !lower.ends_with(".msi") {
        return None;
    }
    Some(clean)
}

pub fn normalize_version(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['v', 'V'])
        .trim()
        .to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Option<String>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = normalize_version(raw);
    if trimmed.is_empty() {
        return None;
    }
    let no_build = trimmed.split('+').next().unwrap_or(&trimmed);
    let (core, prerelease) = match no_build.split_once('-') {
        Some((c, pre)) if !pre.trim().is_empty() => (c, Some(pre.trim().to_string())),
        _ => (no_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

impl Ord for ParsedSemver {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (&self.prerelease, &other.prerelease) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => a.cmp(b),
            })
    }
}

impl PartialOrd for ParsedSemver {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some(cur), Some(cand)) => cand > cur,
        _ => false,
    }
}

pub fn load_updater_prefs(conn: &Connection) -> CoreResult<UpdaterPrefs> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            [UPDATER_PREFS_KEY],
            |r| r.get(0),
        )
        .optional()?;

    Ok(raw
        .and_then(|s| serde_json::from_str::<UpdaterPrefs>(&s).ok())
        .unwrap_or_default())
}

pub fn save_updater_prefs(conn: &Connection, prefs: &UpdaterPrefs) -> CoreResult<()> {
    let json = serde_json::to_string(prefs)
        .map_err(|e| CoreError::InvalidInput(format!("序列化更新偏好失败: {e}")))?;
    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![UPDATER_PREFS_KEY, json, now],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_prefixes_and_prereleases() {
        assert!(is_newer_version("0.1.2", "0.1.3"));
        assert!(is_newer_version("0.1.2", "v0.1.10"));
        assert!(is_newer_version("0.1.2", "0.2.0"));
        assert!(is_newer_version("0.1.2-beta.1", "0.1.2"));
        assert!(!is_newer_version("0.1.2", "0.1.2"));
        assert!(!is_newer_version("0.1.2", "v0.1.2"));
        assert!(!is_newer_version("0.1.2", "0.1.1"));
        assert!(!is_newer_version("0.1.2", "0.1.2-rc.1"));
    }

    #[test]
    fn windows_asset_picker_prefers_nsis_setup_and_skips_relay() {
        let assets = vec![
            GithubReleaseAsset {
                name: "mienna-relay-linux-x86_64".to_string(),
                browser_download_url: "https://example.com/relay".to_string(),
                size: 100,
            },
            GithubReleaseAsset {
                name: "Mienna_0.1.3_x64-setup.exe".to_string(),
                browser_download_url: "https://example.com/setup.exe".to_string(),
                size: 12_000_000,
            },
            GithubReleaseAsset {
                name: "Mienna_0.1.3_x64-setup.exe.sha256".to_string(),
                browser_download_url: "https://example.com/setup.exe.sha256".to_string(),
                size: 96,
            },
        ];

        let picked = pick_windows_asset(&assets).expect("should pick setup exe");
        assert_eq!(picked.name, "Mienna_0.1.3_x64-setup.exe");

        let info = build_release_info(GithubReleasePayload {
            tag_name: "v0.1.3".to_string(),
            name: Some("Mienna v0.1.3".to_string()),
            body: Some("- 修复若干问题".to_string()),
            html_url: "https://github.com/Kurashift/Mienna-pc/releases/tag/v0.1.3".to_string(),
            published_at: Some("2026-12-21T00:00:00Z".to_string()),
            draft: Some(false),
            prerelease: Some(false),
            assets,
        });
        assert_eq!(info.version, "0.1.3");
        assert_eq!(
            info.sha256_url.as_deref(),
            Some("https://example.com/setup.exe.sha256")
        );
    }

    #[test]
    fn sha256_parser_extracts_digest() {
        let hex = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(
            parse_sha256_text(&format!("{hex}  Mienna_0.1.3_x64-setup.exe\n")).as_deref(),
            Some(hex)
        );
        assert!(parse_sha256_text("invalid").is_none());
    }

    #[test]
    fn sanitize_filename_rejects_traversal_and_non_installers() {
        assert_eq!(
            sanitize_asset_filename("Mienna_0.1.3_x64-setup.exe").as_deref(),
            Some("Mienna_0.1.3_x64-setup.exe")
        );
        assert!(sanitize_asset_filename("mienna-relay-linux-x86_64").is_none());
        assert!(sanitize_asset_filename("../evil.exe").is_some_and(|s| s == "evil.exe"));
        assert!(sanitize_asset_filename("bad.bat").is_none());
    }

    #[test]
    fn ready_installer_path_strips_windows_verbatim_prefix_and_enforces_sandbox() {
        let dir = tempfile::tempdir().unwrap();
        let updates = dir.path().join("updates");
        fs::create_dir_all(&updates).unwrap();
        let setup = updates.join("Mienna_0.1.3_x64-setup.exe");
        fs::write(&setup, b"fake-exe").unwrap();

        let runtime = UpdaterRuntime::new(updates.clone(), UpdaterPrefs::default());
        {
            let mut guard = runtime.inner.lock().unwrap();
            guard.download = DownloadState::Ready {
                version: "0.1.3".to_string(),
                asset_name: "Mienna_0.1.3_x64-setup.exe".to_string(),
                file_path: setup.display().to_string(),
                file_size: 8,
                verified_sha256: true,
            };
        }

        let resolved = runtime
            .ready_installer_path()
            .expect("should return verified installer path");
        assert!(resolved.is_file());
        let resolved_str = resolved.to_string_lossy();
        assert!(
            !resolved_str.starts_with(r"\\?\"),
            "Windows explorer 无法识别 verbatim 前缀: {resolved_str}"
        );

        #[cfg(target_os = "windows")]
        {
            assert_eq!(
                strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\demo\setup.exe")),
                PathBuf::from(r"C:\Users\demo\setup.exe")
            );
            assert_eq!(
                strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\setup.exe")),
                PathBuf::from(r"\\server\share\setup.exe")
            );
        }

        // 越界文件必须被拒绝
        let outside = dir.path().join("outside.exe");
        fs::write(&outside, b"bad").unwrap();
        {
            let mut guard = runtime.inner.lock().unwrap();
            guard.download = DownloadState::Ready {
                version: "0.1.3".to_string(),
                asset_name: "outside.exe".to_string(),
                file_path: outside.display().to_string(),
                file_size: 3,
                verified_sha256: true,
            };
        }
        assert!(runtime.ready_installer_path().is_none());
    }

    #[test]
    fn stale_download_task_cannot_clobber_newer_download_state() {
        let dir = tempfile::tempdir().unwrap();
        let runtime = UpdaterRuntime::new(dir.path().join("updates"), UpdaterPrefs::default());
        {
            let mut guard = runtime.inner.lock().unwrap();
            guard.download_id = 2;
            guard.download = DownloadState::Downloading {
                version: "0.1.3".to_string(),
                asset_name: "Mienna_0.1.3_x64-setup.exe".to_string(),
                downloaded_bytes: 512,
                total_bytes: Some(1024),
                speed_bps: 128,
            };
        }

        // 模拟旧任务（task_id = 1）滞后收尾：取消或报错都不能覆写 task_id = 2 的状态
        finish_download_task(&runtime, 1, "0.1.3".to_string(), Ok(DownloadOutcome::Cancelled));
        finish_download_task(
            &runtime,
            1,
            "0.1.3".to_string(),
            Err("stale error".to_string()),
        );
        assert!(!set_verifying(&runtime, 1, "0.1.3", "Mienna_0.1.3_x64-setup.exe"));

        let snap = runtime.snapshot();
        assert!(matches!(
            snap.download,
            DownloadState::Downloading {
                downloaded_bytes: 512,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn cached_installer_recovery_does_not_bypass_sha256_when_url_present() {
        let dir = tempfile::tempdir().unwrap();
        let updates = dir.path().join("updates");
        fs::create_dir_all(&updates).unwrap();
        let setup = updates.join("Mienna_0.1.3_x64-setup.exe");
        fs::write(&setup, b"12345678").unwrap();

        // 当 Release 提供了 sha256_url 但无法通过校验时，绝不能凭文件大小直接恢复为 Ready
        let rel_with_non_https_sum = ReleaseInfo {
            version: "0.1.3".to_string(),
            tag_name: "v0.1.3".to_string(),
            name: "Mienna v0.1.3".to_string(),
            body: String::new(),
            html_url: "https://github.com/Kurashift/Mienna-pc/releases/tag/v0.1.3".to_string(),
            published_at: None,
            asset_name: Some("Mienna_0.1.3_x64-setup.exe".to_string()),
            asset_url: Some("https://example.com/setup.exe".to_string()),
            asset_size: Some(8),
            sha256_url: Some("http://insecure.invalid/setup.exe.sha256".to_string()),
        };
        assert!(try_recover_cached_installer(&updates, &rel_with_non_https_sum)
            .await
            .is_none());

        // 当 Release 本身没有 sha256_url 时，允许按大小复用
        let mut rel_without_sum = rel_with_non_https_sum;
        rel_without_sum.sha256_url = None;
        let recovered = try_recover_cached_installer(&updates, &rel_without_sum)
            .await
            .expect("without sha256_url should recover by size");
        assert!(matches!(
            recovered,
            DownloadState::Ready {
                verified_sha256: false,
                ..
            }
        ));
    }

    #[test]
    fn web_fallback_parses_release_tag_and_strips_h1_heading() {
        assert_eq!(
            extract_tag_from_release_location(
                "https://github.com/Kurashift/Mienna-pc/releases/tag/v0.1.6"
            ),
            Some("v0.1.6".to_string())
        );
        assert_eq!(
            extract_tag_from_release_location(
                "https://github.com/Kurashift/Mienna-pc/releases/tag/v0.1.6?ref=test"
            ),
            Some("v0.1.6".to_string())
        );
        assert_eq!(
            extract_tag_from_release_location("https://github.com/Kurashift/Mienna-pc/releases"),
            None
        );
        assert_eq!(
            strip_markdown_h1_heading("\u{feff}# Mienna 0.1.6\n\n> 摘要\n\n正文"),
            "> 摘要\n\n正文"
        );
    }
}
