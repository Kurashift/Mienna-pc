use std::{
    io::Cursor,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use image::{
    codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, GenericImageView, ImageFormat,
    Rgb, RgbImage,
};

use crate::{
    archive::is_image_path,
    error::{CoreError, CoreResult},
    now_unix_ms,
};

const MAX_LOCAL_COVER_WIDTH: u32 = 1600;
const MAX_LOCAL_COVER_HEIGHT: u32 = 2400;
const MAX_PASSTHROUGH_JPEG_BYTES: usize = 4 * 1024 * 1024;
const LOCAL_COVER_JPEG_QUALITY: u8 = 90;
const DEFAULT_LOCAL_COVER_NAME: &str = "cover.jpg";

/// 读取文件修改时间（毫秒时间戳）；失败时返回 0。
pub fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 判断路径是否为作品外置封面文件（如 cover.jpg / cover.png / cover.webp）。
pub fn is_cover_image_file(path: &Path) -> bool {
    if !is_image_path(path) {
        return false;
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(|stem| stem.eq_ignore_ascii_case("cover"))
        .unwrap_or(false)
}

/// 将任意支持的图片字节流转换为高清标准 JPEG 字节，用于落盘作品目录 `cover.jpg`。
///
/// - 若输入本身为尺寸与体积均在合理范围内的合法 JPEG，则直接无损透传原字节，避免二次有损压缩；
/// - 否则按比例温和缩放到 1600×2400 以内，白底合成透明通道，以高质量 JPEG（90）编码。
pub fn encode_local_cover_jpeg(raw_bytes: &[u8]) -> CoreResult<Vec<u8>> {
    if raw_bytes.is_empty() {
        return Err(CoreError::InvalidInput("封面图片内容为空".to_string()));
    }

    if matches!(image::guess_format(raw_bytes), Ok(ImageFormat::Jpeg))
        && raw_bytes.len() <= MAX_PASSTHROUGH_JPEG_BYTES
    {
        if let Ok(dim) = imagesize::blob_size(raw_bytes) {
            if dim.width > 0
                && dim.height > 0
                && dim.width <= MAX_LOCAL_COVER_WIDTH as usize
                && dim.height <= MAX_LOCAL_COVER_HEIGHT as usize
            {
                return Ok(raw_bytes.to_vec());
            }
        }
    }

    let img = image::load_from_memory(raw_bytes)
        .map_err(|e| CoreError::Archive(format!("解码封面图片失败: {e}")))?;

    let (w, h) = img.dimensions();
    let resized = if w > MAX_LOCAL_COVER_WIDTH || h > MAX_LOCAL_COVER_HEIGHT {
        img.resize(
            MAX_LOCAL_COVER_WIDTH,
            MAX_LOCAL_COVER_HEIGHT,
            FilterType::Lanczos3,
        )
    } else {
        img
    };

    let rgb = flatten_to_rgb8(&resized);
    let mut out = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut out, LOCAL_COVER_JPEG_QUALITY);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| CoreError::Archive(format!("编码本地 cover.jpg 失败: {e}")))?;
    Ok(out.into_inner())
}

fn flatten_to_rgb8(img: &DynamicImage) -> RgbImage {
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let [r, g, b, a] = px.0;
        if a == 255 {
            out.put_pixel(x, y, Rgb([r, g, b]));
        } else {
            let alpha = a as u16;
            let inv = 255 - alpha;
            let nr = ((r as u16 * alpha + 255 * inv) / 255) as u8;
            let ng = ((g as u16 * alpha + 255 * inv) / 255) as u8;
            let nb = ((b as u16 * alpha + 255 * inv) / 255) as u8;
            out.put_pixel(x, y, Rgb([nr, ng, nb]));
        }
    }
    out
}

fn trash_or_remove_file(path: &Path) -> CoreResult<()> {
    if !path.exists() {
        return Ok(());
    }
    if trash::delete(path).is_ok() {
        return Ok(());
    }
    std::fs::remove_file(path)?;
    Ok(())
}

/// 查找作品目录根目录下的外置封面文件（`cover.*`）。
pub fn find_work_local_cover(work_dir: &Path) -> Option<(PathBuf, i64)> {
    let entries = std::fs::read_dir(work_dir).ok()?;
    let mut matches: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_cover_image_file(p))
        .collect();
    matches.sort();
    let chosen = matches.into_iter().next()?;
    let mtime_ms = file_mtime_ms(&chosen);
    Some((chosen, mtime_ms))
}

/// 原子将封面写入作品目录根下的 `cover.jpg`：
/// 1. 编码高清 JPEG 并先落盘同目录临时文件，避免写入中断破坏原封面；
/// 2. 将旧 `cover.*` 移入系统回收站（支持误操作找回）；
/// 3. 原子重命名临时文件为 `cover.jpg`，返回 `(cover_path, mtime_ms)`。
pub fn write_work_local_cover(work_dir: &Path, raw_bytes: &[u8]) -> CoreResult<(PathBuf, i64)> {
    if !work_dir.exists() || !work_dir.is_dir() {
        return Err(CoreError::NotFound(format!(
            "作品目录不存在或不可写: {}",
            work_dir.display()
        )));
    }

    let jpeg_bytes = encode_local_cover_jpeg(raw_bytes)?;
    let ts = now_unix_ms();
    let pid = std::process::id();
    let tmp_path = work_dir.join(format!(".mienna_cover_{pid}_{ts}.tmp"));
    std::fs::write(&tmp_path, &jpeg_bytes)?;

    let existing: Vec<PathBuf> = std::fs::read_dir(work_dir)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_cover_image_file(p))
        .collect();

    for old in existing {
        if let Err(err) = trash_or_remove_file(&old) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(err);
        }
    }

    let target = work_dir.join(DEFAULT_LOCAL_COVER_NAME);
    if let Err(err) = std::fs::rename(&tmp_path, &target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err.into());
    }

    let mtime_ms = file_mtime_ms(&target);
    Ok((target, mtime_ms))
}

/// 安全移除作品目录根下的全部 `cover.*`（优先移入系统回收站）。
pub fn remove_work_local_cover(work_dir: &Path) -> CoreResult<usize> {
    if !work_dir.exists() || !work_dir.is_dir() {
        return Ok(0);
    }
    let existing: Vec<PathBuf> = std::fs::read_dir(work_dir)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && is_cover_image_file(p))
        .collect();

    let mut removed = 0usize;
    for old in existing {
        trash_or_remove_file(&old)?;
        removed += 1;
    }
    Ok(removed)
}
