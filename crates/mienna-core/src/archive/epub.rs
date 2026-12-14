use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::Path,
};

use quick_xml::{events::Event, Reader};
use zip::ZipArchive;

use crate::{
    archive::{is_image_name, natural_cmp},
    error::{CoreError, CoreResult},
};

fn normalize_zip_path(base_dir: &str, href: &str) -> String {
    let clean_href = href
        .split('#')
        .next()
        .unwrap_or(href)
        .split('?')
        .next()
        .unwrap_or(href)
        .replace('\\', "/");

    let combined = if base_dir.is_empty() || clean_href.starts_with('/') {
        clean_href.trim_start_matches('/').to_string()
    } else {
        format!("{base_dir}/{clean_href}")
    };

    let mut stack: Vec<&str> = Vec::new();
    for part in combined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            other => stack.push(other),
        }
    }
    stack.join("/")
}

fn dir_of(path: &str) -> String {
    match path.rsplit_once('/') {
        Some((parent, _)) => parent.to_string(),
        None => String::new(),
    }
}

fn read_zip_entry_string<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    entry_name: &str,
) -> Option<String> {
    let mut file = archive.by_name(entry_name).ok()?;
    let mut out = String::new();
    file.read_to_string(&mut out).ok()?;
    Some(out)
}

fn parse_container_opf_path(xml: &str) -> Option<String> {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case(b"rootfile") {
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref().eq_ignore_ascii_case(b"full-path") {
                            if let Ok(val) = attr.unescape_value() {
                                return Some(val.into_owned());
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    None
}

struct OpfData {
    manifest: HashMap<String, (String, String)>, // id -> (href, media_type)
    spine: Vec<String>,                          // idref
}

fn parse_opf(xml: &str) -> OpfData {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut manifest = HashMap::new();
    let mut spine = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let local = e.local_name();
                if local.as_ref().eq_ignore_ascii_case(b"item") {
                    let mut id = None;
                    let mut href = None;
                    let mut media_type = String::new();
                    for attr in e.attributes().flatten() {
                        let key = attr.key.as_ref();
                        if let Ok(val) = attr.unescape_value() {
                            if key.eq_ignore_ascii_case(b"id") {
                                id = Some(val.into_owned());
                            } else if key.eq_ignore_ascii_case(b"href") {
                                href = Some(val.into_owned());
                            } else if key.eq_ignore_ascii_case(b"media-type") {
                                media_type = val.into_owned();
                            }
                        }
                    }
                    if let (Some(id), Some(href)) = (id, href) {
                        manifest.insert(id, (href, media_type));
                    }
                } else if local.as_ref().eq_ignore_ascii_case(b"itemref") {
                    for attr in e.attributes().flatten() {
                        if attr.key.as_ref().eq_ignore_ascii_case(b"idref") {
                            if let Ok(val) = attr.unescape_value() {
                                spine.push(val.into_owned());
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    OpfData { manifest, spine }
}

fn extract_images_from_xhtml(xhtml: &str, xhtml_dir: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xhtml);
    reader.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    let mut images = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let local = e.local_name();
                let is_img = local.as_ref().eq_ignore_ascii_case(b"img")
                    || local.as_ref().eq_ignore_ascii_case(b"image");
                if is_img {
                    for attr in e.attributes().flatten() {
                        let key = attr.key.local_name();
                        if key.as_ref().eq_ignore_ascii_case(b"src")
                            || key.as_ref().eq_ignore_ascii_case(b"href")
                        {
                            if let Ok(val) = attr.unescape_value() {
                                let normalized = normalize_zip_path(xhtml_dir, &val);
                                if is_image_name(&normalized) {
                                    images.push(normalized);
                                }
                            }
                        }
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    images
}

/// 按 EPUB Spine/OPF 提取插图页面顺序，若未能提取则回退自然排序的全部图片条目。
pub fn list_epub_image_entries(path: &Path) -> CoreResult<Vec<String>> {
    let file = std::fs::File::open(path)?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| CoreError::Archive(format!("无法打开 EPUB {}: {e}", path.display())))?;

    let mut all_zip_names = HashSet::new();
    let mut fallback_images = Vec::new();
    for idx in 0..archive.len() {
        if let Ok(entry) = archive.by_index(idx) {
            if !entry.is_dir() {
                let name = entry.name().to_string();
                all_zip_names.insert(name.clone());
                if is_image_name(&name) {
                    fallback_images.push(name);
                }
            }
        }
    }

    let mut ordered = Vec::new();
    let mut seen = HashSet::new();

    if let Some(container_xml) = read_zip_entry_string(&mut archive, "META-INF/container.xml") {
        if let Some(opf_path) = parse_container_opf_path(&container_xml) {
            let opf_dir = dir_of(&opf_path);
            if let Some(opf_xml) = read_zip_entry_string(&mut archive, &opf_path) {
                let opf = parse_opf(&opf_xml);
                for idref in &opf.spine {
                    if let Some((href, media_type)) = opf.manifest.get(idref) {
                        let resolved = normalize_zip_path(&opf_dir, href);
                        if media_type.starts_with("image/") || is_image_name(&resolved) {
                            if all_zip_names.contains(&resolved) && seen.insert(resolved.clone()) {
                                ordered.push(resolved);
                            }
                        } else if let Some(xhtml) = read_zip_entry_string(&mut archive, &resolved) {
                            let xhtml_dir = dir_of(&resolved);
                            for img_path in extract_images_from_xhtml(&xhtml, &xhtml_dir) {
                                if all_zip_names.contains(&img_path) && seen.insert(img_path.clone())
                                {
                                    ordered.push(img_path);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if !ordered.is_empty() {
        return Ok(ordered);
    }

    fallback_images.sort_by(|a, b| natural_cmp(a, b));
    Ok(fallback_images)
}
