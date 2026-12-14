use std::{
    io::Cursor,
    path::{Path, PathBuf},
};

use image::ImageFormat;
use pdfium_render::prelude::*;

use crate::error::{CoreError, CoreResult};

const DEFAULT_RENDER_WIDTH: i32 = 1600;

fn bind_pdfium() -> CoreResult<Pdfium> {
    if let Ok(custom_path) = std::env::var("MIENNA_PDFIUM_PATH") {
        let p = PathBuf::from(custom_path.trim());
        if p.exists() {
            let bindings = Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path(&p))
                .or_else(|_| Pdfium::bind_to_library(&p))
                .map_err(|e| {
                    CoreError::Unsupported(format!(
                        "无法加载 MIENNA_PDFIUM_PATH 指定的 pdfium 库 ({}): {e}",
                        p.display()
                    ))
                })?;
            return Ok(Pdfium::new(bindings));
        }
    }

    let local_candidates = [
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf())),
        std::env::current_dir().ok(),
    ];

    for candidate in local_candidates.into_iter().flatten() {
        if let Ok(bindings) =
            Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path(&candidate))
        {
            return Ok(Pdfium::new(bindings));
        }
    }

    Pdfium::bind_to_system_library()
        .map(Pdfium::new)
        .map_err(|_| {
            CoreError::Unsupported(
                "未检测到 pdfium.dll：请将 pdfium.dll 放在程序同目录或通过环境变量 MIENNA_PDFIUM_PATH 指定路径以启用 PDF 渲染"
                    .to_string(),
            )
        })
}

pub fn list_pdf_pages(path: &Path) -> CoreResult<Vec<(String, u32, u32)>> {
    let pdfium = bind_pdfium()?;
    let doc = pdfium
        .load_pdf_from_file(path, None)
        .map_err(|e| CoreError::Archive(format!("无法打开 PDF {}: {e}", path.display())))?;

    let mut pages = Vec::with_capacity(doc.pages().len() as usize);
    for (idx, page) in doc.pages().iter().enumerate() {
        let w = page.width().value.max(1.0);
        let h = page.height().value.max(1.0);
        let scale = (DEFAULT_RENDER_WIDTH as f32) / w;
        let pixel_w = (w * scale).round().max(1.0) as u32;
        let pixel_h = (h * scale).round().max(1.0) as u32;
        pages.push((format!("page_{:04}.webp", idx + 1), pixel_w, pixel_h));
    }

    Ok(pages)
}

pub fn render_pdf_page_webp(path: &Path, page_index: usize) -> CoreResult<Vec<u8>> {
    let pdfium = bind_pdfium()?;
    let doc = pdfium
        .load_pdf_from_file(path, None)
        .map_err(|e| CoreError::Archive(format!("无法打开 PDF {}: {e}", path.display())))?;

    let idx = u16::try_from(page_index)
        .map_err(|_| CoreError::NotFound(format!("PDF 页码越界: {page_index}")))?;
    let page = doc
        .pages()
        .get(idx)
        .map_err(|_| CoreError::NotFound(format!("PDF 缺少第 {page_index} 页")))?;

    let render_config = PdfRenderConfig::new().set_target_width(DEFAULT_RENDER_WIDTH);
    let dynamic_image = page
        .render_with_config(&render_config)
        .map_err(|e| CoreError::Archive(format!("渲染 PDF 第 {page_index} 页失败: {e}")))?
        .as_image();

    let mut out = Cursor::new(Vec::new());
    dynamic_image
        .write_to(&mut out, ImageFormat::WebP)
        .map_err(|e| CoreError::Archive(format!("编码 PDF 页面为 WebP 失败: {e}")))?;
    Ok(out.into_inner())
}
