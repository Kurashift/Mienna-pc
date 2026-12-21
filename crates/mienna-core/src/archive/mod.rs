pub mod cache;
pub mod epub;
pub mod local_cover;
pub mod pdf;

use std::{
    cmp::Ordering,
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    str::FromStr,
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use zip::ZipArchive;

use crate::{
    archive::cache::ArchiveMemoryCache,
    error::{CoreError, CoreResult},
};

const IMAGE_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "jfif", "tif", "tiff",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceType {
    Dir,
    Zip,
    Rar,
    #[serde(rename = "7z")]
    SevenZ,
    Tar,
    Pdf,
    Epub,
}

impl SourceType {
    pub fn as_str(&self) -> &'static str {
        match self {
            SourceType::Dir => "dir",
            SourceType::Zip => "zip",
            SourceType::Rar => "rar",
            SourceType::SevenZ => "7z",
            SourceType::Tar => "tar",
            SourceType::Pdf => "pdf",
            SourceType::Epub => "epub",
        }
    }

    pub fn from_file_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "zip" | "cbz" => Some(SourceType::Zip),
            "rar" | "cbr" => Some(SourceType::Rar),
            "7z" | "cb7" => Some(SourceType::SevenZ),
            "tar" | "cbt" => Some(SourceType::Tar),
            "pdf" => Some(SourceType::Pdf),
            "epub" => Some(SourceType::Epub),
            _ => None,
        }
    }

    /// 是否支持在阅读器中安全删页（目录、ZIP/CBZ 与 TAR/CBT 支持原子重写；其余格式只读）。
    pub fn supports_page_deletion(self) -> bool {
        matches!(self, SourceType::Dir | SourceType::Zip | SourceType::Tar)
    }
}

impl FromStr for SourceType {
    type Err = CoreError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "dir" => Ok(SourceType::Dir),
            "zip" => Ok(SourceType::Zip),
            "rar" => Ok(SourceType::Rar),
            "7z" => Ok(SourceType::SevenZ),
            "tar" => Ok(SourceType::Tar),
            "pdf" => Ok(SourceType::Pdf),
            "epub" => Ok(SourceType::Epub),
            other => Err(CoreError::InvalidInput(format!("未知的 source_type: {other}"))),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageMeta {
    pub page_index: usize,
    pub entry_name: String,
    pub width: u32,
    pub height: u32,
}

pub fn is_image_name(name: &str) -> bool {
    let base = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name);
    if base.starts_with('.') || base.starts_with("__MACOSX") || name.contains("__MACOSX/") {
        return false;
    }
    let Some((_, ext)) = base.rsplit_once('.') else {
        return false;
    };
    let ext_lower = ext.to_ascii_lowercase();
    IMAGE_EXTENSIONS.contains(&ext_lower.as_str())
}

pub fn is_image_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(is_image_name)
        .unwrap_or(false)
}

pub fn content_type_for_name(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "tif" | "tiff" => "image/tiff",
        _ => "application/octet-stream",
    }
}

/// 自然排序：忽略 ASCII 大小写，连续数字按数值大小比较（如 `page2.jpg` < `page10.jpg`）。
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let mut i = 0;
    let mut j = 0;

    while i < ab.len() && j < bb.len() {
        let ca = ab[i];
        let cb = bb[j];
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let start_a = i;
            while i < ab.len() && ab[i].is_ascii_digit() {
                i += 1;
            }
            let start_b = j;
            while j < bb.len() && bb[j].is_ascii_digit() {
                j += 1;
            }
            let num_a = &ab[start_a..i];
            let num_b = &bb[start_b..j];

            let trim_a = trim_leading_zeros(num_a);
            let trim_b = trim_leading_zeros(num_b);

            match trim_a.len().cmp(&trim_b.len()) {
                Ordering::Equal => match trim_a.cmp(trim_b) {
                    Ordering::Equal => {
                        // 数值相等时，按原始数字段长度区分（如 01 与 1）
                        if num_a.len() != num_b.len() {
                            return num_a.len().cmp(&num_b.len());
                        }
                    }
                    other => return other,
                },
                other => return other,
            }
        } else {
            let la = ca.to_ascii_lowercase();
            let lb = cb.to_ascii_lowercase();
            if la != lb {
                return la.cmp(&lb);
            }
            i += 1;
            j += 1;
        }
    }

    ab.len().cmp(&bb.len())
}

fn trim_leading_zeros(bytes: &[u8]) -> &[u8] {
    let mut idx = 0;
    while idx + 1 < bytes.len() && bytes[idx] == b'0' {
        idx += 1;
    }
    &bytes[idx..]
}

pub fn file_mtime_secs(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 计算轻量内容指纹 `content_hash`（严格遵循 docs/architecture.md 3.2 节）：
/// - 归档文件：文件大小 + 前后各 64KB + 内部条目列表哈希
/// - 图片目录：前 5 张图文件名与文件大小哈希
pub fn compute_content_hash(path: &Path, source_type: SourceType) -> CoreResult<String> {
    let mut hasher = blake3::Hasher::new();
    hasher.update(source_type.as_str().as_bytes());
    hasher.update(b":");

    match source_type {
        SourceType::Dir => {
            let mut entries = list_dir_image_entries(path)?;
            entries.truncate(5);
            for name in entries {
                let file_path = path.join(&name);
                let size = std::fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);
                hasher.update(name.as_bytes());
                hasher.update(b"|");
                hasher.update(&size.to_le_bytes());
                hasher.update(b"\n");
            }
        }
        _ => {
            let mut file = File::open(path)?;
            let len = file.metadata()?.len();
            hasher.update(&len.to_le_bytes());

            let chunk_size = 64 * 1024u64;
            let head_len = len.min(chunk_size) as usize;
            let mut head = vec![0u8; head_len];
            file.read_exact(&mut head)?;
            hasher.update(&head);

            if len > chunk_size {
                let tail_start = len.saturating_sub(chunk_size);
                file.seek(SeekFrom::Start(tail_start))?;
                let mut tail = vec![0u8; (len - tail_start) as usize];
                file.read_exact(&mut tail)?;
                hasher.update(&tail);
            }

            // 追加内部条目名哈希（失败时静默降级为头尾+大小指纹，避免破坏扫描鲁棒性）
            if let Ok(names) = list_entry_names_fast(path, source_type) {
                for name in names.iter().take(64) {
                    hasher.update(name.as_bytes());
                    hasher.update(b"\0");
                }
            }
        }
    }

    Ok(hasher.finalize().to_hex().to_string())
}

fn list_entry_names_fast(path: &Path, source_type: SourceType) -> CoreResult<Vec<String>> {
    match source_type {
        SourceType::Dir => list_dir_image_entries(path),
        SourceType::Zip => list_zip_image_entries(path),
        SourceType::Epub => epub::list_epub_image_entries(path),
        SourceType::Tar => list_tar_image_entries(path),
        SourceType::SevenZ => list_7z_image_entries(path),
        SourceType::Rar => list_rar_image_entries(path),
        SourceType::Pdf => Ok(Vec::new()),
    }
}

pub fn list_dir_image_entries(dir: &Path) -> CoreResult<Vec<String>> {
    let mut all_entries = Vec::new();
    let mut non_cover_entries = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() && is_image_path(&path) {
            if let Some(name) = entry.file_name().to_str() {
                if !local_cover::is_cover_image_file(&path) {
                    non_cover_entries.push(name.to_string());
                }
                all_entries.push(name.to_string());
            }
        }
    }
    // 对齐 Mihon LocalSource：目录内存在正文图片时，自动排除外置 cover.* 避免误当正文页
    let mut entries = if !non_cover_entries.is_empty() {
        non_cover_entries
    } else {
        all_entries
    };
    entries.sort_by(|a, b| natural_cmp(a, b));
    Ok(entries)
}

fn list_zip_image_entries(path: &Path) -> CoreResult<Vec<String>> {
    let file = File::open(path)?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| CoreError::Archive(format!("无法读取 ZIP {}: {e}", path.display())))?;
    let mut entries = Vec::new();
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| CoreError::Archive(format!("读取 ZIP 条目失败: {e}")))?;
        if !entry.is_dir() && is_image_name(entry.name()) {
            entries.push(entry.name().to_string());
        }
    }
    entries.sort_by(|a, b| natural_cmp(a, b));
    Ok(entries)
}

fn list_tar_image_entries(path: &Path) -> CoreResult<Vec<String>> {
    let file = File::open(path)?;
    let mut archive = tar::Archive::new(file);
    let mut entries = Vec::new();
    for entry in archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("读取 TAR 失败: {e}")))?
    {
        let entry = entry.map_err(|e| CoreError::Archive(format!("读取 TAR 条目失败: {e}")))?;
        if entry.header().entry_type().is_file() {
            if let Ok(p) = entry.path() {
                let name = p.to_string_lossy().replace('\\', "/");
                if is_image_name(&name) {
                    entries.push(name);
                }
            }
        }
    }
    entries.sort_by(|a, b| natural_cmp(a, b));
    Ok(entries)
}

fn list_7z_image_entries(path: &Path) -> CoreResult<Vec<String>> {
    let reader = sevenz_rust::SevenZReader::open(path, sevenz_rust::Password::empty())
        .map_err(|e| CoreError::Archive(format!("无法读取 7Z {}: {e}", path.display())))?;
    let mut entries = Vec::new();
    for entry in &reader.archive().files {
        if !entry.is_directory() && is_image_name(entry.name()) {
            entries.push(entry.name().to_string());
        }
    }
    entries.sort_by(|a, b| natural_cmp(a, b));
    Ok(entries)
}

fn list_rar_image_entries(path: &Path) -> CoreResult<Vec<String>> {
    let archive = unrar::Archive::new(path)
        .open_for_listing()
        .map_err(|e| CoreError::Archive(format!("无法列出 RAR {}: {e}", path.display())))?;
    let mut entries = Vec::new();
    for entry_res in archive {
        let entry = entry_res
            .map_err(|e| CoreError::Archive(format!("读取 RAR 条目头失败: {e}")))?;
        if !entry.is_directory() {
            let name = entry.filename.to_string_lossy().replace('\\', "/");
            if is_image_name(&name) {
                entries.push(name);
            }
        }
    }
    entries.sort_by(|a, b| natural_cmp(a, b));
    Ok(entries)
}

fn load_all_7z_entries(path: &Path) -> CoreResult<HashMap<String, Vec<u8>>> {
    let mut reader = sevenz_rust::SevenZReader::open(path, sevenz_rust::Password::empty())
        .map_err(|e| CoreError::Archive(format!("无法解包 7Z {}: {e}", path.display())))?;
    let mut map = HashMap::new();
    reader
        .for_each_entries(|entry, reader| {
            if !entry.is_directory() && is_image_name(entry.name()) {
                let mut bytes = Vec::with_capacity(entry.size() as usize);
                reader.read_to_end(&mut bytes)?;
                map.insert(entry.name().to_string(), bytes);
            }
            Ok(true)
        })
        .map_err(|e| CoreError::Archive(format!("解包 7Z 内容失败: {e}")))?;
    Ok(map)
}

fn load_all_tar_entries(path: &Path) -> CoreResult<HashMap<String, Vec<u8>>> {
    let file = File::open(path)?;
    let mut archive = tar::Archive::new(file);
    let mut map = HashMap::new();
    for entry_res in archive
        .entries()
        .map_err(|e| CoreError::Archive(format!("读取 TAR 失败: {e}")))?
    {
        let mut entry =
            entry_res.map_err(|e| CoreError::Archive(format!("读取 TAR 条目失败: {e}")))?;
        if entry.header().entry_type().is_file() {
            let name = entry
                .path()
                .map_err(|e| CoreError::Archive(format!("解析 TAR 路径失败: {e}")))?
                .to_string_lossy()
                .replace('\\', "/");
            if is_image_name(&name) {
                let mut bytes = Vec::new();
                entry.read_to_end(&mut bytes)?;
                map.insert(name, bytes);
            }
        }
    }
    Ok(map)
}

fn load_all_rar_entries(path: &Path) -> CoreResult<HashMap<String, Vec<u8>>> {
    let mut archive = unrar::Archive::new(path)
        .open_for_processing()
        .map_err(|e| CoreError::Archive(format!("无法打开 RAR {}: {e}", path.display())))?;
    let mut map = HashMap::new();
    while let Some(header) = archive
        .read_header()
        .map_err(|e| CoreError::Archive(format!("读取 RAR 头失败: {e}")))?
    {
        let entry = header.entry();
        let name = entry.filename.to_string_lossy().replace('\\', "/");
        if !entry.is_directory() && is_image_name(&name) {
            let (bytes, next) = header
                .read()
                .map_err(|e| CoreError::Archive(format!("解压 RAR 条目 {name} 失败: {e}")))?;
            map.insert(name, bytes);
            archive = next;
        } else {
            archive = header
                .skip()
                .map_err(|e| CoreError::Archive(format!("跳过 RAR 条目失败: {e}")))?;
        }
    }
    Ok(map)
}

fn probe_dimensions_from_bytes(bytes: &[u8]) -> (u32, u32) {
    if let Ok(dim) = imagesize::blob_size(bytes) {
        return (dim.width as u32, dim.height as u32);
    }
    // 回退使用 image 头部解码
    if let Ok(reader) = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format() {
        if let Ok((w, h)) = reader.into_dimensions() {
            return (w, h);
        }
    }
    (0, 0)
}

fn probe_dimensions_from_path(path: &Path) -> (u32, u32) {
    if let Ok(dim) = imagesize::size(path) {
        return (dim.width as u32, dim.height as u32);
    }
    if let Ok(bytes) = std::fs::read(path) {
        return probe_dimensions_from_bytes(&bytes);
    }
    (0, 0)
}

/// 探测篇目的全部页面元数据（名称 + 像素宽高），优先仅读文件头，极速返回。
pub fn probe_chapter_pages(
    path: &Path,
    source_type: SourceType,
    cache: &ArchiveMemoryCache,
) -> CoreResult<Vec<PageMeta>> {
    match source_type {
        SourceType::Dir => {
            let entries = list_dir_image_entries(path)?;
            Ok(entries
                .into_iter()
                .enumerate()
                .map(|(page_index, entry_name)| {
                    let (width, height) = probe_dimensions_from_path(&path.join(&entry_name));
                    PageMeta {
                        page_index,
                        entry_name,
                        width,
                        height,
                    }
                })
                .collect())
        }
        SourceType::Zip | SourceType::Epub => {
            let entries = if source_type == SourceType::Epub {
                epub::list_epub_image_entries(path)?
            } else {
                list_zip_image_entries(path)?
            };
            let file = File::open(path)?;
            let mut archive = ZipArchive::new(file)
                .map_err(|e| CoreError::Archive(format!("打开压缩包失败: {e}")))?;

            let mut pages = Vec::with_capacity(entries.len());
            for (page_index, entry_name) in entries.into_iter().enumerate() {
                let (width, height) = match archive.by_name(&entry_name) {
                    Ok(mut entry) => {
                        // 先尝试读前 64KB 进行文件头探测，避免大图片全量拷贝
                        let mut head = Vec::with_capacity(64 * 1024);
                        let mut take = (&mut entry).take(64 * 1024);
                        let _ = take.read_to_end(&mut head);
                        if let Ok(dim) = imagesize::blob_size(&head) {
                            (dim.width as u32, dim.height as u32)
                        } else {
                            let _ = entry.read_to_end(&mut head);
                            probe_dimensions_from_bytes(&head)
                        }
                    }
                    Err(_) => (0, 0),
                };
                pages.push(PageMeta {
                    page_index,
                    entry_name,
                    width,
                    height,
                });
            }
            Ok(pages)
        }
        SourceType::SevenZ | SourceType::Rar | SourceType::Tar => {
            let mtime = file_mtime_secs(path);
            let map = if let Some(cached) = cache.get(path, mtime) {
                cached
            } else {
                let loaded = match source_type {
                    SourceType::SevenZ => load_all_7z_entries(path)?,
                    SourceType::Rar => load_all_rar_entries(path)?,
                    SourceType::Tar => load_all_tar_entries(path)?,
                    _ => unreachable!(),
                };
                cache.insert(path.to_path_buf(), mtime, loaded)
            };

            let mut names: Vec<String> = map.keys().cloned().collect();
            names.sort_by(|a, b| natural_cmp(a, b));

            Ok(names
                .into_iter()
                .enumerate()
                .map(|(page_index, entry_name)| {
                    let (width, height) = map
                        .get(&entry_name)
                        .map(|bytes| probe_dimensions_from_bytes(bytes))
                        .unwrap_or((0, 0));
                    PageMeta {
                        page_index,
                        entry_name,
                        width,
                        height,
                    }
                })
                .collect())
        }
        SourceType::Pdf => {
            let pdf_pages = pdf::list_pdf_pages(path)?;
            Ok(pdf_pages
                .into_iter()
                .enumerate()
                .map(|(page_index, (entry_name, width, height))| PageMeta {
                    page_index,
                    entry_name,
                    width,
                    height,
                })
                .collect())
        }
    }
}

/// 零落盘读取指定页面的原始字节流及对应 MIME 类型。
pub fn read_page_bytes(
    path: &Path,
    source_type: SourceType,
    page_index: usize,
    entry_name: &str,
    cache: &ArchiveMemoryCache,
) -> CoreResult<(Vec<u8>, &'static str)> {
    match source_type {
        SourceType::Dir => {
            let full_path = safe_join_dir(path, entry_name)?;
            let bytes = std::fs::read(&full_path)?;
            Ok((bytes, content_type_for_name(entry_name)))
        }
        SourceType::Zip | SourceType::Epub => {
            let file = File::open(path)?;
            let mut archive = ZipArchive::new(file)
                .map_err(|e| CoreError::Archive(format!("无法打开归档 {}: {e}", path.display())))?;
            let mut entry = archive
                .by_name(entry_name)
                .map_err(|_| CoreError::NotFound(format!("归档内未找到页面: {entry_name}")))?;
            let mut bytes = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut bytes)?;
            Ok((bytes, content_type_for_name(entry_name)))
        }
        SourceType::SevenZ | SourceType::Rar | SourceType::Tar => {
            let mtime = file_mtime_secs(path);
            let map = if let Some(cached) = cache.get(path, mtime) {
                cached
            } else {
                let loaded = match source_type {
                    SourceType::SevenZ => load_all_7z_entries(path)?,
                    SourceType::Rar => load_all_rar_entries(path)?,
                    SourceType::Tar => load_all_tar_entries(path)?,
                    _ => unreachable!(),
                };
                cache.insert(path.to_path_buf(), mtime, loaded)
            };

            let bytes = map
                .get(entry_name)
                .cloned()
                .ok_or_else(|| CoreError::NotFound(format!("归档内未找到页面: {entry_name}")))?;
            Ok((bytes, content_type_for_name(entry_name)))
        }
        SourceType::Pdf => {
            let bytes = pdf::render_pdf_page_webp(path, page_index)?;
            Ok((bytes, "image/webp"))
        }
    }
}

fn safe_join_dir(base: &Path, entry_name: &str) -> CoreResult<PathBuf> {
    if entry_name.contains("..") || Path::new(entry_name).is_absolute() {
        return Err(CoreError::InvalidInput("非法的页面条目路径".to_string()));
    }
    Ok(base.join(entry_name))
}

fn replace_file_atomically(original: &Path, staged: &Path) -> CoreResult<()> {
    let parent = original
        .parent()
        .ok_or_else(|| CoreError::InvalidInput("无法解析归档所在目录".to_string()))?;
    let backup = parent.join(format!(
        ".mienna-page-delete-{}.bak",
        uuid::Uuid::now_v7()
    ));

    if let Err(err) = std::fs::rename(original, &backup) {
        let _ = std::fs::remove_file(staged);
        return Err(CoreError::Archive(format!(
            "替换归档前备份原文件失败（可能被其他程序占用）: {err}"
        )));
    }

    if let Err(err) = std::fs::rename(staged, original) {
        let _ = std::fs::rename(&backup, original);
        let _ = std::fs::remove_file(staged);
        return Err(CoreError::Archive(format!("写入新归档失败，已自动回滚: {err}")));
    }

    let _ = std::fs::remove_file(&backup);
    Ok(())
}

fn remove_dir_page_file(full_path: &Path) -> CoreResult<()> {
    #[cfg(not(test))]
    {
        if trash::delete(full_path).is_ok() {
            return Ok(());
        }
    }
    std::fs::remove_file(full_path)?;
    Ok(())
}

/// 原子删除篇目中的指定图片页（对齐移动端 Mihon `ReaderPageDeletionService`）：
/// - 至少保留 1 张图片页，防止把整本删空；
/// - ZIP/CBZ 使用无损 `raw_copy_file` 零重压缩重写并保留 `ComicInfo.xml` 等非图元数据；
/// - TAR/CBT 逐条原样重写；归档均通过 `.tmp` -> `.bak` -> 原子切换保护，失败自动回滚。
pub fn delete_chapter_pages(
    path: &Path,
    source_type: SourceType,
    entry_names: &[String],
    cache: &ArchiveMemoryCache,
) -> CoreResult<usize> {
    if !source_type.supports_page_deletion() {
        return Err(CoreError::InvalidInput(format!(
            "{} 格式暂不支持直接删页，可先无损打包为 CBZ 后再操作",
            source_type.as_str().to_uppercase()
        )));
    }

    let mut targets = std::collections::HashSet::<String>::new();
    for raw in entry_names {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            targets.insert(trimmed.to_string());
            targets.insert(trimmed.replace('\\', "/"));
        }
    }
    if targets.is_empty() {
        return Err(CoreError::InvalidInput("未指定要删除的页面".to_string()));
    }

    let existing_images = list_entry_names_fast(path, source_type)?;
    let matched_images: Vec<String> = existing_images
        .iter()
        .filter(|name| targets.contains(name.as_str()) || targets.contains(&name.replace('\\', "/")))
        .cloned()
        .collect();

    if matched_images.is_empty() {
        return Err(CoreError::NotFound("未在篇目中找到指定的页面".to_string()));
    }
    if matched_images.len() >= existing_images.len() {
        return Err(CoreError::InvalidInput(
            "不能删除篇目的全部页面，至少需保留 1 页".to_string(),
        ));
    }

    match source_type {
        SourceType::Dir => {
            for name in &matched_images {
                let full_path = safe_join_dir(path, name)?;
                if !full_path.exists() || !full_path.is_file() {
                    return Err(CoreError::NotFound(format!("页面文件不存在: {name}")));
                }
            }
            for name in &matched_images {
                let full_path = safe_join_dir(path, name)?;
                remove_dir_page_file(&full_path)?;
            }
        }
        SourceType::Zip => {
            let parent = path
                .parent()
                .ok_or_else(|| CoreError::InvalidInput("无法解析归档所在目录".to_string()))?;
            let staged = parent.join(format!(
                ".mienna-page-delete-{}.tmp",
                uuid::Uuid::now_v7()
            ));

            let rewrite_res = (|| -> CoreResult<()> {
                let src_file = File::open(path)?;
                let mut archive = ZipArchive::new(src_file)
                    .map_err(|e| CoreError::Archive(format!("无法读取 ZIP {}: {e}", path.display())))?;
                let dst_file = File::create(&staged)?;
                let mut writer = zip::ZipWriter::new(dst_file);

                for i in 0..archive.len() {
                    let entry = archive
                        .by_index(i)
                        .map_err(|e| CoreError::Archive(format!("读取 ZIP 条目失败: {e}")))?;
                    let name = entry.name().to_string();
                    let norm = name.replace('\\', "/");
                    if !entry.is_dir() && (targets.contains(&name) || targets.contains(&norm)) {
                        continue;
                    }
                    writer
                        .raw_copy_file(entry)
                        .map_err(|e| CoreError::Archive(format!("复制 ZIP 条目 {name} 失败: {e}")))?;
                }
                let finished = writer
                    .finish()
                    .map_err(|e| CoreError::Archive(format!("完成新 ZIP 写入失败: {e}")))?;
                finished.sync_all()?;
                Ok(())
            })();

            if let Err(err) = rewrite_res {
                let _ = std::fs::remove_file(&staged);
                return Err(err);
            }
            replace_file_atomically(path, &staged)?;
        }
        SourceType::Tar => {
            let parent = path
                .parent()
                .ok_or_else(|| CoreError::InvalidInput("无法解析归档所在目录".to_string()))?;
            let staged = parent.join(format!(
                ".mienna-page-delete-{}.tmp",
                uuid::Uuid::now_v7()
            ));

            let rewrite_res = (|| -> CoreResult<()> {
                let src_file = File::open(path)?;
                let mut archive = tar::Archive::new(src_file);
                let dst_file = File::create(&staged)?;
                let mut builder = tar::Builder::new(dst_file);

                for entry_res in archive
                    .entries()
                    .map_err(|e| CoreError::Archive(format!("读取 TAR 失败: {e}")))?
                {
                    let mut entry = entry_res
                        .map_err(|e| CoreError::Archive(format!("读取 TAR 条目失败: {e}")))?;
                    let raw_path = entry
                        .path()
                        .map_err(|e| CoreError::Archive(format!("解析 TAR 路径失败: {e}")))?
                        .into_owned();
                    let norm = raw_path.to_string_lossy().replace('\\', "/");
                    if entry.header().entry_type().is_file()
                        && (targets.contains(&norm)
                            || targets.contains(&raw_path.to_string_lossy().into_owned()))
                    {
                        continue;
                    }
                    let mut header = entry.header().clone();
                    builder
                        .append_data(&mut header, &raw_path, &mut entry)
                        .map_err(|e| CoreError::Archive(format!("写入 TAR 条目 {norm} 失败: {e}")))?;
                }
                builder
                    .finish()
                    .map_err(|e| CoreError::Archive(format!("完成新 TAR 写入失败: {e}")))?;
                let inner = builder
                    .into_inner()
                    .map_err(|e| CoreError::Archive(format!("刷新 TAR 句柄失败: {e}")))?;
                inner.sync_all()?;
                Ok(())
            })();

            if let Err(err) = rewrite_res {
                let _ = std::fs::remove_file(&staged);
                return Err(err);
            }
            replace_file_atomically(path, &staged)?;
        }
        _ => unreachable!(),
    }

    cache.invalidate(path);
    Ok(matched_images.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb};
    use std::io::Write;
    use tempfile::tempdir;

    fn make_png_bytes(width: u32, height: u32, color: [u8; 3]) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(width, height, Rgb(color));
        let mut cursor = std::io::Cursor::new(Vec::new());
        img.write_to(&mut cursor, image::ImageFormat::Png)
            .expect("encode png");
        cursor.into_inner()
    }

    #[test]
    fn natural_sort_orders_numeric_filenames_correctly() {
        let mut items = vec![
            "page10.jpg",
            "page2.jpg",
            "page1.jpg",
            "Page20.jpg",
            "page02.jpg",
            "cover.png",
        ];
        items.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(
            items,
            vec![
                "cover.png",
                "page1.jpg",
                "page2.jpg",
                "page02.jpg",
                "page10.jpg",
                "Page20.jpg"
            ]
        );
    }

    #[test]
    fn zip_probe_read_and_thumbnail_cache_work_end_to_end() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("sample.cbz");

        let p1 = make_png_bytes(800, 1200, [30, 60, 120]);
        let p2 = make_png_bytes(1600, 1000, [120, 60, 30]);

        {
            let file = File::create(&zip_path).expect("create cbz");
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file("10.png", opts).unwrap();
            writer.write_all(&p2).unwrap();
            writer.start_file("2.png", opts).unwrap();
            writer.write_all(&p1).unwrap();
            writer.finish().unwrap();
        }

        let mem_cache = ArchiveMemoryCache::with_default_budget();
        let pages = probe_chapter_pages(&zip_path, SourceType::Zip, &mem_cache).expect("probe");
        assert_eq!(pages.len(), 2);
        assert_eq!(pages[0].entry_name, "2.png");
        assert_eq!((pages[0].width, pages[0].height), (800, 1200));
        assert_eq!(pages[1].entry_name, "10.png");
        assert_eq!((pages[1].width, pages[1].height), (1600, 1000));

        let (bytes, mime) =
            read_page_bytes(&zip_path, SourceType::Zip, 0, "2.png", &mem_cache).expect("read");
        assert_eq!(mime, "image/png");
        assert_eq!(bytes, p1);

        let thumb_cache = cache::ThumbnailCache::new(dir.path().join("cache")).expect("thumb cache");
        let thumb_path = thumb_cache.cover_cache_path("sample_cover");
        let webp = thumb_cache
            .get_or_generate(&thumb_path, 360, 540, || Ok(bytes.clone()))
            .expect("generate webp thumb");
        assert!(webp.starts_with(b"RIFF"));
        assert!(thumb_path.exists());
    }

    #[test]
    fn dir_content_hash_is_stable_across_rename() {
        let dir = tempdir().expect("tempdir");
        let a = dir.path().join("orig_folder");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(a.join("01.png"), make_png_bytes(100, 150, [10, 20, 30])).unwrap();
        std::fs::write(a.join("02.png"), make_png_bytes(100, 150, [40, 50, 60])).unwrap();

        let h1 = compute_content_hash(&a, SourceType::Dir).expect("hash 1");
        let b = dir.path().join("renamed_folder");
        std::fs::rename(&a, &b).unwrap();
        let h2 = compute_content_hash(&b, SourceType::Dir).expect("hash 2");

        assert_eq!(h1, h2);
    }

    #[test]
    fn delete_dir_pages_removes_targets_and_refuses_deleting_all() {
        let dir = tempdir().expect("tempdir");
        let ch = dir.path().join("chapter_dir");
        std::fs::create_dir_all(&ch).unwrap();
        std::fs::write(ch.join("01.png"), make_png_bytes(100, 150, [10, 20, 30])).unwrap();
        std::fs::write(ch.join("02.png"), make_png_bytes(100, 150, [40, 50, 60])).unwrap();
        std::fs::write(ch.join("03.png"), make_png_bytes(100, 150, [70, 80, 90])).unwrap();

        let cache = ArchiveMemoryCache::with_default_budget();
        let deleted = delete_chapter_pages(
            &ch,
            SourceType::Dir,
            &["02.png".to_string()],
            &cache,
        )
        .expect("delete dir page");
        assert_eq!(deleted, 1);

        let pages = probe_chapter_pages(&ch, SourceType::Dir, &cache).expect("probe after delete");
        let names: Vec<&str> = pages.iter().map(|p| p.entry_name.as_str()).collect();
        assert_eq!(names, vec!["01.png", "03.png"]);

        let err = delete_chapter_pages(
            &ch,
            SourceType::Dir,
            &["01.png".to_string(), "03.png".to_string()],
            &cache,
        )
        .expect_err("must refuse deleting all pages");
        assert!(err.to_string().contains("保留 1 页"));
    }

    #[test]
    fn delete_zip_pages_preserves_remaining_images_and_comicinfo() {
        let dir = tempdir().expect("tempdir");
        let zip_path = dir.path().join("book.cbz");
        let p1 = make_png_bytes(400, 600, [1, 2, 3]);
        let p2 = make_png_bytes(400, 600, [4, 5, 6]);
        let p3 = make_png_bytes(400, 600, [7, 8, 9]);
        {
            let file = File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file("ComicInfo.xml", opts).unwrap();
            writer.write_all(b"<ComicInfo><Title>KeepMe</Title></ComicInfo>").unwrap();
            writer.start_file("01.png", opts).unwrap();
            writer.write_all(&p1).unwrap();
            writer.start_file("02.png", opts).unwrap();
            writer.write_all(&p2).unwrap();
            writer.start_file("03.png", opts).unwrap();
            writer.write_all(&p3).unwrap();
            writer.finish().unwrap();
        }

        let cache = ArchiveMemoryCache::with_default_budget();
        let deleted = delete_chapter_pages(
            &zip_path,
            SourceType::Zip,
            &["01.png".to_string(), "03.png".to_string()],
            &cache,
        )
        .expect("delete zip pages");
        assert_eq!(deleted, 2);

        let pages = probe_chapter_pages(&zip_path, SourceType::Zip, &cache).expect("probe zip");
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].entry_name, "02.png");
        let (bytes, _) = read_page_bytes(&zip_path, SourceType::Zip, 0, "02.png", &cache).unwrap();
        assert_eq!(bytes, p2);

        // 确认非图片元数据文件 ComicInfo.xml 被完整保留
        let mut archive = ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        let mut xml = String::new();
        archive.by_name("ComicInfo.xml").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains("KeepMe"));
    }

    #[test]
    fn delete_tar_pages_rewrites_cleanly() {
        let dir = tempdir().expect("tempdir");
        let tar_path = dir.path().join("book.cbt");
        let p1 = make_png_bytes(300, 400, [11, 22, 33]);
        let p2 = make_png_bytes(300, 400, [44, 55, 66]);
        {
            let file = File::create(&tar_path).unwrap();
            let mut builder = tar::Builder::new(file);
            for (name, data) in [("01.png", &p1), ("02.png", &p2)] {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                builder.append_data(&mut header, name, &data[..]).unwrap();
            }
            builder.finish().unwrap();
        }

        let cache = ArchiveMemoryCache::with_default_budget();
        let _ = probe_chapter_pages(&tar_path, SourceType::Tar, &cache).unwrap();
        let deleted = delete_chapter_pages(
            &tar_path,
            SourceType::Tar,
            &["01.png".to_string()],
            &cache,
        )
        .expect("delete tar page");
        assert_eq!(deleted, 1);

        let pages = probe_chapter_pages(&tar_path, SourceType::Tar, &cache).unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].entry_name, "02.png");
    }

    #[test]
    fn list_dir_image_entries_excludes_external_cover_when_pages_exist() {
        let dir = tempdir().expect("tempdir");
        let p = make_png_bytes(200, 300, [10, 20, 30]);
        std::fs::write(dir.path().join("cover.jpg"), &p).unwrap();
        std::fs::write(dir.path().join("Cover.PNG"), &p).unwrap();
        std::fs::write(dir.path().join("01.png"), &p).unwrap();
        std::fs::write(dir.path().join("02.png"), &p).unwrap();

        let entries = list_dir_image_entries(dir.path()).unwrap();
        assert_eq!(entries, vec!["01.png", "02.png"]);
    }
}
