pub mod watcher;

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use tracing::{info, warn};
use walkdir::WalkDir;

use crate::{
    archive::{
        compute_content_hash, file_mtime_secs, is_image_path, list_dir_image_entries, natural_cmp,
        SourceType,
    },
    db::Database,
    error::{CoreError, CoreResult},
    metadata::{apply_auto_metadata_to_work, extract_metadata_for_source, ParsedMetadata},
    new_sync_uid, now_unix_ms,
};

#[derive(Debug, Clone, Serialize)]
pub struct ScanReport {
    pub root_id: i64,
    pub works_total: usize,
    pub chapters_total: usize,
    pub chapters_added: usize,
    pub chapters_reclaimed: usize,
    pub chapters_removed: usize,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct ScanStatus {
    pub scanning: bool,
    pub current_root_id: Option<i64>,
    pub last_report: Option<ScanReport>,
    pub last_error: Option<String>,
}

#[derive(Clone, Default)]
pub struct ScanCoordinator {
    busy: Arc<AtomicBool>,
    status: Arc<Mutex<ScanStatus>>,
}

impl ScanCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn status(&self) -> ScanStatus {
        self.status
            .lock()
            .map(|s| s.clone())
            .unwrap_or_default()
    }

    pub fn is_scanning(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    /// 扫描单个根目录（加锁防重入，避免并发扫描同一数据库）。
    pub fn scan_root_sync(&self, db: &Database, root_id: i64) -> CoreResult<ScanReport> {
        if self
            .busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(CoreError::Conflict("已有扫描任务正在执行，请稍候".to_string()));
        }

        if let Ok(mut st) = self.status.lock() {
            st.scanning = true;
            st.current_root_id = Some(root_id);
            st.last_error = None;
        }

        let result = scan_root(db, root_id);

        if let Ok(mut st) = self.status.lock() {
            st.scanning = false;
            st.current_root_id = None;
            match &result {
                Ok(report) => st.last_report = Some(report.clone()),
                Err(err) => st.last_error = Some(err.to_string()),
            }
        }
        self.busy.store(false, Ordering::SeqCst);

        result
    }

    /// 扫描全部根目录。
    pub fn scan_all_roots_sync(&self, db: &Database) -> CoreResult<Vec<ScanReport>> {
        if self
            .busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err(CoreError::Conflict("已有扫描任务正在执行，请稍候".to_string()));
        }

        if let Ok(mut st) = self.status.lock() {
            st.scanning = true;
            st.last_error = None;
        }

        let root_ids: CoreResult<Vec<i64>> = (|| {
            let conn = db.get_conn()?;
            let mut stmt = conn.prepare("SELECT id FROM library_roots ORDER BY id ASC")?;
            let ids = stmt
                .query_map([], |row| row.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(ids)
        })();

        let result: CoreResult<Vec<ScanReport>> = match root_ids {
            Ok(ids) => {
                let mut reports = Vec::with_capacity(ids.len());
                let mut first_err: Option<CoreError> = None;
                for root_id in ids {
                    if let Ok(mut st) = self.status.lock() {
                        st.current_root_id = Some(root_id);
                    }
                    match scan_root(db, root_id) {
                        Ok(report) => {
                            if let Ok(mut st) = self.status.lock() {
                                st.last_report = Some(report.clone());
                            }
                            reports.push(report);
                        }
                        Err(err) => {
                            warn!(root_id, error = %err, "扫描根目录失败");
                            if first_err.is_none() {
                                first_err = Some(err);
                            }
                        }
                    }
                }
                if let Some(err) = first_err {
                    if reports.is_empty() {
                        Err(err)
                    } else {
                        Ok(reports)
                    }
                } else {
                    Ok(reports)
                }
            }
            Err(err) => Err(err),
        };

        if let Ok(mut st) = self.status.lock() {
            st.scanning = false;
            st.current_root_id = None;
            if let Err(err) = &result {
                st.last_error = Some(err.to_string());
            }
        }
        self.busy.store(false, Ordering::SeqCst);

        result
    }
}

#[derive(Debug, Clone)]
struct DiscoveredChapter {
    abs_path: PathBuf,
    rel_path: String,
    source_type: SourceType,
    file_size: i64,
    file_mtime: i64,
    initial_page_count: i64,
}

#[derive(Debug, Clone)]
struct DiscoveredWork {
    rel_path: String,
    is_single_chapter: bool,
    original_title: String,
    artist: Option<String>,
    local_cover_path: Option<String>,
    chapters: Vec<DiscoveredChapter>,
}

#[derive(Debug, Clone)]
struct DiscoveredLibrary {
    chapters: Vec<DiscoveredChapter>,
    dir_covers: HashMap<String, String>,
}

#[derive(Debug, Clone)]
struct ExistingWork {
    id: i64,
    rel_path: String,
    is_single_chapter: bool,
    local_cover_path: Option<String>,
    local_cover_mtime: i64,
    custom_cover_hash: Option<String>,
    custom_cover_updated_at: i64,
    deleted_at: Option<i64>,
}

#[derive(Debug, Clone)]
struct ExistingChapter {
    id: i64,
    work_id: i64,
    rel_path: String,
    source_type: String,
    content_hash: Option<String>,
    file_size: i64,
    file_mtime: i64,
    page_count: i64,
    deleted_at: Option<i64>,
}

fn normalize_rel_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    Some(parts.join("/"))
}

fn parent_rel(rel: &str) -> &str {
    match rel.rsplit_once('/') {
        Some((parent, _)) => parent,
        None => "",
    }
}

fn leaf_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

fn title_from_chapter(rel_path: &str, source_type: SourceType) -> String {
    let name = leaf_name(rel_path);
    if source_type == SourceType::Dir {
        return name.to_string();
    }
    Path::new(name)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(name)
        .to_string()
}

fn is_hidden_entry(entry: &walkdir::DirEntry) -> bool {
    entry
        .file_name()
        .to_str()
        .map(|s| s.starts_with('.') || s.eq_ignore_ascii_case("__MACOSX"))
        .unwrap_or(false)
}

/// 判定是否为 Mihon Local Source 作品封面文件（如 cover.jpg / cover.png / cover.webp）。
pub fn is_cover_image_path(path: &Path) -> bool {
    if !is_image_path(path) {
        return false;
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(|stem| stem.eq_ignore_ascii_case("cover"))
        .unwrap_or(false)
}

fn dir_images_size_and_count(dir: &Path) -> (i64, i64) {
    let Ok(entries) = list_dir_image_entries(dir) else {
        return (0, 0);
    };
    let mut total_size = 0i64;
    for name in &entries {
        if let Ok(meta) = std::fs::metadata(dir.join(name)) {
            total_size += meta.len() as i64;
        }
    }
    (total_size, entries.len() as i64)
}

fn discover_library(root_path: &Path) -> CoreResult<DiscoveredLibrary> {
    if !root_path.exists() || !root_path.is_dir() {
        return Err(CoreError::NotFound(format!(
            "书库根目录不存在或不可访问: {}",
            root_path.display()
        )));
    }

    let mut chapters = Vec::new();
    let mut container_dirs: HashSet<PathBuf> = HashSet::new();
    let mut dir_covers_abs: HashMap<PathBuf, PathBuf> = HashMap::new();
    let mut dir_non_cover_image_counts: HashMap<PathBuf, usize> = HashMap::new();
    let mut dir_any_image_dirs: HashSet<PathBuf> = HashSet::new();

    for entry in WalkDir::new(root_path)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !is_hidden_entry(e))
        .flatten()
    {
        if entry.depth() == 0 {
            continue;
        }
        let path = entry.path();
        if path.is_file() {
            if let Some(source_type) = SourceType::from_file_path(path) {
                if let Some(rel_path) = normalize_rel_path(root_path, path) {
                    let meta = std::fs::metadata(path).ok();
                    let file_size = meta.as_ref().map(|m| m.len() as i64).unwrap_or(0);
                    let file_mtime = file_mtime_secs(path);
                    chapters.push(DiscoveredChapter {
                        abs_path: path.to_path_buf(),
                        rel_path,
                        source_type,
                        file_size,
                        file_mtime,
                        initial_page_count: 0,
                    });
                    // 归档所在目录及其祖先目录均为作品容器目录，不可再被误识别为散图章节
                    let mut cur = path.parent();
                    while let Some(dir) = cur {
                        if dir == root_path {
                            break;
                        }
                        container_dirs.insert(dir.to_path_buf());
                        cur = dir.parent();
                    }
                }
            } else if is_image_path(path) {
                if let Some(parent) = path.parent() {
                    if parent != root_path {
                        dir_any_image_dirs.insert(parent.to_path_buf());
                        if is_cover_image_path(path) {
                            dir_covers_abs
                                .entry(parent.to_path_buf())
                                .or_insert_with(|| path.to_path_buf());
                        } else {
                            *dir_non_cover_image_counts
                                .entry(parent.to_path_buf())
                                .or_insert(0) += 1;
                        }
                    }
                }
            }
        }
    }

    // 自深到浅识别纯散图章节目录：若子目录已是散图章节，则其祖先目录同样视为容器目录
    let mut candidate_img_dirs: Vec<PathBuf> = dir_any_image_dirs.into_iter().collect();
    candidate_img_dirs.sort_by(|a, b| {
        b.components()
            .count()
            .cmp(&a.components().count())
            .then_with(|| natural_cmp(&a.display().to_string(), &b.display().to_string()))
    });

    for dir_path in candidate_img_dirs {
        // 容器目录（下含归档或子散图章节）绝不把目录自身当作 1 页散图篇目
        if container_dirs.contains(&dir_path) {
            continue;
        }
        // 目录下只有 cover.*（例如空壳作品目录），绝不建假 1 页篇目
        let non_cover_count = dir_non_cover_image_counts.get(&dir_path).copied().unwrap_or(0);
        if non_cover_count == 0 {
            continue;
        }
        if let Some(rel_path) = normalize_rel_path(root_path, &dir_path) {
            let (file_size, page_count) = dir_images_size_and_count(&dir_path);
            if page_count > 0 {
                chapters.push(DiscoveredChapter {
                    abs_path: dir_path.clone(),
                    rel_path,
                    source_type: SourceType::Dir,
                    file_size,
                    file_mtime: file_mtime_secs(&dir_path),
                    initial_page_count: page_count,
                });
                let mut cur = dir_path.parent();
                while let Some(anc) = cur {
                    if anc == root_path {
                        break;
                    }
                    container_dirs.insert(anc.to_path_buf());
                    cur = anc.parent();
                }
            }
        }
    }

    let mut dir_covers: HashMap<String, String> = HashMap::new();
    for (dir_abs, cover_abs) in dir_covers_abs {
        if let Some(rel) = normalize_rel_path(root_path, &dir_abs) {
            dir_covers.insert(rel, cover_abs.display().to_string());
        }
    }

    chapters.sort_by(|a, b| natural_cmp(&a.rel_path, &b.rel_path));
    Ok(DiscoveredLibrary {
        chapters,
        dir_covers,
    })
}

/// 按两层映射与 Mihon Local Source 规范将篇目归组为作品：
/// - 根目录直接裸放的归档/散图目录各自为单篇作品；
/// - 根目录下的作品容器目录（多篇，或含 cover.* / 单归档的 Mihon 作品目录）统一归为 1 部作品，杜绝重复；
/// - 归组结束后统一按实际章节数计算 `is_single_chapter`，绝不遗留脏标志。
fn group_chapters_into_works(
    chapters: Vec<DiscoveredChapter>,
    dir_covers: &HashMap<String, String>,
) -> Vec<DiscoveredWork> {
    let mut subtree_counts: HashMap<String, usize> = HashMap::new();
    for ch in &chapters {
        let mut cursor = parent_rel(&ch.rel_path);
        while !cursor.is_empty() {
            *subtree_counts.entry(cursor.to_string()).or_insert(0) += 1;
            cursor = parent_rel(cursor);
        }
    }

    let mut work_map: HashMap<String, DiscoveredWork> = HashMap::new();

    for ch in chapters {
        let mut group_dir: Option<String> = None;
        let direct_parent = parent_rel(&ch.rel_path);
        let mut cursor = direct_parent;
        while !cursor.is_empty() {
            if subtree_counts.get(cursor).copied().unwrap_or(0) > 1 {
                group_dir = Some(cursor.to_string());
                break;
            }
            cursor = parent_rel(cursor);
        }

        // Mihon Local Source 兼容：单篇目录（如 `<root>/<作者或作品目录>/cover.jpg + 1个.cbz`）
        // 直接以该作品目录为 Work，不再丢弃目录名或产生孤立重复条目。
        if group_dir.is_none() && !direct_parent.is_empty() {
            let is_top_level_dir = !direct_parent.contains('/');
            if dir_covers.contains_key(direct_parent)
                || (is_top_level_dir && ch.source_type != SourceType::Dir)
            {
                group_dir = Some(direct_parent.to_string());
            }
        }

        if let Some(dir_rel) = group_dir {
            let dir_title = leaf_name(&dir_rel).to_string();
            let local_cover = dir_covers.get(&dir_rel).cloned();
            let entry = work_map.entry(dir_rel.clone()).or_insert_with(|| DiscoveredWork {
                rel_path: dir_rel,
                is_single_chapter: false,
                original_title: dir_title.clone(),
                artist: Some(dir_title),
                local_cover_path: local_cover,
                chapters: Vec::new(),
            });
            entry.chapters.push(ch);
        } else {
            let work_title = title_from_chapter(&ch.rel_path, ch.source_type);
            let work_rel = ch.rel_path.clone();
            let local_cover = dir_covers.get(&work_rel).cloned();
            let entry = work_map.entry(work_rel.clone()).or_insert_with(|| DiscoveredWork {
                rel_path: work_rel,
                is_single_chapter: true,
                original_title: work_title,
                artist: None,
                local_cover_path: local_cover,
                chapters: Vec::new(),
            });
            entry.chapters.push(ch);
        }
    }

    let mut works: Vec<DiscoveredWork> = work_map.into_values().collect();
    for w in &mut works {
        w.chapters.sort_by(|a, b| natural_cmp(&a.rel_path, &b.rel_path));
        w.is_single_chapter = w.chapters.len() == 1;
        if w.local_cover_path.is_none() {
            w.local_cover_path = dir_covers.get(&w.rel_path).cloned();
        }
    }
    works.sort_by(|a, b| natural_cmp(&a.rel_path, &b.rel_path));
    works
}

/// 扫描指定根目录，执行确定性两层映射、content_hash 原位认领与事务化增量同步。
pub fn scan_root(db: &Database, root_id: i64) -> CoreResult<ScanReport> {
    let started = std::time::Instant::now();

    let root_path: PathBuf = {
        let conn = db.get_conn()?;
        let path_str: Option<String> = conn
            .query_row(
                "SELECT path FROM library_roots WHERE id = ?1",
                [root_id],
                |row| row.get(0),
            )
            .optional()?;
        match path_str {
            Some(p) => PathBuf::from(p),
            None => return Err(CoreError::NotFound(format!("未找到根目录 id={root_id}"))),
        }
    };

    let discovered = discover_library(&root_path)?;
    let discovered_works = group_chapters_into_works(discovered.chapters, &discovered.dir_covers);

    // 读取该 root 下已有 works 与 chapters（含软删记录，支持路径回归/认领）
    let mut conn = db.get_conn()?;
    let existing_works: Vec<ExistingWork> = {
        let mut stmt = conn.prepare(
            "SELECT id, rel_path, is_single_chapter, local_cover_path, local_cover_mtime,
                    custom_cover_hash, custom_cover_updated_at, deleted_at
             FROM works WHERE root_id = ?1",
        )?;
        let rows = stmt
            .query_map([root_id], |row| {
                Ok(ExistingWork {
                    id: row.get(0)?,
                    rel_path: row.get(1)?,
                    is_single_chapter: row.get::<_, i64>(2)? != 0,
                    local_cover_path: row.get(3)?,
                    local_cover_mtime: row.get(4)?,
                    custom_cover_hash: row.get(5)?,
                    custom_cover_updated_at: row.get(6)?,
                    deleted_at: row.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let existing_chapters: Vec<ExistingChapter> = {
        let mut stmt = conn.prepare(
            "SELECT c.id, c.work_id, c.rel_path, c.source_type, c.content_hash,
                    c.file_size, c.file_mtime, c.page_count, c.deleted_at
             FROM chapters c
             JOIN works w ON w.id = c.work_id
             WHERE w.root_id = ?1",
        )?;
        let rows = stmt
            .query_map([root_id], |row| {
                Ok(ExistingChapter {
                    id: row.get(0)?,
                    work_id: row.get(1)?,
                    rel_path: row.get(2)?,
                    source_type: row.get(3)?,
                    content_hash: row.get(4)?,
                    file_size: row.get(5)?,
                    file_mtime: row.get(6)?,
                    page_count: row.get(7)?,
                    deleted_at: row.get(8)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let work_by_id: HashMap<i64, ExistingWork> =
        existing_works.iter().cloned().map(|w| (w.id, w)).collect();
    let mut work_by_rel: HashMap<String, ExistingWork> = HashMap::new();
    for w in &existing_works {
        // 若存在同路径的活跃与软删记录，优先选活跃记录
        work_by_rel
            .entry(w.rel_path.clone())
            .and_modify(|curr| {
                if curr.deleted_at.is_some() && w.deleted_at.is_none() {
                    *curr = w.clone();
                }
            })
            .or_insert_with(|| w.clone());
    }

    let mut chapter_by_rel: HashMap<String, ExistingChapter> = HashMap::new();
    for c in &existing_chapters {
        chapter_by_rel
            .entry(c.rel_path.clone())
            .and_modify(|curr| {
                if curr.deleted_at.is_some() && c.deleted_at.is_none() {
                    *curr = c.clone();
                }
            })
            .or_insert_with(|| c.clone());
    }

    // 计算哪些旧 chapter 路径在本次扫描中仍然存在
    let discovered_rel_set: HashSet<String> = discovered_works
        .iter()
        .flat_map(|w| w.chapters.iter().map(|c| c.rel_path.clone()))
        .collect();

    // 构建可认领池（仅包含本次路径未直接命中的旧 chapter，按 content_hash 索引）
    let mut reclaim_pool: HashMap<String, Vec<ExistingChapter>> = HashMap::new();
    for c in &existing_chapters {
        if !discovered_rel_set.contains(&c.rel_path) {
            if let Some(hash) = &c.content_hash {
                reclaim_pool.entry(hash.clone()).or_default().push(c.clone());
            }
        }
    }

    // 预计算需要计算 content_hash 的新/变更篇目（在开启写事务前完成磁盘 IO，缩短 SQLite 写锁时间）
    let mut computed_hashes: HashMap<String, String> = HashMap::new();
    for w in &discovered_works {
        for ch in &w.chapters {
            let needs_hash = !matches!(
                chapter_by_rel.get(&ch.rel_path),
                Some(old)
                    if old.source_type == ch.source_type.as_str()
                        && old.file_size == ch.file_size
                        && old.file_mtime == ch.file_mtime
                        && old.content_hash.is_some()
            );

            if needs_hash {
                if let Ok(hash) = compute_content_hash(&ch.abs_path, ch.source_type) {
                    computed_hashes.insert(ch.rel_path.clone(), hash);
                }
            }
        }
    }

    // 预提取新作品的自动元数据（文件名 + ComicInfo.xml / info.json），在开启写事务前完成磁盘 IO
    let mut work_auto_metadata: HashMap<String, ParsedMetadata> = HashMap::new();
    for w in &discovered_works {
        if !work_by_rel.contains_key(&w.rel_path) {
            if let Some(first_ch) = w.chapters.first() {
                let parsed = extract_metadata_for_source(
                    &first_ch.abs_path,
                    first_ch.source_type,
                    &w.original_title,
                );
                work_auto_metadata.insert(w.rel_path.clone(), parsed);
            }
        }
    }

    let now = now_unix_ms();
    let tx = conn.transaction()?;

    let mut active_work_ids: HashSet<i64> = HashSet::new();
    let mut active_chapter_ids: HashSet<i64> = HashSet::new();
    let mut reclaimed_chapter_ids: HashSet<i64> = HashSet::new();
    let mut chapters_added = 0usize;
    let mut chapters_reclaimed = 0usize;

    for w in &discovered_works {
        let disk_cover_mtime = w
            .local_cover_path
            .as_deref()
            .map(|p| crate::archive::local_cover::file_mtime_ms(Path::new(p)))
            .unwrap_or(0);

        // 1) 解析或认领 Work（严格保留既有 hidden_at / translated_title / favorite；
        //    当外部新增或修改了目录 cover.* 且比上次记录更新时，自动接管以文件夹 cover.* 为准）
        let work_id = if let Some(existing_w) = work_by_rel.get(&w.rel_path) {
            let external_cover_updated = disk_cover_mtime > 0
                && ((existing_w.local_cover_mtime > 0
                    && disk_cover_mtime > existing_w.local_cover_mtime)
                    || (existing_w.local_cover_path.is_none()
                        && (existing_w.custom_cover_updated_at == 0
                            || disk_cover_mtime > existing_w.custom_cover_updated_at + 1000))
                    || (existing_w.local_cover_mtime == 0
                        && existing_w.custom_cover_updated_at > 0
                        && disk_cover_mtime > existing_w.custom_cover_updated_at + 1000));

            if external_cover_updated {
                tx.execute(
                    "UPDATE works
                     SET is_single_chapter = ?1,
                         original_title = ?2,
                         artist = COALESCE(artist, ?3),
                         local_cover_path = ?4,
                         local_cover_mtime = ?5,
                         custom_cover_hash = NULL,
                         custom_cover_path = NULL,
                         cover_source_chapter_rel = NULL,
                         cover_source_page_index = NULL,
                         custom_cover_updated_at = ?6,
                         deleted_at = NULL,
                         updated_at = ?6
                     WHERE id = ?7",
                    params![
                        i64::from(w.is_single_chapter),
                        &w.original_title,
                        &w.artist,
                        &w.local_cover_path,
                        disk_cover_mtime,
                        now,
                        existing_w.id
                    ],
                )?;
            } else {
                // 若为老存量自定义封面（local_cover_mtime == 0 且有 custom_cover_hash），保留 0 避免误覆盖，
                // 等用户执行一键写回或下次换封面时再对齐；无自定义封面则顺手记录磁盘基线 mtime。
                let next_local_mtime = if disk_cover_mtime == 0 {
                    0
                } else if existing_w.local_cover_mtime > 0 {
                    existing_w.local_cover_mtime
                } else if existing_w.custom_cover_hash.is_none() {
                    disk_cover_mtime
                } else {
                    0
                };
                tx.execute(
                    "UPDATE works
                     SET is_single_chapter = ?1,
                         original_title = ?2,
                         artist = COALESCE(artist, ?3),
                         local_cover_path = ?4,
                         local_cover_mtime = ?5,
                         deleted_at = NULL,
                         updated_at = ?6
                     WHERE id = ?7",
                    params![
                        i64::from(w.is_single_chapter),
                        &w.original_title,
                        &w.artist,
                        &w.local_cover_path,
                        next_local_mtime,
                        now,
                        existing_w.id
                    ],
                )?;
            }
            existing_w.id
        } else {
            // 若为单篇 Work 且其唯一篇目能通过 content_hash 认领旧单篇 Work，则连同 Work 身份原位迁移
            let reclaimed_single_work_id = if w.is_single_chapter {
                w.chapters
                    .first()
                    .and_then(|ch| computed_hashes.get(&ch.rel_path))
                    .and_then(|hash| reclaim_pool.get(hash))
                    .and_then(|candidates| {
                        candidates.iter().find(|c| {
                            !reclaimed_chapter_ids.contains(&c.id)
                                && work_by_id
                                    .get(&c.work_id)
                                    .map(|ow| {
                                        ow.is_single_chapter && !active_work_ids.contains(&ow.id)
                                    })
                                    .unwrap_or(false)
                        })
                    })
                    .map(|c| c.work_id)
            } else {
                None
            };

            if let Some(old_work_id) = reclaimed_single_work_id {
                let next_local_mtime = work_by_id
                    .get(&old_work_id)
                    .map(|ow| {
                        if disk_cover_mtime == 0 {
                            0
                        } else if ow.local_cover_mtime > 0 {
                            ow.local_cover_mtime
                        } else if ow.custom_cover_hash.is_none() {
                            disk_cover_mtime
                        } else {
                            0
                        }
                    })
                    .unwrap_or(disk_cover_mtime);
                tx.execute(
                    "UPDATE works
                     SET rel_path = ?1,
                         is_single_chapter = ?2,
                         original_title = ?3,
                         local_cover_path = ?4,
                         local_cover_mtime = ?5,
                         deleted_at = NULL,
                         updated_at = ?6
                     WHERE id = ?7",
                    params![
                        &w.rel_path,
                        i64::from(w.is_single_chapter),
                        &w.original_title,
                        &w.local_cover_path,
                        next_local_mtime,
                        now,
                        old_work_id
                    ],
                )?;
                old_work_id
            } else {
                let sync_uid = new_sync_uid();
                tx.execute(
                    "INSERT INTO works (
                        sync_uid, root_id, rel_path, is_single_chapter,
                        original_title, artist, local_cover_path, local_cover_mtime,
                        date_added, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?9)",
                    params![
                        sync_uid,
                        root_id,
                        &w.rel_path,
                        i64::from(w.is_single_chapter),
                        &w.original_title,
                        &w.artist,
                        &w.local_cover_path,
                        disk_cover_mtime,
                        now
                    ],
                )?;
                let new_wid = tx.last_insert_rowid();
                if let Some(meta) = work_auto_metadata.get(&w.rel_path) {
                    let _ = apply_auto_metadata_to_work(&tx, new_wid, meta, false);
                }
                new_wid
            }
        };

        active_work_ids.insert(work_id);
        let mut work_had_new_chapter = false;

        // 2) 解析或认领每个 Chapter
        for ch in &w.chapters {
            let ch_title = title_from_chapter(&ch.rel_path, ch.source_type);

            if let Some(existing_ch) = chapter_by_rel.get(&ch.rel_path) {
                let content_hash = computed_hashes
                    .get(&ch.rel_path)
                    .cloned()
                    .or_else(|| existing_ch.content_hash.clone());
                let page_count = if ch.initial_page_count > 0 {
                    ch.initial_page_count
                } else {
                    existing_ch.page_count
                };
                let changed = existing_ch.work_id != work_id
                    || existing_ch.source_type != ch.source_type.as_str()
                    || existing_ch.file_size != ch.file_size
                    || existing_ch.file_mtime != ch.file_mtime
                    || existing_ch.deleted_at.is_some()
                    || existing_ch.content_hash != content_hash
                    || existing_ch.page_count != page_count;

                if changed {
                    tx.execute(
                        "UPDATE chapters
                         SET work_id = ?1,
                             source_type = ?2,
                             content_hash = ?3,
                             original_title = ?4,
                             page_count = ?5,
                             file_size = ?6,
                             file_mtime = ?7,
                             deleted_at = NULL,
                             updated_at = ?8
                         WHERE id = ?9",
                        params![
                            work_id,
                            ch.source_type.as_str(),
                            content_hash,
                            &ch_title,
                            page_count,
                            ch.file_size,
                            ch.file_mtime,
                            now,
                            existing_ch.id
                        ],
                    )?;
                    // 同步迁移该篇目挂在旧 work_id 下的好本子 / 标记归属，避免合集重组后标记失效
                    if existing_ch.work_id != work_id {
                        tx.execute(
                            "UPDATE good_doujins SET work_id = ?1 WHERE chapter_id = ?2",
                            params![work_id, existing_ch.id],
                        )?;
                        tx.execute(
                            "UPDATE chapter_flags SET work_id = ?1 WHERE chapter_id = ?2",
                            params![work_id, existing_ch.id],
                        )?;
                    }
                    // 若源文件 mtime/size 变动，清理过期页宽高缓存以便重新探测
                    if existing_ch.file_mtime != ch.file_mtime
                        || existing_ch.file_size != ch.file_size
                    {
                        tx.execute(
                            "DELETE FROM page_meta_cache WHERE chapter_id = ?1",
                            [existing_ch.id],
                        )?;
                    }
                }
                active_chapter_ids.insert(existing_ch.id);
            } else {
                // 尝试按 content_hash 原位认领
                let reclaimed = computed_hashes
                    .get(&ch.rel_path)
                    .and_then(|hash| reclaim_pool.get(hash))
                    .and_then(|candidates| {
                        candidates
                            .iter()
                            .find(|c| !reclaimed_chapter_ids.contains(&c.id))
                            .cloned()
                    });

                if let Some(old_ch) = reclaimed {
                    reclaimed_chapter_ids.insert(old_ch.id);
                    chapters_reclaimed += 1;
                    let page_count = if ch.initial_page_count > 0 {
                        ch.initial_page_count
                    } else {
                        old_ch.page_count
                    };
                    tx.execute(
                        "UPDATE chapters
                         SET work_id = ?1,
                             rel_path = ?2,
                             source_type = ?3,
                             original_title = ?4,
                             page_count = ?5,
                             file_size = ?6,
                             file_mtime = ?7,
                             deleted_at = NULL,
                             updated_at = ?8
                         WHERE id = ?9",
                        params![
                            work_id,
                            &ch.rel_path,
                            ch.source_type.as_str(),
                            &ch_title,
                            page_count,
                            ch.file_size,
                            ch.file_mtime,
                            now,
                            old_ch.id
                        ],
                    )?;
                    if old_ch.work_id != work_id {
                        tx.execute(
                            "UPDATE good_doujins SET work_id = ?1 WHERE chapter_id = ?2",
                            params![work_id, old_ch.id],
                        )?;
                        tx.execute(
                            "UPDATE chapter_flags SET work_id = ?1 WHERE chapter_id = ?2",
                            params![work_id, old_ch.id],
                        )?;
                    }
                    active_chapter_ids.insert(old_ch.id);
                } else {
                    let sync_uid = new_sync_uid();
                    let content_hash = computed_hashes.get(&ch.rel_path).cloned();
                    tx.execute(
                        "INSERT INTO chapters (
                            sync_uid, work_id, rel_path, source_type, content_hash,
                            original_title, page_count, file_size, file_mtime,
                            created_at, updated_at
                        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
                        params![
                            sync_uid,
                            work_id,
                            &ch.rel_path,
                            ch.source_type.as_str(),
                            content_hash,
                            &ch_title,
                            ch.initial_page_count,
                            ch.file_size,
                            ch.file_mtime,
                            now
                        ],
                    )?;
                    active_chapter_ids.insert(tx.last_insert_rowid());
                    chapters_added += 1;
                    work_had_new_chapter = true;
                }
            }
        }
        if work_had_new_chapter {
            tx.execute(
                "UPDATE works SET date_added = ?1 WHERE id = ?2",
                params![now, work_id],
            )?;
        }
    }

    // 3) 软标记已消失的 chapter 与无活跃 chapter 的 work
    let mut chapters_removed = 0usize;
    for old_ch in &existing_chapters {
        if old_ch.deleted_at.is_none() && !active_chapter_ids.contains(&old_ch.id) {
            tx.execute(
                "UPDATE chapters SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, old_ch.id],
            )?;
            chapters_removed += 1;
        }
    }

    for old_w in &existing_works {
        if old_w.deleted_at.is_none() && !active_work_ids.contains(&old_w.id) {
            tx.execute(
                "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, old_w.id],
            )?;
        }
    }

    tx.execute(
        "UPDATE library_roots SET last_scan_at = ?1, updated_at = ?1 WHERE id = ?2",
        params![now, root_id],
    )?;

    tx.commit()?;

    let report = ScanReport {
        root_id,
        works_total: active_work_ids.len(),
        chapters_total: active_chapter_ids.len(),
        chapters_added,
        chapters_reclaimed,
        chapters_removed,
        duration_ms: started.elapsed().as_millis() as u64,
    };

    info!(
        root_id,
        works = report.works_total,
        chapters = report.chapters_total,
        added = report.chapters_added,
        reclaimed = report.chapters_reclaimed,
        removed = report.chapters_removed,
        duration_ms = report.duration_ms,
        "书库根目录扫描完成"
    );

    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb};
    use std::{fs::File, io::Write};
    use tempfile::tempdir;

    fn make_png(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(w, h, Rgb(rgb));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png).unwrap();
        cursor.into_inner()
    }

    fn write_cbz(path: &Path, pages: &[(&str, Vec<u8>)]) {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).unwrap();
        }
        let file = File::create(path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        for (name, bytes) in pages {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn maps_two_tier_structure_and_reclaims_identity_on_rename() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("lib");
        std::fs::create_dir_all(&root).unwrap();

        // 1. 根目录孤立单篇 CBZ
        let solo_path = root.join("SoloBook.cbz");
        write_cbz(&solo_path, &[("01.png", make_png(600, 900, [10, 20, 30]))]);

        // 2. 作者目录下的多篇作品（1 个 CBZ + 1 个纯图片文件夹）
        write_cbz(
            &root.join("AuthorA").join("Vol1.cbz"),
            &[("01.png", make_png(600, 900, [40, 50, 60]))],
        );
        let vol2_dir = root.join("AuthorA").join("Vol2");
        std::fs::create_dir_all(&vol2_dir).unwrap();
        std::fs::write(vol2_dir.join("1.png"), make_png(600, 900, [70, 80, 90])).unwrap();
        std::fs::write(vol2_dir.join("2.png"), make_png(1200, 800, [90, 80, 70])).unwrap();

        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let root_id: i64 = {
            let conn = db.get_conn().unwrap();
            let now = now_unix_ms();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
                 VALUES (?1, ?2, 1, ?3, ?3)",
                params![root.display().to_string(), "TestLib", now],
            )
            .unwrap();
            conn.last_insert_rowid()
        };

        let report1 = scan_root(&db, root_id).unwrap();
        assert_eq!(report1.works_total, 2); // SoloBook + AuthorA
        assert_eq!(report1.chapters_total, 3);
        assert_eq!(report1.chapters_added, 3);

        // 给 SoloBook 写入阅读进度、译名与收藏
        let (orig_work_id, orig_ch_id, orig_sync_uid): (i64, i64, String) = {
            let conn = db.get_conn().unwrap();
            conn.query_row(
                "SELECT w.id, c.id, c.sync_uid
                 FROM works w JOIN chapters c ON c.work_id = w.id
                 WHERE w.rel_path = 'SoloBook.cbz'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
        };

        {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "UPDATE works SET translated_title = '单行本中文译名', favorite = 1 WHERE id = ?1",
                [orig_work_id],
            )
            .unwrap();
            conn.execute(
                "UPDATE chapters SET read_page = 5, is_read = 1 WHERE id = ?1",
                [orig_ch_id],
            )
            .unwrap();
        }

        // 在外部把 SoloBook.cbz 改名为 SoloBook_Renamed.cbz
        std::fs::rename(&solo_path, root.join("SoloBook_Renamed.cbz")).unwrap();

        let report2 = scan_root(&db, root_id).unwrap();
        assert_eq!(report2.works_total, 2);
        assert_eq!(report2.chapters_total, 3);
        assert_eq!(report2.chapters_reclaimed, 1);
        assert_eq!(report2.chapters_removed, 0);

        // 校验 id、sync_uid、译名、收藏、阅读进度完整保留！
        let conn = db.get_conn().unwrap();
        let (new_work_id, new_ch_id, new_sync_uid, translated, favorite, read_page, is_read): (
            i64,
            i64,
            String,
            Option<String>,
            i64,
            i64,
            i64,
        ) = conn
            .query_row(
                "SELECT w.id, c.id, c.sync_uid, w.translated_title, w.favorite, c.read_page, c.is_read
                 FROM works w JOIN chapters c ON c.work_id = w.id
                 WHERE c.rel_path = 'SoloBook_Renamed.cbz' AND c.deleted_at IS NULL",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .unwrap();

        assert_eq!(new_work_id, orig_work_id);
        assert_eq!(new_ch_id, orig_ch_id);
        assert_eq!(new_sync_uid, orig_sync_uid);
        assert_eq!(translated.as_deref(), Some("单行本中文译名"));
        assert_eq!(favorite, 1);
        assert_eq!(read_page, 5);
        assert_eq!(is_read, 1);
    }

    #[test]
    fn mihon_local_source_cover_files_do_not_create_fake_chapters_or_duplicates() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("local");
        std::fs::create_dir_all(&root).unwrap();

        // 1. 多篇目录 + cover.jpg（标准 Mihon 结构）
        let multi_dir = root.join("(A)C (Yoshi Yoshiyuki)");
        std::fs::create_dir_all(&multi_dir).unwrap();
        std::fs::write(multi_dir.join("cover.jpg"), make_png(600, 900, [10, 20, 30])).unwrap();
        write_cbz(
            &multi_dir.join("Book1.cbz"),
            &[
                ("01.png", make_png(600, 900, [40, 50, 60])),
                ("02.png", make_png(600, 900, [45, 55, 65])),
            ],
        );
        write_cbz(
            &multi_dir.join("Book2.cbz"),
            &[("01.png", make_png(600, 900, [70, 80, 90]))],
        );

        // 2. 单篇目录 + cover.webp（不应拆成 2 个重复作品）
        let single_dir = root.join("Aineko");
        std::fs::create_dir_all(&single_dir).unwrap();
        std::fs::write(single_dir.join("cover.webp"), make_png(600, 900, [11, 22, 33])).unwrap();
        write_cbz(
            &single_dir.join("OnlyOne.cbz"),
            &[("01.png", make_png(600, 900, [88, 77, 66]))],
        );

        // 3. 仅有 cover.jpg 的空壳目录（应被忽略，绝不建 1 页假作品）
        let empty_dir = root.join("EmptyCoverOnly");
        std::fs::create_dir_all(&empty_dir).unwrap();
        std::fs::write(empty_dir.join("cover.jpg"), make_png(600, 900, [99, 99, 99])).unwrap();

        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let root_id: i64 = {
            let conn = db.get_conn().unwrap();
            let now = now_unix_ms();
            conn.execute(
                "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
                 VALUES (?1, 'local', 1, ?2, ?2)",
                params![root.display().to_string(), now],
            )
            .unwrap();
            conn.last_insert_rowid()
        };

        let report = scan_root(&db, root_id).unwrap();
        // 严格只有 2 部作品、3 篇真 .cbz（绝无 cover.* 假章节或两两重复）
        assert_eq!(report.works_total, 2);
        assert_eq!(report.chapters_total, 3);

        let conn = db.get_conn().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT rel_path, is_single_chapter, local_cover_path,
                        (SELECT COUNT(1) FROM chapters c WHERE c.work_id = w.id AND c.deleted_at IS NULL)
                 FROM works w WHERE w.deleted_at IS NULL ORDER BY rel_path ASC",
            )
            .unwrap();
        let works: Vec<(String, i64, Option<String>, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert_eq!(works.len(), 2);
        assert_eq!(works[0].0, "(A)C (Yoshi Yoshiyuki)");
        assert_eq!(works[0].1, 0, "多篇作品必须 is_single_chapter = 0");
        assert!(works[0].2.as_deref().unwrap_or("").ends_with("cover.jpg"));
        assert_eq!(works[0].3, 2);

        assert_eq!(works[1].0, "Aineko");
        assert_eq!(works[1].1, 1, "单篇目录应保持唯一作品且 is_single_chapter = 1");
        assert!(works[1].2.as_deref().unwrap_or("").ends_with("cover.webp"));
        assert_eq!(works[1].3, 1);
    }
}
