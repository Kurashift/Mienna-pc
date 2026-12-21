use std::{
    collections::HashMap,
    io::Cursor,
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use image::{imageops::FilterType, ImageFormat};
use lru::LruCache;

use crate::error::{CoreError, CoreResult};

const DEFAULT_MAX_ARCHIVE_CACHE_BYTES: usize = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_MAX_ARCHIVE_ENTRIES: usize = 16;

#[derive(Clone)]
pub struct CachedArchive {
    pub mtime: i64,
    pub total_bytes: usize,
    pub entries: Arc<HashMap<String, Vec<u8>>>,
}

/// 内存 LRU 缓存：用于缓存固实 7z / RAR / TAR 归档解压后的页面字节流，避免反复从头解压。
pub struct ArchiveMemoryCache {
    inner: Mutex<ArchiveMemoryCacheInner>,
}

struct ArchiveMemoryCacheInner {
    lru: LruCache<PathBuf, CachedArchive>,
    current_bytes: usize,
    max_bytes: usize,
}

impl ArchiveMemoryCache {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(ArchiveMemoryCacheInner {
                lru: LruCache::new(NonZeroUsize::new(DEFAULT_MAX_ARCHIVE_ENTRIES).unwrap()),
                current_bytes: 0,
                max_bytes,
            }),
        }
    }

    pub fn with_default_budget() -> Self {
        Self::new(DEFAULT_MAX_ARCHIVE_CACHE_BYTES)
    }

    pub fn get(&self, path: &Path, mtime: i64) -> Option<Arc<HashMap<String, Vec<u8>>>> {
        let mut guard = self.inner.lock().ok()?;
        let matched = guard
            .lru
            .get(path)
            .filter(|item| item.mtime == mtime)
            .map(|item| Arc::clone(&item.entries));
        matched
    }

    pub fn insert(&self, path: PathBuf, mtime: i64, entries: HashMap<String, Vec<u8>>) -> Arc<HashMap<String, Vec<u8>>> {
        let total_bytes: usize = entries.values().map(Vec::len).sum();
        let entries = Arc::new(entries);

        // 单个归档若超过预算上限则不常驻缓存，直接返回本次读取结果
        if total_bytes > self.inner.lock().map(|g| g.max_bytes).unwrap_or(0) {
            return entries;
        }

        if let Ok(mut guard) = self.inner.lock() {
            if let Some(old) = guard.lru.pop(&path) {
                guard.current_bytes = guard.current_bytes.saturating_sub(old.total_bytes);
            }

            while guard.current_bytes + total_bytes > guard.max_bytes {
                if let Some((_, evicted)) = guard.lru.pop_lru() {
                    guard.current_bytes = guard.current_bytes.saturating_sub(evicted.total_bytes);
                } else {
                    break;
                }
            }

            guard.current_bytes += total_bytes;
            guard.lru.put(
                path,
                CachedArchive {
                    mtime,
                    total_bytes,
                    entries: Arc::clone(&entries),
                },
            );
        }

        entries
    }

    pub fn invalidate(&self, path: &Path) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(old) = guard.lru.pop(path) {
                guard.current_bytes = guard.current_bytes.saturating_sub(old.total_bytes);
            }
        }
    }
}

/// 本地 WebP 缩略图磁盘缓存（带按键互斥与原子写盘，防并发损坏）。
#[derive(Clone)]
pub struct ThumbnailCache {
    root_dir: PathBuf,
    locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl ThumbnailCache {
    pub fn new(cache_root: impl AsRef<Path>) -> CoreResult<Self> {
        let root_dir = cache_root.as_ref().to_path_buf();
        std::fs::create_dir_all(root_dir.join("covers"))?;
        std::fs::create_dir_all(root_dir.join("pages"))?;
        std::fs::create_dir_all(root_dir.join("scaled"))?;
        std::fs::create_dir_all(root_dir.join("sync_covers"))?;
        Ok(Self {
            root_dir,
            locks: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    fn key_lock(&self, key: &str) -> Arc<Mutex<()>> {
        let mut map = self.locks.lock().expect("thumbnail lock map poisoned");
        Arc::clone(
            map.entry(key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    pub fn cover_cache_path(&self, cache_key: &str) -> PathBuf {
        self.root_dir
            .join("covers")
            .join(format!("{cache_key}.webp"))
    }

    pub fn sync_cover_path(&self, sha256_hex: &str) -> PathBuf {
        let clean: String = sha256_hex
            .chars()
            .filter(|c| c.is_ascii_hexdigit())
            .take(64)
            .collect();
        self.root_dir
            .join("sync_covers")
            .join(format!("{clean}.webp"))
    }

    pub fn page_thumb_cache_path(&self, chapter_id: i64, mtime: i64, page_index: usize) -> PathBuf {
        self.root_dir
            .join("pages")
            .join(format!("c{chapter_id}_{mtime}_p{page_index}.webp"))
    }

    pub fn scaled_page_cache_path(
        &self,
        chapter_id: i64,
        mtime: i64,
        page_index: usize,
        max_width: u32,
        ext: &str,
    ) -> PathBuf {
        self.root_dir
            .join("scaled")
            .join(format!("c{chapter_id}_{mtime}_p{page_index}_w{max_width}.{ext}"))
    }

    /// 移动端适配图流缩放缓存：按 `max_width` 等比缩小并编码为 WebP 或 JPEG（不放大原图）。
    pub fn get_or_generate_scaled<F>(
        &self,
        cache_path: &Path,
        max_width: u32,
        format: ImageFormat,
        load_source_bytes: F,
    ) -> CoreResult<Vec<u8>>
    where
        F: FnOnce() -> CoreResult<Vec<u8>>,
    {
        if cache_path.exists() {
            if let Ok(bytes) = std::fs::read(cache_path) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }

        let lock_key = cache_path.to_string_lossy().to_string();
        let mutex = self.key_lock(&lock_key);
        let _guard = mutex.lock().expect("scaled image lock poisoned");

        if cache_path.exists() {
            if let Ok(bytes) = std::fs::read(cache_path) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }

        let source_bytes = load_source_bytes()?;
        let img = image::load_from_memory(&source_bytes)
            .map_err(|e| CoreError::Archive(format!("解码缩放源图片失败: {e}")))?;

        let resized = if img.width() > max_width {
            let new_h = ((img.height() as f64) * (max_width as f64 / img.width() as f64))
                .round()
                .max(1.0) as u32;
            img.resize(max_width, new_h, FilterType::Lanczos3)
        } else {
            img
        };

        let mut cursor = Cursor::new(Vec::new());
        resized
            .write_to(&mut cursor, format)
            .map_err(|e| CoreError::Archive(format!("编码移动端图流失败: {e}")))?;
        let encoded = cursor.into_inner();

        if let Some(parent) = cache_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp_path = cache_path.with_extension("scaled.tmp");
        std::fs::write(&tmp_path, &encoded)?;
        let _ = std::fs::rename(&tmp_path, cache_path).or_else(|_| {
            let _ = std::fs::remove_file(cache_path);
            std::fs::rename(&tmp_path, cache_path)
        });

        Ok(encoded)
    }

    /// 命中磁盘缓存直接返回；未命中则解码、缩放为 WebP 并原子落盘。
    pub fn get_or_generate<F>(
        &self,
        cache_path: &Path,
        max_width: u32,
        max_height: u32,
        load_source_bytes: F,
    ) -> CoreResult<Vec<u8>>
    where
        F: FnOnce() -> CoreResult<Vec<u8>>,
    {
        if cache_path.exists() {
            if let Ok(bytes) = std::fs::read(cache_path) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }

        let lock_key = cache_path.to_string_lossy().to_string();
        let mutex = self.key_lock(&lock_key);
        let _guard = mutex.lock().expect("thumbnail item lock poisoned");

        // 双重检查
        if cache_path.exists() {
            if let Ok(bytes) = std::fs::read(cache_path) {
                if !bytes.is_empty() {
                    return Ok(bytes);
                }
            }
        }

        let source_bytes = load_source_bytes()?;
        let webp_bytes = encode_thumbnail_webp(&source_bytes, max_width, max_height)?;

        if let Some(parent) = cache_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp_path = cache_path.with_extension("webp.tmp");
        std::fs::write(&tmp_path, &webp_bytes)?;
        let _ = std::fs::rename(&tmp_path, cache_path).or_else(|_| {
            // Windows 上若目标并发已写入，回退覆盖
            let _ = std::fs::remove_file(cache_path);
            std::fs::rename(&tmp_path, cache_path)
        });

        Ok(webp_bytes)
    }
}

pub fn encode_thumbnail_webp(
    source_bytes: &[u8],
    max_width: u32,
    max_height: u32,
) -> CoreResult<Vec<u8>> {
    let img = image::load_from_memory(source_bytes)
        .map_err(|e| CoreError::Archive(format!("解码缩略图源图片失败: {e}")))?;

    let resized = if img.width() > max_width || img.height() > max_height {
        img.resize(max_width, max_height, FilterType::Triangle)
    } else {
        img
    };

    let mut cursor = Cursor::new(Vec::new());
    resized
        .write_to(&mut cursor, ImageFormat::WebP)
        .map_err(|e| CoreError::Archive(format!("编码 WebP 缩略图失败: {e}")))?;

    Ok(cursor.into_inner())
}
