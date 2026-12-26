use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use walkdir::WalkDir;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::{
    archive::{
        compute_content_hash, file_mtime_secs, is_image_path, list_dir_image_entries, local_cover,
        SourceType,
    },
    db::{
        queries::{self, ChapterItem},
        Database,
    },
    error::{CoreError, CoreResult},
    metadata::normalized_similarity_title,
    new_sync_uid, now_unix_ms,
    scanner::{self, ScanReport},
};

#[derive(Debug, Clone, Serialize)]
pub struct OpJournalEntry {
    pub id: i64,
    pub op_type: String,
    pub payload_json: String,
    pub status: String,
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderImportStrategy {
    #[default]
    KeepDir,
    PackCbz,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ImportPathsRequest {
    pub root_id: i64,
    pub source_paths: Vec<String>,
    pub target_subdir: Option<String>,
    #[serde(default)]
    pub folder_strategy: FolderImportStrategy,
    /// 默认 false（复制不删源）；仅显式勾选且目标校验与入库全部成功后移入回收站
    #[serde(default)]
    pub delete_source: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportPathsResponse {
    pub journal_id: i64,
    pub imported_count: usize,
    pub imported_paths: Vec<String>,
    pub trashed_sources: usize,
    pub scan_report: ScanReport,
}

#[derive(Debug, Clone, Serialize)]
pub struct PackCbzResponse {
    pub journal_id: i64,
    pub chapter_id: i64,
    pub new_rel_path: String,
    pub file_size: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MoveChaptersRequest {
    pub chapter_ids: Vec<i64>,
    pub target_work_id: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MoveFolderRequest {
    pub target_work_id: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct MoveChaptersResponse {
    pub journal_id: i64,
    pub moved_count: usize,
    pub target_work_id: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RenameRequest {
    pub new_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RenameResponse {
    pub journal_id: i64,
    pub new_rel_path: String,
    pub new_original_title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DuplicateChapterCandidate {
    pub chapter: ChapterItem,
    pub work_favorite: bool,
    pub work_rating: Option<f64>,
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DuplicateGroup {
    pub group_key: String,
    pub match_type: String, // "exact_hash" | "similar_title"
    pub items: Vec<DuplicateChapterCandidate>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MergeDuplicatesRequest {
    pub keep_chapter_id: i64,
    pub remove_chapter_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MergeDuplicatesResponse {
    pub journal_id: i64,
    pub keep_chapter_id: i64,
    pub removed_count: usize,
    pub trashed_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct TrashResponse {
    pub journal_id: i64,
    pub trashed_path: String,
    pub removed_chapters: usize,
}

// ============================================================
// 基础安全辅助：回收站、文件名校验、op_journal 与完整性校验
// ============================================================

fn move_to_recycle_bin(path: &Path) -> CoreResult<()> {
    if !path.exists() {
        return Ok(());
    }

    #[cfg(test)]
    {
        // 单元测试不污染用户系统回收站，移入同目录 `.test_trash/` 以验证回收站迁移行为
        let trash_dir = path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(".test_trash");
        std::fs::create_dir_all(&trash_dir)?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("item");
        let dest = trash_dir.join(format!("{}_{}", now_unix_ms(), name));
        std::fs::rename(path, dest)?;
        Ok(())
    }

    #[cfg(not(test))]
    {
        trash::delete(path).map_err(|e| {
            CoreError::Io(std::io::Error::other(format!(
                "移入系统回收站失败 ({}): {e}",
                path.display()
            )))
        })
    }
}

fn validate_single_name(name: &str) -> CoreResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(CoreError::InvalidInput("名称不能为空或为保留目录名".to_string()));
    }
    let forbidden = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    if trimmed.chars().any(|c| forbidden.contains(&c) || c.is_control()) {
        return Err(CoreError::InvalidInput(
            "名称包含系统非法字符（< > : \" / \\ | ? *）".to_string(),
        ));
    }
    if trimmed.ends_with('.') || trimmed.ends_with(' ') {
        return Err(CoreError::InvalidInput("名称不能以空格或句点结尾".to_string()));
    }
    Ok(trimmed.to_string())
}

fn validate_subdir_rel(subdir: &str) -> CoreResult<Vec<String>> {
    let mut parts = Vec::new();
    for seg in subdir.replace('\\', "/").split('/') {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        parts.push(validate_single_name(s)?);
    }
    Ok(parts)
}

fn begin_journal(
    conn: &Connection,
    op_type: &str,
    payload: &serde_json::Value,
) -> CoreResult<i64> {
    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO op_journal (op_type, payload_json, status, created_at, updated_at)
         VALUES (?1, ?2, 'pending', ?3, ?3)",
        params![op_type, payload.to_string(), now],
    )?;
    Ok(conn.last_insert_rowid())
}

fn finish_journal(
    conn: &Connection,
    journal_id: i64,
    status: &str,
    error_message: Option<&str>,
) -> CoreResult<()> {
    let now = now_unix_ms();
    conn.execute(
        "UPDATE op_journal
         SET status = ?1, error_message = ?2, updated_at = ?3
         WHERE id = ?4",
        params![status, error_message, now, journal_id],
    )?;
    Ok(())
}

/// 启动恢复：清理异常中断残留的 `.mienna_tmp` 临时产物并标记 `rolled_back`。
pub fn recover_pending_journals(conn: &Connection) -> CoreResult<usize> {
    let mut stmt = conn.prepare(
        "SELECT id, payload_json FROM op_journal WHERE status = 'pending' ORDER BY id ASC",
    )?;
    let pending: Vec<(i64, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;

    let mut recovered = 0usize;
    for (id, payload_str) in pending {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&payload_str) {
            if let Some(tmp_path) = val.get("tmp_path").and_then(|v| v.as_str()) {
                let p = PathBuf::from(tmp_path);
                if p.exists() && p.to_string_lossy().ends_with(".mienna_tmp") {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(&p);
                    } else {
                        let _ = std::fs::remove_file(&p);
                    }
                }
            }
        }
        finish_journal(conn, id, "rolled_back", Some("进程异常中断，启动时已自动回滚"))?;
        recovered += 1;
    }

    if recovered > 0 {
        warn!(recovered, "已自动恢复未完成的 op_journal 事务记录");
    }
    Ok(recovered)
}

pub fn list_op_journal(conn: &Connection, limit: usize) -> CoreResult<Vec<OpJournalEntry>> {
    let mut stmt = conn.prepare(
        "SELECT id, op_type, payload_json, status, error_message, created_at, updated_at
         FROM op_journal
         ORDER BY id DESC
         LIMIT ?1",
    )?;
    let rows = stmt
        .query_map([limit.min(200) as i64], |r| {
            Ok(OpJournalEntry {
                id: r.get(0)?,
                op_type: r.get(1)?,
                payload_json: r.get(2)?,
                status: r.get(3)?,
                error_message: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn unique_dest_path(dir: &Path, file_name: &str) -> PathBuf {
    let direct = dir.join(file_name);
    if !direct.exists() {
        return direct;
    }
    let path_obj = Path::new(file_name);
    let stem = path_obj
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(file_name);
    let ext = path_obj.extension().and_then(|s| s.to_str());

    for idx in 1..=999 {
        let candidate_name = match ext {
            Some(e) => format!("{stem} ({idx}).{e}"),
            None => format!("{stem} ({idx})"),
        };
        let candidate = dir.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{}_{file_name}", now_unix_ms()))
}

fn copy_file_verified(src: &Path, dst: &Path) -> CoreResult<()> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = PathBuf::from(format!("{}.mienna_tmp", dst.display()));
    if tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
    }

    let expected_len = std::fs::metadata(src)?.len();
    let copied = std::fs::copy(src, &tmp)?;
    let actual_len = std::fs::metadata(&tmp)?.len();
    if copied != expected_len || actual_len != expected_len {
        let _ = std::fs::remove_file(&tmp);
        return Err(CoreError::Io(std::io::Error::other(format!(
            "文件复制完整性校验失败: 期望 {expected_len} 字节，实际 {actual_len} 字节"
        ))));
    }
    std::fs::rename(&tmp, dst)?;
    Ok(())
}

fn copy_dir_recursive_verified(src: &Path, dst: &Path) -> CoreResult<()> {
    let tmp = PathBuf::from(format!("{}.mienna_tmp", dst.display()));
    if tmp.exists() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
    std::fs::create_dir_all(&tmp)?;

    let mut expected_files = 0usize;
    let mut expected_bytes = 0u64;

    let copy_res: CoreResult<()> = (|| {
        for entry in WalkDir::new(src).follow_links(false) {
            let entry = entry.map_err(|e| CoreError::Io(std::io::Error::other(e.to_string())))?;
            let rel = entry
                .path()
                .strip_prefix(src)
                .map_err(|e| CoreError::Io(std::io::Error::other(e.to_string())))?;
            if rel.as_os_str().is_empty() {
                continue;
            }
            let target = tmp.join(rel);
            if entry.file_type().is_dir() {
                std::fs::create_dir_all(&target)?;
            } else if entry.file_type().is_file() {
                if let Some(p) = target.parent() {
                    std::fs::create_dir_all(p)?;
                }
                let src_len = entry.metadata().map(|m| m.len()).unwrap_or(0);
                std::fs::copy(entry.path(), &target)?;
                let dst_len = std::fs::metadata(&target)?.len();
                if dst_len != src_len {
                    return Err(CoreError::Io(std::io::Error::other("目录文件复制校验不一致")));
                }
                expected_files += 1;
                expected_bytes += dst_len;
            }
        }
        Ok(())
    })();

    if let Err(err) = copy_res {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(err);
    }

    // 二次盘点校验文件总数与总字节数
    let mut verified_files = 0usize;
    let mut verified_bytes = 0u64;
    for entry in WalkDir::new(&tmp).follow_links(false).into_iter().flatten() {
        if entry.file_type().is_file() {
            verified_files += 1;
            verified_bytes += entry.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    if verified_files != expected_files || verified_bytes != expected_bytes {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(CoreError::Io(std::io::Error::other("目录完整性二次校验失败")));
    }

    std::fs::rename(&tmp, dst)?;
    Ok(())
}

/// 将图片文件夹无损打包为 CBZ（Store 模式不重编码图片，同时保留 ComicInfo.xml / info.json），并进行完整性校验。
fn pack_dir_to_cbz_verified(src_dir: &Path, dst_cbz: &Path) -> CoreResult<usize> {
    let image_names = list_dir_image_entries(src_dir)?;
    if image_names.is_empty() {
        return Err(CoreError::InvalidInput(format!(
            "目录内未找到任何图片文件，无法打包 CBZ: {}",
            src_dir.display()
        )));
    }

    // 同时带上目录直属的 ComicInfo.xml / info.json / details.json 避免丢元数据
    let mut sidecars = Vec::new();
    if let Ok(read_dir) = std::fs::read_dir(src_dir) {
        for entry in read_dir.flatten() {
            let p = entry.path();
            if p.is_file() {
                if let Some(name) = entry.file_name().to_str() {
                    let lower = name.to_ascii_lowercase();
                    if matches!(lower.as_str(), "comicinfo.xml" | "info.json" | "details.json") {
                        sidecars.push(name.to_string());
                    }
                }
            }
        }
    }

    let tmp = PathBuf::from(format!("{}.mienna_tmp", dst_cbz.display()));
    if tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
    }
    if let Some(parent) = dst_cbz.parent() {
        std::fs::create_dir_all(parent)?;
    }

    let write_res: CoreResult<()> = (|| {
        let file = File::create(&tmp)?;
        let mut zip = ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);

        for name in image_names.iter().chain(sidecars.iter()) {
            let mut src_file = File::open(src_dir.join(name))?;
            let mut buf = Vec::new();
            src_file.read_to_end(&mut buf)?;
            zip.start_file(name, opts)
                .map_err(|e| CoreError::Archive(format!("写入 CBZ 条目 {name} 失败: {e}")))?;
            zip.write_all(&buf)?;
        }
        zip.finish()
            .map_err(|e| CoreError::Archive(format!("完成 CBZ 写入失败: {e}")))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }

    // 校验 CBZ 完整性：可打开中央目录且图片条目数完全一致
    let verify_res: CoreResult<usize> = (|| {
        let f = File::open(&tmp)?;
        let mut archive = ZipArchive::new(f)
            .map_err(|e| CoreError::Archive(format!("校验新建 CBZ 失败: {e}")))?;
        let mut img_count = 0usize;
        for i in 0..archive.len() {
            let entry = archive
                .by_index(i)
                .map_err(|e| CoreError::Archive(format!("校验 CBZ 条目失败: {e}")))?;
            if !entry.is_dir() && is_image_path(Path::new(entry.name())) {
                img_count += 1;
            }
        }
        if img_count != image_names.len() {
            return Err(CoreError::Archive(format!(
                "CBZ 图片条目校验不一致: 期望 {}，实际 {img_count}",
                image_names.len()
            )));
        }
        Ok(img_count)
    })();

    match verify_res {
        Ok(count) => {
            std::fs::rename(&tmp, dst_cbz)?;
            Ok(count)
        }
        Err(err) => {
            let _ = std::fs::remove_file(&tmp);
            Err(err)
        }
    }
}

fn dir_contains_direct_images(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .ok()
        .map(|rd| {
            rd.flatten()
                .any(|e| e.path().is_file() && is_image_path(&e.path()))
        })
        .unwrap_or(false)
}

// ============================================================
// 1. 事务化导入（默认复制不删源）
// ============================================================

pub fn import_paths(db: &Database, req: &ImportPathsRequest) -> CoreResult<ImportPathsResponse> {
    if req.source_paths.is_empty() {
        return Err(CoreError::InvalidInput("未提供待导入的文件或目录路径".to_string()));
    }

    let root_path: PathBuf = {
        let conn = db.get_conn()?;
        let p: Option<String> = conn
            .query_row(
                "SELECT path FROM library_roots WHERE id = ?1",
                [req.root_id],
                |r| r.get(0),
            )
            .optional()?;
        match p {
            Some(s) => PathBuf::from(s),
            None => return Err(CoreError::NotFound(format!("未找到根目录 id={}", req.root_id))),
        }
    };

    let mut target_dir = root_path.clone();
    if let Some(sub) = req.target_subdir.as_deref() {
        for seg in validate_subdir_rel(sub)? {
            target_dir.push(seg);
        }
    }
    std::fs::create_dir_all(&target_dir)?;

    let mut validated_sources = Vec::new();
    for raw in &req.source_paths {
        let p = PathBuf::from(raw.trim());
        if !p.exists() {
            return Err(CoreError::NotFound(format!("导入源路径不存在: {raw}")));
        }
        if p.is_dir() && target_dir.starts_with(&p) {
            return Err(CoreError::InvalidInput(format!(
                "不能将目录导入到自身或子目录内: {raw}"
            )));
        }
        if p.is_file() && SourceType::from_file_path(&p).is_none() {
            return Err(CoreError::InvalidInput(format!(
                "不支持的文件格式: {raw}"
            )));
        }
        validated_sources.push(p);
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "import",
            &serde_json::json!({
                "root_id": req.root_id,
                "target_dir": target_dir.display().to_string(),
                "source_paths": req.source_paths,
                "delete_source": req.delete_source,
            }),
        )?
    };

    let mut created_targets: Vec<PathBuf> = Vec::new();
    let import_exec: CoreResult<()> = (|| {
        for src in &validated_sources {
            let name = src
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| CoreError::InvalidInput("无法解析源文件名".to_string()))?;

            if src.is_file() {
                let dst = unique_dest_path(&target_dir, name);
                copy_file_verified(src, &dst)?;
                created_targets.push(dst);
            } else if src.is_dir() {
                if req.folder_strategy == FolderImportStrategy::PackCbz
                    && dir_contains_direct_images(src)
                {
                    let dst = unique_dest_path(&target_dir, &format!("{name}.cbz"));
                    pack_dir_to_cbz_verified(src, &dst)?;
                    created_targets.push(dst);
                } else {
                    let dst = unique_dest_path(&target_dir, name);
                    copy_dir_recursive_verified(src, &dst)?;
                    created_targets.push(dst);
                }
            }
        }
        Ok(())
    })();

    if let Err(err) = import_exec {
        for created in &created_targets {
            if created.is_dir() {
                let _ = std::fs::remove_dir_all(created);
            } else {
                let _ = std::fs::remove_file(created);
            }
        }
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    // 扫描同步入库（单事务提交）
    let scan_report = match scanner::scan_root(db, req.root_id) {
        Ok(report) => report,
        Err(err) => {
            if let Ok(conn) = db.get_conn() {
                let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
            }
            return Err(err);
        }
    };

    {
        let conn = db.get_conn()?;
        finish_journal(&conn, journal_id, "committed", None)?;
    }

    // 仅在显式要求删除源且目标校验 + DB 提交全部成功后移入回收站
    let mut trashed_sources = 0usize;
    if req.delete_source {
        for src in &validated_sources {
            if move_to_recycle_bin(src).is_ok() {
                trashed_sources += 1;
            }
        }
    }

    info!(
        journal_id,
        imported = created_targets.len(),
        trashed_sources,
        "本地导入完成"
    );

    Ok(ImportPathsResponse {
        journal_id,
        imported_count: created_targets.len(),
        imported_paths: created_targets
            .into_iter()
            .map(|p| p.display().to_string())
            .collect(),
        trashed_sources,
        scan_report,
    })
}

// ============================================================
// 2. 图片文件夹原位无损打包 CBZ
// ============================================================

pub fn pack_chapter_to_cbz(db: &Database, chapter_id: i64) -> CoreResult<PackCbzResponse> {
    let loc = {
        let conn = db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };
    if loc.source_type != SourceType::Dir {
        return Err(CoreError::InvalidInput(
            "仅图片文件夹类型的篇目支持打包为 CBZ".to_string(),
        ));
    }
    if !loc.abs_path.is_dir() {
        return Err(CoreError::NotFound(format!(
            "源图片文件夹不存在: {}",
            loc.abs_path.display()
        )));
    }

    let parent_dir = loc
        .abs_path
        .parent()
        .ok_or_else(|| CoreError::InvalidInput("无法确定目录父级".to_string()))?;
    let dir_name = loc
        .abs_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CoreError::InvalidInput("无法解析文件夹名".to_string()))?;
    let dst_cbz = unique_dest_path(parent_dir, &format!("{dir_name}.cbz"));

    let new_rel_path = dst_cbz
        .strip_prefix(&loc.root_path)
        .map_err(|_| CoreError::InvalidInput("无法计算目标相对路径".to_string()))?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "pack_cbz",
            &serde_json::json!({
                "chapter_id": chapter_id,
                "old_abs": loc.abs_path.display().to_string(),
                "new_abs": dst_cbz.display().to_string(),
                "tmp_path": format!("{}.mienna_tmp", dst_cbz.display()),
            }),
        )?
    };

    let page_count = match pack_dir_to_cbz_verified(&loc.abs_path, &dst_cbz) {
        Ok(cnt) => cnt as i64,
        Err(err) => {
            if let Ok(conn) = db.get_conn() {
                let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
            }
            return Err(err);
        }
    };

    let new_hash = compute_content_hash(&dst_cbz, SourceType::Zip)?;
    let new_size = std::fs::metadata(&dst_cbz)?.len() as i64;
    let new_mtime = file_mtime_secs(&dst_cbz);
    let now = now_unix_ms();

    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;

        tx.execute(
            "UPDATE chapters
             SET rel_path = ?1,
                 source_type = 'zip',
                 content_hash = ?2,
                 page_count = ?3,
                 file_size = ?4,
                 file_mtime = ?5,
                 updated_at = ?6
             WHERE id = ?7",
            params![
                &new_rel_path,
                &new_hash,
                page_count,
                new_size,
                new_mtime,
                now,
                chapter_id
            ],
        )?;

        // 若单篇作品的 rel_path 指向原文件夹，同步迁移作品 rel_path
        tx.execute(
            "UPDATE works
             SET rel_path = ?1, updated_at = ?2
             WHERE id = ?3 AND is_single_chapter = 1 AND rel_path = ?4",
            params![&new_rel_path, now, loc.work_id, &loc.rel_path],
        )?;

        tx.execute(
            "DELETE FROM page_meta_cache WHERE chapter_id = ?1",
            [chapter_id],
        )?;

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        let _ = std::fs::remove_file(&dst_cbz);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    // DB 已安全提交，将原图片文件夹移入系统回收站
    if let Err(err) = move_to_recycle_bin(&loc.abs_path) {
        warn!(chapter_id, error = %err, "CBZ 打包已提交，但旧文件夹移入回收站失败");
    }

    Ok(PackCbzResponse {
        journal_id,
        chapter_id,
        new_rel_path,
        file_size: new_size,
    })
}

// ============================================================
// 3. 跨作品移动篇目（支持将单篇并入作者合集）
// ============================================================

pub fn move_chapters_to_work(
    db: &Database,
    req: &MoveChaptersRequest,
) -> CoreResult<MoveChaptersResponse> {
    if req.chapter_ids.is_empty() {
        return Err(CoreError::InvalidInput("未选择需要移动的篇目".to_string()));
    }

    let (target_root_id, target_root_path, target_work_rel, target_is_single, target_title) = {
        let conn = db.get_conn()?;
        let row: Option<(i64, String, String, i64, String)> = conn
            .query_row(
                "SELECT w.root_id, r.path, w.rel_path, w.is_single_chapter, w.original_title
                 FROM works w
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE w.id = ?1 AND w.deleted_at IS NULL",
                [req.target_work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        match row {
            Some(r) => (r.0, PathBuf::from(r.1), r.2, r.3 != 0, r.4),
            None => {
                return Err(CoreError::NotFound(format!(
                    "未找到目标作品 id={}",
                    req.target_work_id
                )))
            }
        }
    };

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "move_chapters",
            &serde_json::json!({
                "chapter_ids": req.chapter_ids,
                "target_work_id": req.target_work_id,
            }),
        )?
    };

    // 确定目标合集物理目录；若目标原本是孤立单篇文件，则自动为其建同名合集目录并把原篇目迁入
    let mut target_dir_abs = target_root_path.clone();
    let mut target_dir_rel = target_work_rel.clone();
    let mut promoted_target_chapter: Option<(i64, String, PathBuf, PathBuf)> = None;

    if target_is_single {
        let clean_folder = validate_single_name(&target_title)
            .unwrap_or_else(|_| format!("work_{}", req.target_work_id));
        let mut candidate_dir = target_root_path.join(&clean_folder);
        let mut candidate_rel = clean_folder.clone();
        if candidate_dir.exists() && !candidate_dir.is_dir() {
            candidate_rel = format!("{clean_folder}_collection");
            candidate_dir = target_root_path.join(&candidate_rel);
        }
        std::fs::create_dir_all(&candidate_dir)?;

        // 把目标单篇原有 chapter 一起迁入该合集目录
        let existing_ch_id: Option<i64> = {
            let conn = db.get_conn()?;
            conn.query_row(
                "SELECT id FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL LIMIT 1",
                [req.target_work_id],
                |r| r.get(0),
            )
            .optional()?
        };
        if let Some(cid) = existing_ch_id {
            let ch_loc = {
                let conn = db.get_conn()?;
                queries::get_chapter_disk_location(&conn, cid)?
            };
            if ch_loc.abs_path.parent() != Some(candidate_dir.as_path()) {
                let leaf = ch_loc
                    .abs_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("chapter");
                let dst = unique_dest_path(&candidate_dir, leaf);
                if ch_loc.abs_path.is_dir() {
                    copy_dir_recursive_verified(&ch_loc.abs_path, &dst)?;
                } else {
                    copy_file_verified(&ch_loc.abs_path, &dst)?;
                }
                let new_rel = dst
                    .strip_prefix(&target_root_path)
                    .map_err(|_| CoreError::InvalidInput("路径计算失败".to_string()))?
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                promoted_target_chapter = Some((cid, new_rel, ch_loc.abs_path, dst));
            }
        }

        target_dir_abs = candidate_dir;
        target_dir_rel = candidate_rel;
    } else {
        for seg in target_work_rel.split('/') {
            if !seg.is_empty() {
                target_dir_abs.push(seg);
            }
        }
        std::fs::create_dir_all(&target_dir_abs)?;
    }

    // 逐个复制待移动篇目到目标目录并校验完整性
    struct MovedPlan {
        chapter_id: i64,
        old_work_id: i64,
        old_abs: PathBuf,
        new_abs: PathBuf,
        new_rel: String,
    }
    let mut plans: Vec<MovedPlan> = Vec::new();

    let copy_all_res: CoreResult<()> = (|| {
        for &cid in &req.chapter_ids {
            let loc = {
                let conn = db.get_conn()?;
                queries::get_chapter_disk_location(&conn, cid)?
            };
            if loc.work_id == req.target_work_id {
                continue;
            }
            if !loc.abs_path.exists() {
                return Err(CoreError::NotFound(format!(
                    "待移动篇目文件不存在: {}",
                    loc.abs_path.display()
                )));
            }
            let leaf = loc
                .abs_path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| CoreError::InvalidInput("无法解析源篇目名称".to_string()))?;
            let new_abs = unique_dest_path(&target_dir_abs, leaf);
            if loc.abs_path.is_dir() {
                copy_dir_recursive_verified(&loc.abs_path, &new_abs)?;
            } else {
                copy_file_verified(&loc.abs_path, &new_abs)?;
            }
            let new_rel = new_abs
                .strip_prefix(&target_root_path)
                .map_err(|_| CoreError::InvalidInput("无法计算移动后相对路径".to_string()))?
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/");

            plans.push(MovedPlan {
                chapter_id: cid,
                old_work_id: loc.work_id,
                old_abs: loc.abs_path,
                new_abs,
                new_rel,
            });
        }
        Ok(())
    })();

    if let Err(err) = copy_all_res {
        for p in &plans {
            if p.new_abs.is_dir() {
                let _ = std::fs::remove_dir_all(&p.new_abs);
            } else {
                let _ = std::fs::remove_file(&p.new_abs);
            }
        }
        if let Some((_, _, _, dst)) = &promoted_target_chapter {
            if dst.is_dir() {
                let _ = std::fs::remove_dir_all(dst);
            } else {
                let _ = std::fs::remove_file(dst);
            }
        }
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;

        tx.execute(
            "UPDATE works
             SET root_id = ?1, rel_path = ?2, is_single_chapter = 0, updated_at = ?3
             WHERE id = ?4",
            params![target_root_id, &target_dir_rel, now, req.target_work_id],
        )?;

        if let Some((cid, new_rel, _, _)) = &promoted_target_chapter {
            tx.execute(
                "UPDATE chapters SET rel_path = ?1, updated_at = ?2 WHERE id = ?3",
                params![new_rel, now, cid],
            )?;
        }

        let mut touched_old_works: HashSet<i64> = HashSet::new();
        for plan in &plans {
            touched_old_works.insert(plan.old_work_id);
            tx.execute(
                "UPDATE chapters
                 SET work_id = ?1, rel_path = ?2, updated_at = ?3
                 WHERE id = ?4",
                params![req.target_work_id, &plan.new_rel, now, plan.chapter_id],
            )?;
            // 同步迁移该篇目的好本子 / 标记归属作品 ID
            tx.execute(
                "UPDATE good_doujins SET work_id = ?1 WHERE chapter_id = ?2",
                params![req.target_work_id, plan.chapter_id],
            )?;
            tx.execute(
                "UPDATE chapter_flags SET work_id = ?1 WHERE chapter_id = ?2",
                params![req.target_work_id, plan.chapter_id],
            )?;
        }

        // 若原作品已无任何活跃篇目，合并其标签/收藏后软删
        for old_wid in touched_old_works {
            let remaining: i64 = tx.query_row(
                "SELECT COUNT(1) FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
                [old_wid],
                |r| r.get(0),
            )?;
            if remaining == 0 {
                tx.execute(
                    "INSERT OR IGNORE INTO work_tags (work_id, tag_id, source)
                     SELECT ?1, tag_id, source FROM work_tags WHERE work_id = ?2",
                    params![req.target_work_id, old_wid],
                )?;
                tx.execute(
                    "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                    params![now, old_wid],
                )?;
            }
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        for p in &plans {
            if p.new_abs.is_dir() {
                let _ = std::fs::remove_dir_all(&p.new_abs);
            } else {
                let _ = std::fs::remove_file(&p.new_abs);
            }
        }
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    // DB 已安全提交，将旧磁盘路径移入回收站
    if let Some((_, _, old_abs, _)) = &promoted_target_chapter {
        let _ = move_to_recycle_bin(old_abs);
    }
    for plan in &plans {
        let _ = move_to_recycle_bin(&plan.old_abs);
    }

    Ok(MoveChaptersResponse {
        journal_id,
        moved_count: plans.len(),
        target_work_id: req.target_work_id,
    })
}

// ============================================================
// 4. 事务化磁盘重命名（作品 & 篇目）
// ============================================================

pub fn rename_chapter_on_disk(
    db: &Database,
    chapter_id: i64,
    new_name: &str,
) -> CoreResult<RenameResponse> {
    let clean_stem = validate_single_name(new_name)?;
    let loc = {
        let conn = db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };
    if !loc.abs_path.exists() {
        return Err(CoreError::NotFound("源文件或目录不存在".to_string()));
    }

    let new_file_name = if loc.source_type == SourceType::Dir {
        clean_stem.clone()
    } else {
        let ext = loc
            .abs_path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        if ext.is_empty()
            || clean_stem
                .to_ascii_lowercase()
                .ends_with(&format!(".{}", ext.to_ascii_lowercase()))
        {
            clean_stem.clone()
        } else {
            format!("{clean_stem}.{ext}")
        }
    };

    let parent_dir = loc
        .abs_path
        .parent()
        .ok_or_else(|| CoreError::InvalidInput("无法解析父目录".to_string()))?;
    let new_abs = parent_dir.join(&new_file_name);
    if new_abs == loc.abs_path {
        return Ok(RenameResponse {
            journal_id: 0,
            new_rel_path: loc.rel_path,
            new_original_title: clean_stem,
        });
    }
    if new_abs.exists() {
        return Err(CoreError::Conflict("同目录下已存在同名文件或文件夹".to_string()));
    }

    let new_rel = new_abs
        .strip_prefix(&loc.root_path)
        .map_err(|_| CoreError::InvalidInput("无法计算新相对路径".to_string()))?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");
    let new_title = if loc.source_type == SourceType::Dir {
        new_file_name.clone()
    } else {
        Path::new(&new_file_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&new_file_name)
            .to_string()
    };

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "rename_chapter",
            &serde_json::json!({
                "chapter_id": chapter_id,
                "old_abs": loc.abs_path.display().to_string(),
                "new_abs": new_abs.display().to_string(),
            }),
        )?
    };

    if let Err(err) = std::fs::rename(&loc.abs_path, &new_abs) {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(CoreError::Io(err));
    }

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE chapters SET rel_path = ?1, original_title = ?2, updated_at = ?3 WHERE id = ?4",
            params![&new_rel, &new_title, now, chapter_id],
        )?;
        tx.execute(
            "UPDATE works
             SET rel_path = ?1, original_title = ?2, updated_at = ?3
             WHERE id = ?4 AND is_single_chapter = 1 AND rel_path = ?5",
            params![&new_rel, &new_title, now, loc.work_id, &loc.rel_path],
        )?;
        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        let _ = std::fs::rename(&new_abs, &loc.abs_path);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    Ok(RenameResponse {
        journal_id,
        new_rel_path: new_rel,
        new_original_title: new_title,
    })
}

pub fn rename_work_on_disk(
    db: &Database,
    work_id: i64,
    new_name: &str,
) -> CoreResult<RenameResponse> {
    let clean_name = validate_single_name(new_name)?;
    let (root_path, old_rel, is_single): (PathBuf, String, bool) = {
        let conn = db.get_conn()?;
        let row: Option<(String, String, i64)> = conn
            .query_row(
                "SELECT r.path, w.rel_path, w.is_single_chapter
                 FROM works w JOIN library_roots r ON r.id = w.root_id
                 WHERE w.id = ?1 AND w.deleted_at IS NULL",
                [work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match row {
            Some(r) => (PathBuf::from(r.0), r.1, r.2 != 0),
            None => return Err(CoreError::NotFound(format!("未找到作品 id={work_id}"))),
        }
    };

    if is_single {
        let first_ch_id: Option<i64> = {
            let conn = db.get_conn()?;
            conn.query_row(
                "SELECT id FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL LIMIT 1",
                [work_id],
                |r| r.get(0),
            )
            .optional()?
        };
        if let Some(cid) = first_ch_id {
            return rename_chapter_on_disk(db, cid, &clean_name);
        }
    }

    let mut old_abs = root_path.clone();
    for seg in old_rel.split('/') {
        if !seg.is_empty() {
            old_abs.push(seg);
        }
    }
    if !old_abs.exists() {
        return Err(CoreError::NotFound("原作品目录不存在".to_string()));
    }
    let parent_dir = old_abs
        .parent()
        .ok_or_else(|| CoreError::InvalidInput("无法解析作品父目录".to_string()))?;
    let new_abs = parent_dir.join(&clean_name);
    if new_abs == old_abs {
        return Ok(RenameResponse {
            journal_id: 0,
            new_rel_path: old_rel,
            new_original_title: clean_name,
        });
    }
    if new_abs.exists() {
        return Err(CoreError::Conflict("同目录下已存在同名目录".to_string()));
    }

    let new_rel = new_abs
        .strip_prefix(&root_path)
        .map_err(|_| CoreError::InvalidInput("无法计算新相对路径".to_string()))?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "rename_work",
            &serde_json::json!({
                "work_id": work_id,
                "old_abs": old_abs.display().to_string(),
                "new_abs": new_abs.display().to_string(),
            }),
        )?
    };

    if let Err(err) = std::fs::rename(&old_abs, &new_abs) {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(CoreError::Io(err));
    }

    let now = now_unix_ms();
    let old_prefix = format!("{old_rel}/");
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;

        tx.execute(
            "UPDATE works SET rel_path = ?1, original_title = ?2, updated_at = ?3 WHERE id = ?4",
            params![&new_rel, &clean_name, now, work_id],
        )?;

        let chapters: Vec<(i64, String, Option<String>)> = {
            let mut stmt = tx.prepare(
                "SELECT id, rel_path, folder_rel_path FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
            )?;
            let rows = stmt
                .query_map([work_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };

        for (cid, ch_rel, folder_rel) in chapters {
            if let Some(rest) = ch_rel.strip_prefix(&old_prefix) {
                let updated_ch_rel = format!("{new_rel}/{rest}");
                let updated_folder_rel = folder_rel
                    .as_deref()
                    .and_then(|f| f.strip_prefix(&old_prefix))
                    .map(|frest| format!("{new_rel}/{frest}"))
                    .or(folder_rel);
                tx.execute(
                    "UPDATE chapters SET rel_path = ?1, folder_rel_path = ?2, updated_at = ?3 WHERE id = ?4",
                    params![updated_ch_rel, updated_folder_rel, now, cid],
                )?;
            }
        }

        let folders: Vec<(i64, String)> = {
            let mut stmt = tx.prepare(
                "SELECT id, rel_path FROM chapter_folders WHERE work_id = ?1 AND deleted_at IS NULL",
            )?;
            let rows = stmt
                .query_map([work_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (fid, f_rel) in folders {
            if let Some(rest) = f_rel.strip_prefix(&old_prefix) {
                let updated_f_rel = format!("{new_rel}/{rest}");
                tx.execute(
                    "UPDATE chapter_folders SET rel_path = ?1, updated_at = ?2 WHERE id = ?3",
                    params![updated_f_rel, now, fid],
                )?;
            }
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        let _ = std::fs::rename(&new_abs, &old_abs);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    Ok(RenameResponse {
        journal_id,
        new_rel_path: new_rel,
        new_original_title: clean_name,
    })
}

// ============================================================
// 5. 重复项发现与安全合并（保留进度/译名/收藏/标签，淘汰项进回收站）
// ============================================================

pub fn find_duplicates(conn: &Connection) -> CoreResult<Vec<DuplicateGroup>> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.sync_uid, c.work_id, w.root_id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                c.rel_path, c.source_type, c.original_title, c.translated_title,
                COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) AS display_title,
                c.page_count, c.read_page, c.is_read, c.last_read_at,
                c.marked_read_at, c.last_opened_at,
                CASE WHEN gd.chapter_id IS NOT NULL THEN 1 ELSE 0 END AS is_good_doujin,
                gd.marked_at AS good_doujin_at,
                CASE WHEN cf.chapter_id IS NOT NULL THEN 1 ELSE 0 END AS is_flagged,
                cf.marked_at AS flagged_at,
                c.file_size, c.file_mtime, c.updated_at,
                MAX(c.updated_at, COALESCE(c.custom_cover_updated_at, 0)) AS cover_version,
                c.custom_order,
                w.favorite, w.rating, c.content_hash
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         LEFT JOIN good_doujins gd ON gd.chapter_id = c.id
         LEFT JOIN chapter_flags cf ON cf.chapter_id = c.id
         WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL AND w.hidden_at IS NULL
         ORDER BY c.id ASC",
    )?;

    let all: Vec<DuplicateChapterCandidate> = stmt
        .query_map([], |row| {
            Ok(DuplicateChapterCandidate {
                chapter: ChapterItem {
                    id: row.get(0)?,
                    sync_uid: row.get(1)?,
                    work_id: row.get(2)?,
                    root_id: row.get(3)?,
                    work_title: row.get(4)?,
                    rel_path: row.get(5)?,
                    folder_id: None,
                    folder_rel_path: None,
                    folder_display_title: None,
                    source_type: row.get(6)?,
                    original_title: row.get(7)?,
                    translated_title: row.get(8)?,
                    display_title: row.get(9)?,
                    page_count: row.get(10)?,
                    read_page: row.get(11)?,
                    is_read: row.get::<_, i64>(12)? != 0,
                    last_read_at: row.get(13)?,
                    marked_read_at: row.get(14)?,
                    last_opened_at: row.get(15)?,
                    is_good_doujin: row.get::<_, i64>(16)? != 0,
                    good_doujin_at: row.get(17)?,
                    is_flagged: row.get::<_, i64>(18)? != 0,
                    flagged_at: row.get(19)?,
                    file_size: row.get(20)?,
                    file_mtime: row.get(21)?,
                    updated_at: row.get(22)?,
                    cover_version: row.get(23)?,
                    custom_order: row.get(24)?,
                    personal_lists: Vec::new(),
                },
                work_favorite: row.get::<_, i64>(25)? != 0,
                work_rating: row.get(26)?,
                content_hash: row.get(27)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    let mut exact_grouped_ids: HashSet<i64> = HashSet::new();

    // 1) 按 content_hash 精确重复分组
    let mut by_hash: HashMap<String, Vec<DuplicateChapterCandidate>> = HashMap::new();
    for item in &all {
        if let Some(h) = item.content_hash.as_deref().filter(|s| !s.is_empty()) {
            by_hash.entry(h.to_string()).or_default().push(item.clone());
        }
    }
    for (hash, items) in by_hash {
        if items.len() > 1 {
            for it in &items {
                exact_grouped_ids.insert(it.chapter.id);
            }
            groups.push(DuplicateGroup {
                group_key: format!("hash:{}", &hash[..hash.len().min(12)]),
                match_type: "exact_hash".to_string(),
                items,
            });
        }
    }

    // 2) 按标准化清洗标题相似分组（排除已全员在 exact_hash 里的）
    let mut by_title: BTreeMap<String, Vec<DuplicateChapterCandidate>> = BTreeMap::new();
    for item in &all {
        if exact_grouped_ids.contains(&item.chapter.id) {
            continue;
        }
        let norm = normalized_similarity_title(&item.chapter.original_title);
        if norm.chars().count() >= 2 {
            by_title.entry(norm).or_default().push(item.clone());
        }
    }
    for (norm, items) in by_title {
        if items.len() > 1 {
            groups.push(DuplicateGroup {
                group_key: format!("title:{norm}"),
                match_type: "similar_title".to_string(),
                items,
            });
        }
    }

    Ok(groups)
}

pub fn merge_duplicates(
    db: &Database,
    req: &MergeDuplicatesRequest,
) -> CoreResult<MergeDuplicatesResponse> {
    let remove_ids: Vec<i64> = req
        .remove_chapter_ids
        .iter()
        .copied()
        .filter(|&id| id != req.keep_chapter_id)
        .collect();
    if remove_ids.is_empty() {
        return Err(CoreError::InvalidInput("未提供需要淘汰的重复篇目".to_string()));
    }

    // 预查询所有涉及篇目的磁盘路径与元数据
    let keep_loc = {
        let conn = db.get_conn()?;
        queries::get_chapter_disk_location(&conn, req.keep_chapter_id)?
    };
    let mut remove_locs = Vec::with_capacity(remove_ids.len());
    {
        let conn = db.get_conn()?;
        for &rid in &remove_ids {
            remove_locs.push(queries::get_chapter_disk_location(&conn, rid)?);
        }
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "merge_duplicates",
            &serde_json::json!({
                "keep_chapter_id": req.keep_chapter_id,
                "remove_chapter_ids": remove_ids,
            }),
        )?
    };

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;

        // 读取保留篇目当前状态
        let (mut best_read_page, mut best_is_read, mut best_last_read_at, mut best_ch_trans): (
            i64,
            bool,
            Option<i64>,
            Option<String>,
        ) = tx.query_row(
            "SELECT read_page, is_read, last_read_at, translated_title
             FROM chapters WHERE id = ?1",
            [req.keep_chapter_id],
            |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get(3)?)),
        )?;

        let (mut best_fav, mut best_rating, mut best_work_trans): (
            bool,
            Option<f64>,
            Option<String>,
        ) = tx.query_row(
            "SELECT favorite, rating, translated_title FROM works WHERE id = ?1",
            [keep_loc.work_id],
            |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?, r.get(2)?)),
        )?;

        let mut removed_work_ids: HashSet<i64> = HashSet::new();

        for rloc in &remove_locs {
            let (rp, ir, lra, ctrans): (i64, bool, Option<i64>, Option<String>) = tx.query_row(
                "SELECT read_page, is_read, last_read_at, translated_title
                 FROM chapters WHERE id = ?1",
                [rloc.chapter_id],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?, r.get(3)?)),
            )?;
            best_is_read = best_is_read || ir;
            best_read_page = best_read_page.max(rp);
            best_last_read_at = match (best_last_read_at, lra) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            if best_ch_trans
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
            {
                if let Some(t) = ctrans.filter(|s| !s.trim().is_empty()) {
                    best_ch_trans = Some(t);
                }
            }

            // 迁移书签、好本子与标记至保留篇目
            tx.execute(
                "UPDATE bookmarks SET chapter_id = ?1, updated_at = ?2 WHERE chapter_id = ?3",
                params![req.keep_chapter_id, now, rloc.chapter_id],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO good_doujins (chapter_id, work_id, marked_at)
                 SELECT ?1, ?2, marked_at FROM good_doujins WHERE chapter_id = ?3",
                params![req.keep_chapter_id, keep_loc.work_id, rloc.chapter_id],
            )?;
            tx.execute(
                "DELETE FROM good_doujins WHERE chapter_id = ?1",
                [rloc.chapter_id],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO chapter_flags (chapter_id, work_id, marked_at)
                 SELECT ?1, ?2, marked_at FROM chapter_flags WHERE chapter_id = ?3",
                params![req.keep_chapter_id, keep_loc.work_id, rloc.chapter_id],
            )?;
            tx.execute(
                "DELETE FROM chapter_flags WHERE chapter_id = ?1",
                [rloc.chapter_id],
            )?;

            // 合并淘汰篇目所属作品的收藏、评分、译名、标签、合集
            if rloc.work_id != keep_loc.work_id {
                removed_work_ids.insert(rloc.work_id);
                let (wf, wr, wt): (bool, Option<f64>, Option<String>) = tx.query_row(
                    "SELECT favorite, rating, translated_title FROM works WHERE id = ?1",
                    [rloc.work_id],
                    |r| Ok((r.get::<_, i64>(0)? != 0, r.get(1)?, r.get(2)?)),
                )?;
                best_fav = best_fav || wf;
                best_rating = match (best_rating, wr) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (a, b) => a.or(b),
                };
                if best_work_trans
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                {
                    if let Some(t) = wt.filter(|s| !s.trim().is_empty()) {
                        best_work_trans = Some(t);
                    }
                }

                tx.execute(
                    "INSERT OR IGNORE INTO work_tags (work_id, tag_id, source)
                     SELECT ?1, tag_id, source FROM work_tags WHERE work_id = ?2",
                    params![keep_loc.work_id, rloc.work_id],
                )?;
                tx.execute(
                    "INSERT OR IGNORE INTO collection_items (collection_id, work_id, sort_order, added_at)
                     SELECT collection_id, ?1, sort_order, added_at
                     FROM collection_items WHERE work_id = ?2",
                    params![keep_loc.work_id, rloc.work_id],
                )?;
            }

            // 软删除淘汰篇目
            tx.execute(
                "UPDATE chapters SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, rloc.chapter_id],
            )?;
        }

        // 更新保留篇目与保留作品的合并后元数据
        tx.execute(
            "UPDATE chapters
             SET read_page = ?1, is_read = ?2, last_read_at = ?3, translated_title = ?4, updated_at = ?5
             WHERE id = ?6",
            params![
                best_read_page,
                i64::from(best_is_read),
                best_last_read_at,
                best_ch_trans,
                now,
                req.keep_chapter_id
            ],
        )?;
        tx.execute(
            "UPDATE works
             SET favorite = ?1, rating = ?2, translated_title = ?3, updated_at = ?4
             WHERE id = ?5",
            params![
                i64::from(best_fav),
                best_rating,
                best_work_trans,
                now,
                keep_loc.work_id
            ],
        )?;

        // 若淘汰作品下已无活跃篇目则软删除
        for rwid in removed_work_ids {
            let rem: i64 = tx.query_row(
                "SELECT COUNT(1) FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
                [rwid],
                |r| r.get(0),
            )?;
            if rem == 0 {
                tx.execute(
                    "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                    params![now, rwid],
                )?;
            }
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    // DB 已安全提交，将淘汰磁盘文件移入系统回收站
    let mut trashed_count = 0usize;
    for rloc in &remove_locs {
        if rloc.abs_path != keep_loc.abs_path && move_to_recycle_bin(&rloc.abs_path).is_ok() {
            trashed_count += 1;
        }
    }

    Ok(MergeDuplicatesResponse {
        journal_id,
        keep_chapter_id: req.keep_chapter_id,
        removed_count: remove_locs.len(),
        trashed_count,
    })
}

// ============================================================
// 6. 事务化移入系统回收站（作品 & 篇目）
// ============================================================

pub fn trash_work(db: &Database, work_id: i64) -> CoreResult<TrashResponse> {
    let (root_path, rel_path, ch_count): (PathBuf, String, usize) = {
        let conn = db.get_conn()?;
        let row: Option<(String, String, i64)> = conn
            .query_row(
                "SELECT r.path, w.rel_path,
                        (SELECT COUNT(1) FROM chapters c WHERE c.work_id = w.id AND c.deleted_at IS NULL)
                 FROM works w
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE w.id = ?1 AND w.deleted_at IS NULL",
                [work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match row {
            Some(r) => (PathBuf::from(r.0), r.1, r.2.max(0) as usize),
            None => return Err(CoreError::NotFound(format!("未找到作品 id={work_id}"))),
        }
    };

    let mut abs_path = root_path;
    for seg in rel_path.split('/') {
        if !seg.is_empty() {
            abs_path.push(seg);
        }
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "trash_work",
            &serde_json::json!({
                "work_id": work_id,
                "abs_path": abs_path.display().to_string(),
            }),
        )?
    };

    if let Err(err) = move_to_recycle_bin(&abs_path) {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE chapters SET deleted_at = ?1, updated_at = ?1 WHERE work_id = ?2 AND deleted_at IS NULL",
            params![now, work_id],
        )?;
        tx.execute(
            "UPDATE chapter_folders SET deleted_at = ?1, updated_at = ?1 WHERE work_id = ?2 AND deleted_at IS NULL",
            params![now, work_id],
        )?;
        tx.execute(
            "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, work_id],
        )?;
        tx.execute("DELETE FROM good_doujins WHERE work_id = ?1", [work_id])?;
        tx.execute("DELETE FROM chapter_flags WHERE work_id = ?1", [work_id])?;
        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
        }
        return Err(err);
    }

    Ok(TrashResponse {
        journal_id,
        trashed_path: abs_path.display().to_string(),
        removed_chapters: ch_count,
    })
}

pub fn trash_folder(db: &Database, folder_id: i64) -> CoreResult<TrashResponse> {
    let (work_id, root_path, rel_path, ch_count): (i64, PathBuf, String, usize) = {
        let conn = db.get_conn()?;
        let row: Option<(i64, String, String, i64)> = conn
            .query_row(
                "SELECT f.work_id, r.path, f.rel_path,
                        (SELECT COUNT(1) FROM chapters c WHERE c.work_id = f.work_id AND c.folder_rel_path = f.rel_path AND c.deleted_at IS NULL)
                 FROM chapter_folders f
                 JOIN works w ON w.id = f.work_id
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE f.id = ?1 AND f.deleted_at IS NULL AND w.deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        match row {
            Some(r) => (r.0, PathBuf::from(r.1), r.2, r.3.max(0) as usize),
            None => return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}"))),
        }
    };

    let mut abs_path = root_path;
    for seg in rel_path.split('/') {
        if !seg.is_empty() {
            abs_path.push(seg);
        }
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "trash_folder",
            &serde_json::json!({
                "folder_id": folder_id,
                "work_id": work_id,
                "abs_path": abs_path.display().to_string(),
            }),
        )?
    };

    if let Err(err) = move_to_recycle_bin(&abs_path) {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        let ch_ids: Vec<i64> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM chapters WHERE work_id = ?1 AND folder_rel_path = ?2 AND deleted_at IS NULL",
            )?;
            let rows = stmt
                .query_map(params![work_id, &rel_path], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        tx.execute(
            "UPDATE chapters SET deleted_at = ?1, updated_at = ?1
             WHERE work_id = ?2 AND folder_rel_path = ?3 AND deleted_at IS NULL",
            params![now, work_id, &rel_path],
        )?;
        tx.execute(
            "UPDATE chapter_folders SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, folder_id],
        )?;
        for cid in ch_ids {
            tx.execute("DELETE FROM good_doujins WHERE chapter_id = ?1", [cid])?;
            tx.execute("DELETE FROM chapter_flags WHERE chapter_id = ?1", [cid])?;
            tx.execute(
                "UPDATE personal_list_items SET deleted_at = ?1, updated_at = ?1 WHERE chapter_key = ?2 AND deleted_at IS NULL",
                params![now, cid],
            )?;
        }
        // 若所属作品已无任何活跃篇目，一并软删该空作品
        let remaining: i64 = tx.query_row(
            "SELECT COUNT(1) FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )?;
        if remaining == 0 {
            tx.execute(
                "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, work_id],
            )?;
        }
        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
        }
        return Err(err);
    }

    Ok(TrashResponse {
        journal_id,
        trashed_path: abs_path.display().to_string(),
        removed_chapters: ch_count,
    })
}

pub fn rename_folder_on_disk(
    db: &Database,
    folder_id: i64,
    new_name: &str,
) -> CoreResult<RenameResponse> {
    let clean_name = validate_single_name(new_name)?;
    let (work_id, root_path, old_rel): (i64, PathBuf, String) = {
        let conn = db.get_conn()?;
        let row: Option<(i64, String, String)> = conn
            .query_row(
                "SELECT f.work_id, r.path, f.rel_path
                 FROM chapter_folders f
                 JOIN works w ON w.id = f.work_id
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE f.id = ?1 AND f.deleted_at IS NULL AND w.deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match row {
            Some(r) => (r.0, PathBuf::from(r.1), r.2),
            None => return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}"))),
        }
    };

    let mut old_abs = root_path.clone();
    for seg in old_rel.split('/') {
        if !seg.is_empty() {
            old_abs.push(seg);
        }
    }
    if !old_abs.exists() || !old_abs.is_dir() {
        return Err(CoreError::NotFound("原文件夹目录不存在".to_string()));
    }
    let parent_dir = old_abs
        .parent()
        .ok_or_else(|| CoreError::InvalidInput("无法解析文件夹父目录".to_string()))?;
    let new_abs = parent_dir.join(&clean_name);
    if new_abs == old_abs {
        return Ok(RenameResponse {
            journal_id: 0,
            new_rel_path: old_rel,
            new_original_title: clean_name,
        });
    }
    if new_abs.exists() {
        return Err(CoreError::Conflict("同作者目录下已存在同名文件或文件夹".to_string()));
    }

    let new_rel = new_abs
        .strip_prefix(&root_path)
        .map_err(|_| CoreError::InvalidInput("无法计算新相对路径".to_string()))?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "rename_folder",
            &serde_json::json!({
                "folder_id": folder_id,
                "work_id": work_id,
                "old_abs": old_abs.display().to_string(),
                "new_abs": new_abs.display().to_string(),
            }),
        )?
    };

    if let Err(err) = std::fs::rename(&old_abs, &new_abs) {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(CoreError::Io(err));
    }

    let now = now_unix_ms();
    let old_prefix = format!("{old_rel}/");
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;

        let new_local_cover = crate::archive::local_cover::find_work_local_cover(&new_abs)
            .map(|(p, _)| p.display().to_string());
        tx.execute(
            "UPDATE chapter_folders
             SET rel_path = ?1,
                 original_title = ?2,
                 local_cover_path = ?3,
                 cover_source_chapter_rel = CASE
                     WHEN cover_source_chapter_rel LIKE ?4 THEN ?5 || SUBSTR(cover_source_chapter_rel, ?6)
                     ELSE cover_source_chapter_rel
                 END,
                 updated_at = ?7
             WHERE id = ?8",
            params![
                &new_rel,
                &clean_name,
                new_local_cover,
                format!("{old_prefix}%"),
                format!("{new_rel}/"),
                (old_prefix.chars().count() + 1) as i64,
                now,
                folder_id
            ],
        )?;

        let chapters: Vec<(i64, String)> = {
            let mut stmt = tx.prepare(
                "SELECT id, rel_path FROM chapters
                 WHERE work_id = ?1 AND folder_rel_path = ?2 AND deleted_at IS NULL",
            )?;
            let rows = stmt
                .query_map(params![work_id, &old_rel], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        for (cid, ch_rel) in chapters {
            if let Some(rest) = ch_rel.strip_prefix(&old_prefix) {
                let updated_ch_rel = format!("{new_rel}/{rest}");
                tx.execute(
                    "UPDATE chapters SET rel_path = ?1, folder_rel_path = ?2, updated_at = ?3 WHERE id = ?4",
                    params![updated_ch_rel, &new_rel, now, cid],
                )?;
            }
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        let _ = std::fs::rename(&new_abs, &old_abs);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    Ok(RenameResponse {
        journal_id,
        new_rel_path: new_rel,
        new_original_title: clean_name,
    })
}

pub fn move_folder_to_work(
    db: &Database,
    folder_id: i64,
    target_work_id: i64,
) -> CoreResult<MoveChaptersResponse> {
    let (src_work_id, src_root_path, old_rel, folder_name): (i64, PathBuf, String, String) = {
        let conn = db.get_conn()?;
        let row: Option<(i64, String, String, String)> = conn
            .query_row(
                "SELECT f.work_id, r.path, f.rel_path, f.original_title
                 FROM chapter_folders f
                 JOIN works w ON w.id = f.work_id
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE f.id = ?1 AND f.deleted_at IS NULL AND w.deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        match row {
            Some(r) => (r.0, PathBuf::from(r.1), r.2, r.3),
            None => return Err(CoreError::NotFound(format!("未找到文件夹 id={folder_id}"))),
        }
    };

    if src_work_id == target_work_id {
        return Ok(MoveChaptersResponse {
            journal_id: 0,
            moved_count: 0,
            target_work_id,
        });
    }

    let (target_root_path, target_work_rel): (PathBuf, String) = {
        let conn = db.get_conn()?;
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT r.path, w.rel_path
                 FROM works w
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE w.id = ?1 AND w.deleted_at IS NULL",
                [target_work_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match row {
            Some(r) => (PathBuf::from(r.0), r.1),
            None => return Err(CoreError::NotFound(format!("未找到目标作品 id={target_work_id}"))),
        }
    };

    let mut old_abs = src_root_path;
    for seg in old_rel.split('/') {
        if !seg.is_empty() {
            old_abs.push(seg);
        }
    }
    if !old_abs.exists() || !old_abs.is_dir() {
        return Err(CoreError::NotFound("原文件夹目录不存在".to_string()));
    }

    let mut target_work_abs = target_root_path.clone();
    for seg in target_work_rel.split('/') {
        if !seg.is_empty() {
            target_work_abs.push(seg);
        }
    }
    if !target_work_abs.exists() || !target_work_abs.is_dir() {
        return Err(CoreError::InvalidInput("目标作品不是有效目录，无法移入子文件夹".to_string()));
    }

    let dst_abs = target_work_abs.join(&folder_name);
    if dst_abs.exists() {
        return Err(CoreError::Conflict("目标作者目录下已存在同名子文件夹".to_string()));
    }
    let new_rel = dst_abs
        .strip_prefix(&target_root_path)
        .map_err(|_| CoreError::InvalidInput("无法计算目标相对路径".to_string()))?
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/");

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "move_folder",
            &serde_json::json!({
                "folder_id": folder_id,
                "src_work_id": src_work_id,
                "target_work_id": target_work_id,
                "old_abs": old_abs.display().to_string(),
                "dst_abs": dst_abs.display().to_string(),
            }),
        )?
    };

    // 同盘直接 rename，跨盘退化为复制 + 回收旧目录
    let moved_by_rename = match std::fs::rename(&old_abs, &dst_abs) {
        Ok(()) => true,
        Err(_) => {
            copy_dir_recursive_verified(&old_abs, &dst_abs)?;
            false
        }
    };

    let now = now_unix_ms();
    let old_prefix = format!("{old_rel}/");
    let db_res: CoreResult<usize> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        let new_local_cover = crate::archive::local_cover::find_work_local_cover(&dst_abs)
            .map(|(p, _)| p.display().to_string());
        tx.execute(
            "UPDATE chapter_folders
             SET work_id = ?1,
                 rel_path = ?2,
                 local_cover_path = ?3,
                 cover_source_chapter_rel = CASE
                     WHEN cover_source_chapter_rel LIKE ?4 THEN ?5 || SUBSTR(cover_source_chapter_rel, ?6)
                     ELSE cover_source_chapter_rel
                 END,
                 updated_at = ?7
             WHERE id = ?8",
            params![
                target_work_id,
                &new_rel,
                new_local_cover,
                format!("{old_prefix}%"),
                format!("{new_rel}/"),
                (old_prefix.chars().count() + 1) as i64,
                now,
                folder_id
            ],
        )?;

        let chapters: Vec<(i64, String)> = {
            let mut stmt = tx.prepare(
                "SELECT id, rel_path FROM chapters
                 WHERE work_id = ?1 AND folder_rel_path = ?2 AND deleted_at IS NULL",
            )?;
            let rows = stmt
                .query_map(params![src_work_id, &old_rel], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let moved_count = chapters.len();
        for (cid, ch_rel) in chapters {
            if let Some(rest) = ch_rel.strip_prefix(&old_prefix) {
                let updated_ch_rel = format!("{new_rel}/{rest}");
                tx.execute(
                    "UPDATE chapters
                     SET work_id = ?1, rel_path = ?2, folder_rel_path = ?3, updated_at = ?4
                     WHERE id = ?5",
                    params![target_work_id, updated_ch_rel, &new_rel, now, cid],
                )?;
                tx.execute(
                    "UPDATE good_doujins SET work_id = ?1 WHERE chapter_id = ?2",
                    params![target_work_id, cid],
                )?;
                tx.execute(
                    "UPDATE chapter_flags SET work_id = ?1 WHERE chapter_id = ?2",
                    params![target_work_id, cid],
                )?;
                tx.execute(
                    "UPDATE personal_list_items SET work_id = ?1 WHERE chapter_id = ?2",
                    params![target_work_id, cid],
                )?;
            }
        }
        tx.execute(
            "UPDATE works SET is_single_chapter = 0, date_added = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, target_work_id],
        )?;
        let src_remaining: i64 = tx.query_row(
            "SELECT COUNT(1) FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
            [src_work_id],
            |r| r.get(0),
        )?;
        if src_remaining == 0 {
            tx.execute(
                "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, src_work_id],
            )?;
        }
        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(moved_count)
    })();

    match db_res {
        Ok(moved_count) => {
            if !moved_by_rename {
                let _ = move_to_recycle_bin(&old_abs);
            }
            Ok(MoveChaptersResponse {
                journal_id,
                moved_count,
                target_work_id,
            })
        }
        Err(err) => {
            if moved_by_rename {
                let _ = std::fs::rename(&dst_abs, &old_abs);
            } else {
                let _ = std::fs::remove_dir_all(&dst_abs);
            }
            if let Ok(conn) = db.get_conn() {
                let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
            }
            Err(err)
        }
    }
}

pub fn trash_chapter(db: &Database, chapter_id: i64) -> CoreResult<TrashResponse> {
    let loc = {
        let conn = db.get_conn()?;
        queries::get_chapter_disk_location(&conn, chapter_id)?
    };

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "trash_chapter",
            &serde_json::json!({
                "chapter_id": chapter_id,
                "work_id": loc.work_id,
                "abs_path": loc.abs_path.display().to_string(),
            }),
        )?
    };

    if let Err(err) = move_to_recycle_bin(&loc.abs_path) {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE chapters SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, chapter_id],
        )?;
        tx.execute("DELETE FROM good_doujins WHERE chapter_id = ?1", [chapter_id])?;
        tx.execute("DELETE FROM chapter_flags WHERE chapter_id = ?1", [chapter_id])?;

        let remaining: i64 = tx.query_row(
            "SELECT COUNT(1) FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
            [loc.work_id],
            |r| r.get(0),
        )?;
        if remaining == 0 {
            tx.execute(
                "UPDATE works SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, loc.work_id],
            )?;
        } else if remaining == 1 {
            tx.execute(
                "UPDATE works SET is_single_chapter = 1, updated_at = ?1 WHERE id = ?2",
                params![now, loc.work_id],
            )?;
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "failed", Some(&err.to_string()));
        }
        return Err(err);
    }

    Ok(TrashResponse {
        journal_id,
        trashed_path: loc.abs_path.display().to_string(),
        removed_chapters: 1,
    })
}

// ============================================================
// 8. 同作品内三层合集桌面化拖拽（新建 / 移入 / 移出 + 全链路撤销）
// ============================================================

const MAX_FOLDER_UNDO_ENTRIES: usize = 20;

#[derive(Debug, Clone, Deserialize)]
pub struct CreateFolderFromChaptersRequest {
    pub chapter_ids: Vec<i64>,
    pub folder_name: String,
    pub target_custom_order: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AbsorbChaptersToFolderRequest {
    pub chapter_ids: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EjectChaptersFromFolderRequest {
    pub chapter_ids: Vec<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UndoFolderMoveRequest {
    pub undo_token: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FolderDragOpResponse {
    pub journal_id: i64,
    pub moved_count: usize,
    pub folder_id: Option<i64>,
    pub folder_rel_path: Option<String>,
    pub folder_emptied: bool,
    pub undo_token: Option<String>,
    pub detail: queries::WorkDetailResponse,
}

#[derive(Debug, Clone)]
struct MovedChapterUndoRecord {
    chapter_id: i64,
    old_rel_path: String,
    old_folder_rel_path: Option<String>,
    old_custom_order: i64,
    old_abs_path: PathBuf,
    new_abs_path: PathBuf,
}

#[derive(Debug, Clone)]
struct RemovedFolderUndoRecord {
    id: i64,
    rel_path: String,
    translated_title: Option<String>,
    title_updated_at: i64,
    custom_cover_path: Option<String>,
    custom_cover_hash: Option<String>,
    cover_source_chapter_rel: Option<String>,
    cover_source_page_index: Option<i64>,
    custom_cover_updated_at: i64,
    custom_order: i64,
    custom_order_updated_at: i64,
    abs_dir: PathBuf,
    local_cover_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
pub struct FolderMoveUndoSnapshot {
    work_id: i64,
    moved_chapters: Vec<MovedChapterUndoRecord>,
    created_folder_id: Option<i64>,
    created_folder_abs: Option<PathBuf>,
    removed_folders: Vec<RemovedFolderUndoRecord>,
}

/// 同作品内合集移入/移出/新建的进程内撤销快照池（FIFO 上限 20 条）。
pub struct FolderMoveUndoStore {
    seq: AtomicU64,
    entries: Mutex<VecDeque<(String, FolderMoveUndoSnapshot)>>,
}

impl Default for FolderMoveUndoStore {
    fn default() -> Self {
        Self::new()
    }
}

impl FolderMoveUndoStore {
    pub fn new() -> Self {
        Self {
            seq: AtomicU64::new(1),
            entries: Mutex::new(VecDeque::new()),
        }
    }

    fn insert(&self, snapshot: FolderMoveUndoSnapshot) -> String {
        let id = self.seq.fetch_add(1, Ordering::Relaxed);
        let token = format!("fu-{}-{id}", now_unix_ms());
        if let Ok(mut guard) = self.entries.lock() {
            while guard.len() >= MAX_FOLDER_UNDO_ENTRIES {
                guard.pop_front();
            }
            guard.push_back((token.clone(), snapshot));
        }
        token
    }

    fn take(&self, token: &str) -> Option<FolderMoveUndoSnapshot> {
        let mut guard = self.entries.lock().ok()?;
        let pos = guard.iter().position(|(t, _)| t == token)?;
        guard.remove(pos).map(|(_, snap)| snap)
    }
}

fn join_rel_path(root: &Path, rel: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    for seg in rel.replace('\\', "/").split('/') {
        if !seg.is_empty() {
            out.push(seg);
        }
    }
    out
}

fn path_to_rel_string(root: &Path, abs: &Path) -> CoreResult<String> {
    let stripped = abs
        .strip_prefix(root)
        .map_err(|_| CoreError::InvalidInput("相对路径计算失败".to_string()))?;
    Ok(stripped
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/"))
}

fn move_entry_same_volume(src: &Path, dst: &Path) -> CoreResult<()> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            if src.is_dir() {
                copy_dir_recursive_verified(src, dst)?;
                std::fs::remove_dir_all(src)?;
            } else {
                copy_file_verified(src, dst)?;
                std::fs::remove_file(src)?;
            }
            Ok(())
        }
    }
}

fn is_folder_housekeeping_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    if local_cover::is_cover_image_file(path) {
        return true;
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(name.as_str(), ".nomedia" | "desktop.ini" | "thumbs.db")
}

/// 当源合集下已无任何活跃篇目时：先快照保存合集元信息与外置封面字节，
/// 若目录中不存在未知用户文件则安全删除空目录，并软删除 `chapter_folders` 行。
fn cleanup_empty_folder_if_safe(
    tx: &rusqlite::Transaction<'_>,
    work_id: i64,
    root_path: &Path,
    folder_rel: &str,
    now: i64,
) -> CoreResult<Option<RemovedFolderUndoRecord>> {
    let remaining: i64 = tx.query_row(
        "SELECT COUNT(1) FROM chapters WHERE work_id = ?1 AND folder_rel_path = ?2 AND deleted_at IS NULL",
        params![work_id, folder_rel],
        |r| r.get(0),
    )?;
    if remaining > 0 {
        return Ok(None);
    }

    let folder_row: Option<(
        i64,
        Option<String>,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i64>,
        i64,
        i64,
        i64,
    )> = tx
        .query_row(
            "SELECT id, translated_title, title_updated_at, custom_cover_path, custom_cover_hash,
                    cover_source_chapter_rel, cover_source_page_index, custom_cover_updated_at,
                    custom_order, custom_order_updated_at
             FROM chapter_folders
             WHERE work_id = ?1 AND rel_path = ?2 AND deleted_at IS NULL",
            params![work_id, folder_rel],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                ))
            },
        )
        .optional()?;

    let Some(row) = folder_row else {
        return Ok(None);
    };

    let abs_dir = join_rel_path(root_path, folder_rel);
    let local_cover_bytes = if abs_dir.is_dir() {
        local_cover::find_work_local_cover(&abs_dir)
            .and_then(|(p, _)| std::fs::read(p).ok())
            .filter(|b| !b.is_empty())
    } else {
        None
    };

    if abs_dir.is_dir() {
        let entries: Vec<PathBuf> = std::fs::read_dir(&abs_dir)?
            .flatten()
            .map(|e| e.path())
            .collect();
        if entries.iter().all(|p| is_folder_housekeeping_file(p)) {
            for p in &entries {
                let _ = std::fs::remove_file(p);
            }
            let _ = std::fs::remove_dir(&abs_dir);
        }
    }

    tx.execute(
        "UPDATE chapter_folders SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
        params![now, row.0],
    )?;

    Ok(Some(RemovedFolderUndoRecord {
        id: row.0,
        rel_path: folder_rel.to_string(),
        translated_title: row.1,
        title_updated_at: row.2,
        custom_cover_path: row.3,
        custom_cover_hash: row.4,
        cover_source_chapter_rel: row.5,
        cover_source_page_index: row.6,
        custom_cover_updated_at: row.7,
        custom_order: row.8,
        custom_order_updated_at: row.9,
        abs_dir,
        local_cover_bytes,
    }))
}

fn rollback_moved_files(moved: &[MovedChapterUndoRecord]) {
    for rec in moved.iter().rev() {
        if rec.new_abs_path.exists() && !rec.old_abs_path.exists() {
            let _ = move_entry_same_volume(&rec.new_abs_path, &rec.old_abs_path);
        }
    }
}

/// 将同作品内的多篇（或单篇）卡片原地打包新建为一个三层合集子目录，保留所有章节 ID 与元数据，并支持一键撤销。
pub fn create_folder_from_chapters(
    db: &Database,
    undo_store: &FolderMoveUndoStore,
    work_id: i64,
    req: &CreateFolderFromChaptersRequest,
) -> CoreResult<FolderDragOpResponse> {
    let clean_name = validate_single_name(&req.folder_name)?;
    let mut unique_ids: Vec<i64> = Vec::with_capacity(req.chapter_ids.len());
    let mut seen_ids = HashSet::new();
    for &cid in &req.chapter_ids {
        if seen_ids.insert(cid) {
            unique_ids.push(cid);
        }
    }
    if unique_ids.is_empty() {
        return Err(CoreError::InvalidInput("未指定需要归入合集的篇目".to_string()));
    }

    let (root_path, work_rel, is_single) = {
        let conn = db.get_conn()?;
        let row: Option<(String, String, i64)> = conn
            .query_row(
                "SELECT r.path, w.rel_path, w.is_single_chapter
                 FROM works w
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE w.id = ?1 AND w.deleted_at IS NULL",
                [work_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match row {
            Some((rp, wr, single)) => (PathBuf::from(rp), wr, single != 0),
            None => return Err(CoreError::NotFound(format!("未找到作品 id={work_id}"))),
        }
    };
    if is_single {
        return Err(CoreError::InvalidInput("单篇作品不支持原地建子合集".to_string()));
    }

    let folder_rel = format!("{}/{}", work_rel.trim_end_matches('/'), clean_name);
    let folder_abs = join_rel_path(&root_path, &folder_rel);
    if folder_abs.exists() {
        return Err(CoreError::InvalidInput(format!(
            "目录下已存在同名合集或文件：{clean_name}"
        )));
    }
    {
        let conn = db.get_conn()?;
        let dup: i64 = conn.query_row(
            "SELECT COUNT(1) FROM chapter_folders WHERE work_id = ?1 AND rel_path = ?2 AND deleted_at IS NULL",
            params![work_id, &folder_rel],
            |r| r.get(0),
        )?;
        if dup > 0 {
            return Err(CoreError::InvalidInput(format!(
                "已存在同名合集：{clean_name}"
            )));
        }
    }

    struct ChapterMeta {
        id: i64,
        old_rel: String,
        old_folder_rel: Option<String>,
        old_custom_order: i64,
        abs_path: PathBuf,
    }
    let mut targets: Vec<ChapterMeta> = Vec::with_capacity(unique_ids.len());
    {
        let conn = db.get_conn()?;
        for &cid in &unique_ids {
            let loc = queries::get_chapter_disk_location(&conn, cid)?;
            if loc.work_id != work_id {
                return Err(CoreError::InvalidInput(format!(
                    "篇目 id={cid} 不属于作品 id={work_id}"
                )));
            }
            let (folder_rel_path, custom_order): (Option<String>, i64) = conn.query_row(
                "SELECT folder_rel_path, custom_order FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
                [cid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            targets.push(ChapterMeta {
                id: cid,
                old_rel: loc.rel_path,
                old_folder_rel: folder_rel_path,
                old_custom_order: custom_order,
                abs_path: loc.abs_path,
            });
        }
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "create_folder_from_chapters",
            &serde_json::json!({
                "work_id": work_id,
                "folder_rel": &folder_rel,
                "chapter_ids": &unique_ids,
            }),
        )?
    };

    std::fs::create_dir_all(&folder_abs)?;

    let mut moved_records: Vec<MovedChapterUndoRecord> = Vec::with_capacity(targets.len());
    let mut new_rels: Vec<(i64, String)> = Vec::with_capacity(targets.len());
    let move_res: CoreResult<()> = (|| {
        for ch in &targets {
            let leaf = ch
                .abs_path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| CoreError::InvalidInput("无法解析篇目文件名".to_string()))?;
            let dst = unique_dest_path(&folder_abs, leaf);
            move_entry_same_volume(&ch.abs_path, &dst)?;
            let new_rel = path_to_rel_string(&root_path, &dst)?;
            new_rels.push((ch.id, new_rel));
            moved_records.push(MovedChapterUndoRecord {
                chapter_id: ch.id,
                old_rel_path: ch.old_rel.clone(),
                old_folder_rel_path: ch.old_folder_rel.clone(),
                old_custom_order: ch.old_custom_order,
                old_abs_path: ch.abs_path.clone(),
                new_abs_path: dst,
            });
        }
        Ok(())
    })();

    if let Err(err) = move_res {
        rollback_moved_files(&moved_records);
        let _ = std::fs::remove_dir(&folder_abs);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let folder_custom_order = req.target_custom_order.unwrap_or_else(|| {
        targets
            .iter()
            .map(|c| c.old_custom_order)
            .min()
            .unwrap_or(0)
    });

    let mut created_folder_id = 0i64;
    let mut removed_folders: Vec<RemovedFolderUndoRecord> = Vec::new();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO chapter_folders (
                sync_uid, work_id, rel_path, original_title,
                custom_order, custom_order_updated_at, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6)",
            params![
                new_sync_uid(),
                work_id,
                &folder_rel,
                &clean_name,
                folder_custom_order,
                now
            ],
        )?;
        created_folder_id = tx.last_insert_rowid();

        for (cid, new_rel) in &new_rels {
            tx.execute(
                "UPDATE chapters
                 SET rel_path = ?1,
                     folder_rel_path = ?2,
                     updated_at = ?3
                 WHERE id = ?4",
                params![new_rel, &folder_rel, now, cid],
            )?;
        }

        let source_folders: HashSet<String> = targets
            .iter()
            .filter_map(|c| c.old_folder_rel.clone())
            .collect();
        for src_rel in source_folders {
            if let Some(removed) =
                cleanup_empty_folder_if_safe(&tx, work_id, &root_path, &src_rel, now)?
            {
                removed_folders.push(removed);
            }
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        rollback_moved_files(&moved_records);
        let _ = std::fs::remove_dir(&folder_abs);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let moved_count = moved_records.len();
    let undo_token = undo_store.insert(FolderMoveUndoSnapshot {
        work_id,
        moved_chapters: moved_records,
        created_folder_id: Some(created_folder_id),
        created_folder_abs: Some(folder_abs),
        removed_folders,
    });
    let detail = {
        let conn = db.get_conn()?;
        queries::get_work_detail(&conn, work_id)?
    };
    Ok(FolderDragOpResponse {
        journal_id,
        moved_count,
        folder_id: Some(created_folder_id),
        folder_rel_path: Some(folder_rel),
        folder_emptied: false,
        undo_token: Some(undo_token),
        detail,
    })
}

/// 将同作品内的指定篇目移入已有三层合集子目录，保留章节 ID 与全部元数据并支持一键撤销。
pub fn absorb_chapters_into_folder(
    db: &Database,
    undo_store: &FolderMoveUndoStore,
    folder_id: i64,
    req: &AbsorbChaptersToFolderRequest,
) -> CoreResult<FolderDragOpResponse> {
    let mut unique_ids: Vec<i64> = Vec::with_capacity(req.chapter_ids.len());
    let mut seen_ids = HashSet::new();
    for &cid in &req.chapter_ids {
        if seen_ids.insert(cid) {
            unique_ids.push(cid);
        }
    }
    if unique_ids.is_empty() {
        return Err(CoreError::InvalidInput("未指定需要移入合集的篇目".to_string()));
    }

    let (work_id, root_path, folder_rel) = {
        let conn = db.get_conn()?;
        let row: Option<(i64, String, String)> = conn
            .query_row(
                "SELECT f.work_id, r.path, f.rel_path
                 FROM chapter_folders f
                 JOIN works w ON w.id = f.work_id
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE f.id = ?1 AND f.deleted_at IS NULL AND w.deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match row {
            Some((wid, rp, rel)) => (wid, PathBuf::from(rp), rel),
            None => return Err(CoreError::NotFound(format!("未找到合集 id={folder_id}"))),
        }
    };
    let folder_abs = join_rel_path(&root_path, &folder_rel);
    std::fs::create_dir_all(&folder_abs)?;

    struct ChapterMeta {
        id: i64,
        old_rel: String,
        old_folder_rel: Option<String>,
        old_custom_order: i64,
        abs_path: PathBuf,
    }
    let mut targets: Vec<ChapterMeta> = Vec::new();
    {
        let conn = db.get_conn()?;
        for &cid in &unique_ids {
            let loc = queries::get_chapter_disk_location(&conn, cid)?;
            if loc.work_id != work_id {
                return Err(CoreError::InvalidInput(format!(
                    "篇目 id={cid} 不属于该合集所在作品"
                )));
            }
            let (old_folder_rel, custom_order): (Option<String>, i64) = conn.query_row(
                "SELECT folder_rel_path, custom_order FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
                [cid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if old_folder_rel.as_deref() == Some(folder_rel.as_str()) {
                continue;
            }
            targets.push(ChapterMeta {
                id: cid,
                old_rel: loc.rel_path,
                old_folder_rel,
                old_custom_order: custom_order,
                abs_path: loc.abs_path,
            });
        }
    }

    if targets.is_empty() {
        let conn = db.get_conn()?;
        let detail = queries::get_work_detail(&conn, work_id)?;
        return Ok(FolderDragOpResponse {
            journal_id: 0,
            moved_count: 0,
            folder_id: Some(folder_id),
            folder_rel_path: Some(folder_rel),
            folder_emptied: false,
            undo_token: None,
            detail,
        });
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "absorb_chapters_into_folder",
            &serde_json::json!({
                "work_id": work_id,
                "folder_id": folder_id,
                "folder_rel": &folder_rel,
                "chapter_ids": targets.iter().map(|c| c.id).collect::<Vec<_>>(),
            }),
        )?
    };

    let mut moved_records: Vec<MovedChapterUndoRecord> = Vec::with_capacity(targets.len());
    let mut new_rels: Vec<(i64, String)> = Vec::with_capacity(targets.len());
    let move_res: CoreResult<()> = (|| {
        for ch in &targets {
            let leaf = ch
                .abs_path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| CoreError::InvalidInput("无法解析篇目文件名".to_string()))?;
            let dst = unique_dest_path(&folder_abs, leaf);
            move_entry_same_volume(&ch.abs_path, &dst)?;
            let new_rel = path_to_rel_string(&root_path, &dst)?;
            new_rels.push((ch.id, new_rel));
            moved_records.push(MovedChapterUndoRecord {
                chapter_id: ch.id,
                old_rel_path: ch.old_rel.clone(),
                old_folder_rel_path: ch.old_folder_rel.clone(),
                old_custom_order: ch.old_custom_order,
                old_abs_path: ch.abs_path.clone(),
                new_abs_path: dst,
            });
        }
        Ok(())
    })();

    if let Err(err) = move_res {
        rollback_moved_files(&moved_records);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let mut removed_folders: Vec<RemovedFolderUndoRecord> = Vec::new();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        for (cid, new_rel) in &new_rels {
            tx.execute(
                "UPDATE chapters
                 SET rel_path = ?1,
                     folder_rel_path = ?2,
                     updated_at = ?3
                 WHERE id = ?4",
                params![new_rel, &folder_rel, now, cid],
            )?;
        }
        let source_folders: HashSet<String> = targets
            .iter()
            .filter_map(|c| c.old_folder_rel.clone())
            .collect();
        for src_rel in source_folders {
            if let Some(removed) =
                cleanup_empty_folder_if_safe(&tx, work_id, &root_path, &src_rel, now)?
            {
                removed_folders.push(removed);
            }
        }
        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        rollback_moved_files(&moved_records);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let moved_count = moved_records.len();
    let undo_token = undo_store.insert(FolderMoveUndoSnapshot {
        work_id,
        moved_chapters: moved_records,
        created_folder_id: None,
        created_folder_abs: None,
        removed_folders,
    });
    let detail = {
        let conn = db.get_conn()?;
        queries::get_work_detail(&conn, work_id)?
    };
    Ok(FolderDragOpResponse {
        journal_id,
        moved_count,
        folder_id: Some(folder_id),
        folder_rel_path: Some(folder_rel),
        folder_emptied: false,
        undo_token: Some(undo_token),
        detail,
    })
}

/// 将合集内指定篇目移回作者作品根目录；若合集被搬空，自动快照并清理空子目录。
pub fn eject_chapters_from_folder(
    db: &Database,
    undo_store: &FolderMoveUndoStore,
    folder_id: i64,
    req: &EjectChaptersFromFolderRequest,
) -> CoreResult<FolderDragOpResponse> {
    let mut unique_ids: Vec<i64> = Vec::with_capacity(req.chapter_ids.len());
    let mut seen_ids = HashSet::new();
    for &cid in &req.chapter_ids {
        if seen_ids.insert(cid) {
            unique_ids.push(cid);
        }
    }
    if unique_ids.is_empty() {
        return Err(CoreError::InvalidInput("未指定需要移出合集的篇目".to_string()));
    }

    let (work_id, root_path, work_rel, folder_rel, folder_custom_order) = {
        let conn = db.get_conn()?;
        let row: Option<(i64, String, String, String, i64)> = conn
            .query_row(
                "SELECT f.work_id, r.path, w.rel_path, f.rel_path, f.custom_order
                 FROM chapter_folders f
                 JOIN works w ON w.id = f.work_id
                 JOIN library_roots r ON r.id = w.root_id
                 WHERE f.id = ?1 AND f.deleted_at IS NULL AND w.deleted_at IS NULL",
                [folder_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        match row {
            Some((wid, rp, wr, fr, fco)) => (wid, PathBuf::from(rp), wr, fr, fco),
            None => return Err(CoreError::NotFound(format!("未找到合集 id={folder_id}"))),
        }
    };
    let work_abs = join_rel_path(&root_path, &work_rel);
    std::fs::create_dir_all(&work_abs)?;

    struct ChapterMeta {
        id: i64,
        old_rel: String,
        old_folder_rel: Option<String>,
        old_custom_order: i64,
        abs_path: PathBuf,
    }
    let mut targets: Vec<ChapterMeta> = Vec::new();
    {
        let conn = db.get_conn()?;
        for &cid in &unique_ids {
            let loc = queries::get_chapter_disk_location(&conn, cid)?;
            if loc.work_id != work_id {
                return Err(CoreError::InvalidInput(format!(
                    "篇目 id={cid} 不属于该合集所在作品"
                )));
            }
            let (old_folder_rel, custom_order): (Option<String>, i64) = conn.query_row(
                "SELECT folder_rel_path, custom_order FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
                [cid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if old_folder_rel.as_deref() != Some(folder_rel.as_str()) {
                continue;
            }
            targets.push(ChapterMeta {
                id: cid,
                old_rel: loc.rel_path,
                old_folder_rel,
                old_custom_order: custom_order,
                abs_path: loc.abs_path,
            });
        }
    }

    if targets.is_empty() {
        let conn = db.get_conn()?;
        let detail = queries::get_work_detail(&conn, work_id)?;
        return Ok(FolderDragOpResponse {
            journal_id: 0,
            moved_count: 0,
            folder_id: Some(folder_id),
            folder_rel_path: Some(folder_rel),
            folder_emptied: false,
            undo_token: None,
            detail,
        });
    }

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "eject_chapters_from_folder",
            &serde_json::json!({
                "work_id": work_id,
                "folder_id": folder_id,
                "folder_rel": &folder_rel,
                "chapter_ids": targets.iter().map(|c| c.id).collect::<Vec<_>>(),
            }),
        )?
    };

    let mut moved_records: Vec<MovedChapterUndoRecord> = Vec::with_capacity(targets.len());
    let mut new_rels: Vec<(i64, String)> = Vec::with_capacity(targets.len());
    let move_res: CoreResult<()> = (|| {
        for ch in &targets {
            let leaf = ch
                .abs_path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| CoreError::InvalidInput("无法解析篇目文件名".to_string()))?;
            let dst = unique_dest_path(&work_abs, leaf);
            move_entry_same_volume(&ch.abs_path, &dst)?;
            let new_rel = path_to_rel_string(&root_path, &dst)?;
            new_rels.push((ch.id, new_rel));
            moved_records.push(MovedChapterUndoRecord {
                chapter_id: ch.id,
                old_rel_path: ch.old_rel.clone(),
                old_folder_rel_path: ch.old_folder_rel.clone(),
                old_custom_order: ch.old_custom_order,
                old_abs_path: ch.abs_path.clone(),
                new_abs_path: dst,
            });
        }
        Ok(())
    })();

    if let Err(err) = move_res {
        rollback_moved_files(&moved_records);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let now = now_unix_ms();
    let mut removed_folders: Vec<RemovedFolderUndoRecord> = Vec::new();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;
        for (cid, new_rel) in &new_rels {
            if folder_custom_order > 0 {
                tx.execute(
                    "UPDATE chapters
                     SET rel_path = ?1,
                         folder_rel_path = NULL,
                         custom_order = ?2,
                         custom_order_updated_at = ?3,
                         updated_at = ?3
                     WHERE id = ?4",
                    params![new_rel, folder_custom_order, now, cid],
                )?;
            } else {
                tx.execute(
                    "UPDATE chapters
                     SET rel_path = ?1,
                         folder_rel_path = NULL,
                         updated_at = ?2
                     WHERE id = ?3",
                    params![new_rel, now, cid],
                )?;
            }
        }
        if let Some(removed) =
            cleanup_empty_folder_if_safe(&tx, work_id, &root_path, &folder_rel, now)?
        {
            removed_folders.push(removed);
        }
        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        rollback_moved_files(&moved_records);
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let folder_emptied = !removed_folders.is_empty();
    let moved_count = moved_records.len();
    let undo_token = undo_store.insert(FolderMoveUndoSnapshot {
        work_id,
        moved_chapters: moved_records,
        created_folder_id: None,
        created_folder_abs: None,
        removed_folders,
    });
    let detail = {
        let conn = db.get_conn()?;
        queries::get_work_detail(&conn, work_id)?
    };
    Ok(FolderDragOpResponse {
        journal_id,
        moved_count,
        folder_id: if folder_emptied { None } else { Some(folder_id) },
        folder_rel_path: if folder_emptied { None } else { Some(folder_rel) },
        folder_emptied,
        undo_token: Some(undo_token),
        detail,
    })
}

/// 一键撤销刚执行的同作品合集新建 / 移入 / 移出：原子迁回文件、复原被清理的空合集及其译名与自定义封面。
pub fn undo_folder_move(
    db: &Database,
    undo_store: &FolderMoveUndoStore,
    undo_token: &str,
) -> CoreResult<FolderDragOpResponse> {
    let snapshot = undo_store
        .take(undo_token)
        .ok_or_else(|| CoreError::NotFound("合集移动撤销快照已过期或不存在".to_string()))?;

    let journal_id = {
        let conn = db.get_conn()?;
        begin_journal(
            &conn,
            "undo_folder_move",
            &serde_json::json!({
                "work_id": snapshot.work_id,
                "chapter_count": snapshot.moved_chapters.len(),
            }),
        )?
    };

    // 1. 先恢复被清理的合集目录和自定义封面文件
    let mut restored_folder_covers: Vec<(i64, Option<(String, i64)>)> = Vec::new();
    for rf in &snapshot.removed_folders {
        std::fs::create_dir_all(&rf.abs_dir)?;
        let restored_local = if let Some(ref bytes) = rf.local_cover_bytes {
            let (p, mtime) = local_cover::write_work_local_cover(&rf.abs_dir, bytes)?;
            Some((p.display().to_string(), mtime))
        } else {
            None
        };
        restored_folder_covers.push((rf.id, restored_local));
    }

    // 2. 逆向移回每一个章节文件
    let mut moved_back: Vec<&MovedChapterUndoRecord> = Vec::with_capacity(snapshot.moved_chapters.len());
    let move_back_res: CoreResult<()> = (|| {
        for rec in snapshot.moved_chapters.iter().rev() {
            if !rec.new_abs_path.exists() {
                return Err(CoreError::NotFound(format!(
                    "待还原的篇目文件已不存在: {}",
                    rec.new_abs_path.display()
                )));
            }
            if rec.old_abs_path.exists() {
                return Err(CoreError::InvalidInput(format!(
                    "原位置已存在同名文件，无法撤销: {}",
                    rec.old_abs_path.display()
                )));
            }
            move_entry_same_volume(&rec.new_abs_path, &rec.old_abs_path)?;
            moved_back.push(rec);
        }
        Ok(())
    })();

    if let Err(err) = move_back_res {
        for rec in moved_back.iter().rev() {
            let _ = move_entry_same_volume(&rec.old_abs_path, &rec.new_abs_path);
        }
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    // 3. 若撤销的是新建合集，且新建目录已清空则删掉空目录
    if let Some(ref created_abs) = snapshot.created_folder_abs {
        if created_abs.is_dir() {
            let entries: Vec<PathBuf> = std::fs::read_dir(created_abs)
                .ok()
                .map(|rd| rd.flatten().map(|e| e.path()).collect())
                .unwrap_or_default();
            if entries.iter().all(|p| is_folder_housekeeping_file(p)) {
                for p in &entries {
                    let _ = std::fs::remove_file(p);
                }
                let _ = std::fs::remove_dir(created_abs);
            }
        }
    }

    let now = now_unix_ms();
    let db_res: CoreResult<()> = (|| {
        let mut conn = db.get_conn()?;
        let tx = conn.transaction()?;

        for (rf, (_, restored_local)) in snapshot
            .removed_folders
            .iter()
            .zip(restored_folder_covers.iter())
        {
            let (local_path, local_mtime) = match restored_local {
                Some((p, m)) => (Some(p.as_str()), *m),
                None => (None, 0i64),
            };
            let cover_ts = now.max(rf.custom_cover_updated_at + 1);
            tx.execute(
                "UPDATE chapter_folders
                 SET deleted_at = NULL,
                     translated_title = ?1,
                     title_updated_at = ?2,
                     custom_cover_path = ?3,
                     custom_cover_hash = ?4,
                     cover_source_chapter_rel = ?5,
                     cover_source_page_index = ?6,
                     local_cover_path = ?7,
                     local_cover_mtime = ?8,
                     custom_cover_updated_at = ?9,
                     custom_order = ?10,
                     custom_order_updated_at = ?11,
                     updated_at = ?9
                 WHERE id = ?12",
                params![
                    rf.translated_title,
                    rf.title_updated_at,
                    rf.custom_cover_path,
                    rf.custom_cover_hash,
                    rf.cover_source_chapter_rel,
                    rf.cover_source_page_index,
                    local_path,
                    local_mtime,
                    cover_ts,
                    rf.custom_order,
                    rf.custom_order_updated_at,
                    rf.id,
                ],
            )?;
        }

        for rec in &snapshot.moved_chapters {
            tx.execute(
                "UPDATE chapters
                 SET rel_path = ?1,
                     folder_rel_path = ?2,
                     custom_order = ?3,
                     deleted_at = NULL,
                     updated_at = ?4
                 WHERE id = ?5",
                params![
                    &rec.old_rel_path,
                    &rec.old_folder_rel_path,
                    rec.old_custom_order,
                    now,
                    rec.chapter_id,
                ],
            )?;
        }

        if let Some(created_id) = snapshot.created_folder_id {
            tx.execute(
                "UPDATE chapter_folders SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, created_id],
            )?;
        }

        finish_journal(&tx, journal_id, "committed", None)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        if let Ok(conn) = db.get_conn() {
            let _ = finish_journal(&conn, journal_id, "rolled_back", Some(&err.to_string()));
        }
        return Err(err);
    }

    let detail = {
        let conn = db.get_conn()?;
        queries::get_work_detail(&conn, snapshot.work_id)?
    };
    Ok(FolderDragOpResponse {
        journal_id,
        moved_count: snapshot.moved_chapters.len(),
        folder_id: snapshot.removed_folders.first().map(|f| f.id),
        folder_rel_path: snapshot.removed_folders.first().map(|f| f.rel_path.clone()),
        folder_emptied: false,
        undo_token: None,
        detail,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb};
    use tempfile::tempdir;

    fn make_png(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(w, h, Rgb(rgb));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png).unwrap();
        cursor.into_inner()
    }

    #[test]
    fn import_pack_cbz_rename_and_duplicate_merge_preserve_all_metadata() {
        let tmp = tempdir().unwrap();
        let lib_dir = tmp.path().join("library");
        let inbox_dir = tmp.path().join("inbox");
        std::fs::create_dir_all(&lib_dir).unwrap();
        let folder_src = inbox_dir.join("[CircleA (ArtistA)] SampleBook");
        std::fs::create_dir_all(&folder_src).unwrap();
        std::fs::write(folder_src.join("01.png"), make_png(200, 300, [10, 40, 80])).unwrap();
        std::fs::write(folder_src.join("02.png"), make_png(200, 300, [40, 80, 120])).unwrap();

        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let root = {
            let conn = db.get_conn().unwrap();
            queries::create_root(&conn, &lib_dir.display().to_string(), Some("Lib"), false).unwrap()
        };

        // 1. 默认导入复制（不删源）
        let imp1 = import_paths(
            &db,
            &ImportPathsRequest {
                root_id: root.id,
                source_paths: vec![folder_src.display().to_string()],
                target_subdir: None,
                folder_strategy: FolderImportStrategy::KeepDir,
                delete_source: false,
            },
        )
        .unwrap();
        assert_eq!(imp1.imported_count, 1);
        assert_eq!(imp1.trashed_sources, 0);
        assert!(folder_src.exists(), "默认导入不应删除源文件");

        let works = {
            let conn = db.get_conn().unwrap();
            queries::list_works(&conn, &queries::WorksQuery::default()).unwrap()
        };
        assert_eq!(works.total, 1);
        let work_id = works.items[0].id;
        let ch_id = works.items[0].first_chapter_id;
        assert_eq!(works.items[0].artist.as_deref(), Some("ArtistA"));
        assert_eq!(works.items[0].circle.as_deref(), Some("CircleA"));

        // 写入进度与中文译名
        {
            let conn = db.get_conn().unwrap();
            queries::update_chapter_progress(&conn, ch_id, 1, Some(true), None, None).unwrap();
            queries::patch_work(
                &conn,
                work_id,
                &queries::WorkPatchRequest {
                    translated_title: Some("样本中文译名".to_string()),
                    favorite: Some(true),
                    rating: Some(4.5),
                    ..Default::default()
                },
            )
            .unwrap();
        }

        // 2. 原位无损打包 CBZ，应保留 id、进度、译名、评分并将旧目录移入回收站
        let packed = pack_chapter_to_cbz(&db, ch_id).unwrap();
        assert!(packed.new_rel_path.ends_with(".cbz"));
        assert!(!lib_dir.join("[CircleA (ArtistA)] SampleBook").exists());

        let detail = {
            let conn = db.get_conn().unwrap();
            queries::get_work_detail(&conn, work_id).unwrap()
        };
        assert_eq!(detail.work.translated_title.as_deref(), Some("样本中文译名"));
        assert_eq!(detail.work.rating, Some(4.5));
        assert!(detail.chapters[0].is_read);
        assert_eq!(detail.chapters[0].source_type, "zip");

        // 3. 磁盘重命名，同步更新路径且不丢译名
        let renamed = rename_chapter_on_disk(&db, ch_id, "RenamedBook").unwrap();
        assert_eq!(renamed.new_rel_path, "RenamedBook.cbz");

        // 4. 再以 PackCbz 方式导入同一目录，触发重复项发现并安全合并
        let imp2 = import_paths(
            &db,
            &ImportPathsRequest {
                root_id: root.id,
                source_paths: vec![folder_src.display().to_string()],
                target_subdir: None,
                folder_strategy: FolderImportStrategy::PackCbz,
                delete_source: false,
            },
        )
        .unwrap();
        assert_eq!(imp2.imported_count, 1);

        let dups = {
            let conn = db.get_conn().unwrap();
            find_duplicates(&conn).unwrap()
        };
        assert_eq!(dups.len(), 1);
        assert_eq!(dups[0].match_type, "exact_hash");
        assert_eq!(dups[0].items.len(), 2);

        let remove_id = dups[0]
            .items
            .iter()
            .find(|i| i.chapter.id != ch_id)
            .unwrap()
            .chapter
            .id;
        let merged = merge_duplicates(
            &db,
            &MergeDuplicatesRequest {
                keep_chapter_id: ch_id,
                remove_chapter_ids: vec![remove_id],
            },
        )
        .unwrap();
        assert_eq!(merged.removed_count, 1);
        assert_eq!(merged.trashed_count, 1);

        // 验证操作日志全部记录且 committed
        let journal = {
            let conn = db.get_conn().unwrap();
            list_op_journal(&conn, 20).unwrap()
        };
        assert!(journal.len() >= 4);
        assert!(journal.iter().all(|e| e.status == "committed"));
    }

    #[test]
    fn folder_drag_ops_create_absorb_eject_cleanup_and_undo_preserve_metadata() {
        let dir = tempdir().unwrap();
        let lib_dir = dir.path().join("lib");
        let work_dir = lib_dir.join("AuthorDrag");
        std::fs::create_dir_all(&work_dir).unwrap();

        let make_cbz_at = |path: &Path, rgb: [u8; 3]| {
            let file = File::create(path).unwrap();
            let mut zip = ZipWriter::new(file);
            let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            zip.start_file("01.png", opts).unwrap();
            let img = ImageBuffer::from_pixel(120, 180, Rgb(rgb));
            let mut cur = std::io::Cursor::new(Vec::new());
            img.write_to(&mut cur, image::ImageFormat::Png).unwrap();
            zip.write_all(&cur.into_inner()).unwrap();
            zip.finish().unwrap();
        };

        make_cbz_at(&work_dir.join("Series 01.cbz"), [200, 40, 40]);
        make_cbz_at(&work_dir.join("Series 02.cbz"), [40, 200, 40]);
        make_cbz_at(&work_dir.join("Series 03.cbz"), [40, 40, 200]);

        let db = Database::open(&dir.path().join("mienna.db")).unwrap();
        let undo_store = FolderMoveUndoStore::new();
        let root = {
            let conn = db.get_conn().unwrap();
            queries::create_root(&conn, &lib_dir.display().to_string(), Some("test"), false).unwrap()
        };
        scanner::scan_root(&db, root.id).unwrap();

        let work_id = {
            let conn = db.get_conn().unwrap();
            queries::list_works(&conn, &queries::WorksQuery::default())
                .unwrap()
                .items[0]
                .id
        };
        let init_detail = {
            let conn = db.get_conn().unwrap();
            queries::get_work_detail(&conn, work_id).unwrap()
        };
        assert_eq!(init_detail.chapters.len(), 3);
        let ch1 = init_detail
            .chapters
            .iter()
            .find(|c| c.rel_path.ends_with("Series 01.cbz"))
            .unwrap()
            .id;
        let ch2 = init_detail
            .chapters
            .iter()
            .find(|c| c.rel_path.ends_with("Series 02.cbz"))
            .unwrap()
            .id;
        let ch3 = init_detail
            .chapters
            .iter()
            .find(|c| c.rel_path.ends_with("Series 03.cbz"))
            .unwrap()
            .id;

        // 写入进度、好本子与译名，验证后续全部拖拽与撤销都不丢数据且 chapter.id 不变
        {
            let conn = db.get_conn().unwrap();
            queries::update_chapter_progress(&conn, ch1, 1, Some(true), None, None).unwrap();
            queries::set_chapter_good_doujin(&conn, ch1, true).unwrap();
            queries::patch_chapter(
                &conn,
                ch1,
                &queries::ChapterPatchRequest {
                    translated_title: Some("第一话译名".to_string()),
                    ..Default::default()
                },
            )
            .unwrap();
        }

        // 1. 两卡叠放新建合集（ch1 + ch2 -> Series）
        let created = create_folder_from_chapters(
            &db,
            &undo_store,
            work_id,
            &CreateFolderFromChaptersRequest {
                chapter_ids: vec![ch1, ch2],
                folder_name: "Series".to_string(),
                target_custom_order: None,
            },
        )
        .unwrap();
        let folder_id = created.folder_id.unwrap();
        assert_eq!(created.moved_count, 2);
        assert!(work_dir.join("Series").join("Series 01.cbz").exists());
        assert!(work_dir.join("Series").join("Series 02.cbz").exists());
        let ch1_after_create = created.detail.chapters.iter().find(|c| c.id == ch1).unwrap();
        assert_eq!(ch1_after_create.folder_rel_path.as_deref(), Some("AuthorDrag/Series"));
        assert!(ch1_after_create.is_read);
        assert!(ch1_after_create.is_good_doujin);
        assert_eq!(ch1_after_create.translated_title.as_deref(), Some("第一话译名"));

        // 2. 拖进已有合集（ch3 -> Series），并撤销一次验证回到作者根目录
        let absorbed = absorb_chapters_into_folder(
            &db,
            &undo_store,
            folder_id,
            &AbsorbChaptersToFolderRequest {
                chapter_ids: vec![ch3],
            },
        )
        .unwrap();
        assert!(work_dir.join("Series").join("Series 03.cbz").exists());
        let absorb_token = absorbed.undo_token.unwrap();
        let undone_absorb = undo_folder_move(&db, &undo_store, &absorb_token).unwrap();
        assert!(work_dir.join("Series 03.cbz").exists());
        assert!(undone_absorb
            .detail
            .chapters
            .iter()
            .find(|c| c.id == ch3)
            .unwrap()
            .folder_rel_path
            .is_none());

        // 给合集写入译名和自定义 cover.jpg，测试拖空清理 + 撤销无损恢复
        let custom_cover = {
            let img = ImageBuffer::from_pixel(120, 180, Rgb([250u8, 180, 10]));
            let mut cur = std::io::Cursor::new(Vec::new());
            img.write_to(&mut cur, image::ImageFormat::Png).unwrap();
            cur.into_inner()
        };
        let (cover_path, _) =
            local_cover::write_work_local_cover(&work_dir.join("Series"), &custom_cover).unwrap();
        let cover_bytes_before = std::fs::read(&cover_path).unwrap();
        {
            let conn = db.get_conn().unwrap();
            conn.execute(
                "UPDATE chapter_folders SET translated_title = '系列中文名', custom_cover_hash = 'hash-test' WHERE id = ?1",
                [folder_id],
            )
            .unwrap();
        }

        // 3. 把合集里仅剩的 ch1 + ch2 全部拖出到作者顶层 -> 应自动清理空子目录并 folder_emptied = true
        let ejected = eject_chapters_from_folder(
            &db,
            &undo_store,
            folder_id,
            &EjectChaptersFromFolderRequest {
                chapter_ids: vec![ch1, ch2],
            },
        )
        .unwrap();
        assert!(ejected.folder_emptied);
        assert!(!work_dir.join("Series").exists());
        assert!(work_dir.join("Series 01.cbz").exists());
        assert!(ejected.detail.folders.is_empty());

        // 4. 撤销拖空 -> 合集目录、cover.jpg、译名、custom_cover_hash 与所有分话全部恢复
        let eject_token = ejected.undo_token.unwrap();
        let restored = undo_folder_move(&db, &undo_store, &eject_token).unwrap();
        assert!(work_dir.join("Series").join("Series 01.cbz").exists());
        assert_eq!(
            std::fs::read(work_dir.join("Series").join("cover.jpg")).unwrap(),
            cover_bytes_before
        );
        assert_eq!(restored.detail.folders.len(), 1);
        assert_eq!(
            restored.detail.folders[0].translated_title.as_deref(),
            Some("系列中文名")
        );
        let ch1_final = restored.detail.chapters.iter().find(|c| c.id == ch1).unwrap();
        assert!(ch1_final.is_read);
        assert!(ch1_final.is_good_doujin);
        assert_eq!(ch1_final.translated_title.as_deref(), Some("第一话译名"));
    }
}
