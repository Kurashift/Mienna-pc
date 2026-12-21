use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use walkdir::WalkDir;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

use crate::{
    archive::{
        compute_content_hash, file_mtime_secs, is_image_path, list_dir_image_entries, SourceType,
    },
    db::{
        queries::{self, ChapterItem},
        Database,
    },
    error::{CoreError, CoreResult},
    metadata::normalized_similarity_title,
    now_unix_ms,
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
}
