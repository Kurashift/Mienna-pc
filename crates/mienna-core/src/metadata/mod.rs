pub mod translations;

use std::{
    collections::BTreeSet,
    fs::File,
    io::Read,
    path::Path,
};

use quick_xml::{events::Event, Reader};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use zip::ZipArchive;

use crate::{
    archive::SourceType,
    error::CoreResult,
    now_unix_ms,
};

#[derive(Debug, Clone, Default, Serialize)]
pub struct ParsedMetadata {
    pub circle: Option<String>,
    pub artist: Option<String>,
    pub translator: Option<String>,
    pub parody: Option<String>,
    pub language: Option<String>,
    pub clean_title: String,
    pub tags: Vec<(String, String)>, // (namespace, name)
}

impl ParsedMetadata {
    /// 按优先级合并：`other` 为高优先级来源（如 ComicInfo / info.json），`self` 为低优先级来源（文件名）。
    pub fn merge_higher_priority(&mut self, higher: ParsedMetadata) {
        if higher.circle.is_some() {
            self.circle = higher.circle;
        }
        if higher.artist.is_some() {
            self.artist = higher.artist;
        }
        if higher.translator.is_some() {
            self.translator = higher.translator;
        }
        if higher.parody.is_some() {
            self.parody = higher.parody;
        }
        if higher.language.is_some() {
            self.language = higher.language;
        }
        if !higher.clean_title.is_empty() {
            self.clean_title = higher.clean_title;
        }

        let mut seen: BTreeSet<(String, String)> = self.tags.iter().cloned().collect();
        for tag in higher.tags {
            if seen.insert(tag.clone()) {
                self.tags.push(tag);
            }
        }
    }

    pub fn finalize_tags(&mut self) {
        let mut set: BTreeSet<(String, String)> = self.tags.iter().cloned().collect();
        let mut push_tag = |ns: &str, raw: &str| {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && trimmed.chars().count() <= 64 {
                set.insert((ns.to_string(), trimmed.to_string()));
            }
        };

        if let Some(a) = &self.artist {
            for part in split_multi_values(a) {
                push_tag("artist", part);
            }
        }
        if let Some(c) = &self.circle {
            push_tag("circle", c);
        }
        if let Some(p) = &self.parody {
            for part in split_multi_values(p) {
                push_tag("parody", part);
            }
        }
        if let Some(l) = &self.language {
            push_tag("genre", l);
        }
        if let Some(t) = &self.translator {
            push_tag("custom", t);
        }

        self.tags = set.into_iter().collect();
    }
}

fn split_multi_values(s: &str) -> Vec<&str> {
    s.split([',', '、', ';', '；'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect()
}

fn is_translator_hint(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let keywords = [
        "汉化", "漢化", "翻译", "翻譯", "嵌字", "修图", "修圖", "扫图", "掃圖", "个人",
        "個人", "机翻", "機翻", "润色", "潤色", "校对", "校對", "渣翻", "重嵌",
        "translation", "translated", "scans",
    ];
    keywords.iter().any(|k| s.contains(k) || lower.contains(k))
}

fn detect_language_tag(s: &str) -> Option<&'static str> {
    let lower = s.to_ascii_lowercase();
    if s.contains("中国翻訳")
        || s.contains("中国語")
        || s.contains("中文")
        || s.contains("简体")
        || s.contains("繁體")
        || s.contains("繁体")
        || lower == "chinese"
        || lower == "zh"
        || lower == "zh-cn"
        || lower == "zh-tw"
    {
        return Some("中文");
    }
    if lower == "english" || lower == "en" || s.contains("英訳") {
        return Some("English");
    }
    if lower == "japanese" || lower == "ja" || s.contains("日本語") {
        return Some("日本語");
    }
    None
}

fn is_edition_or_status_token(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let hints = [
        "無修正", "无修正", "无修", "無修", "dl版", "digital", "decensored", "uncensored",
        "高画质", "高畫質", "完整版", "全彩", "color", "ongoing", "ai", "修正",
        "中国翻訳", "中文", "chinese", "english", "japanese", "raw",
    ];
    hints.iter().any(|h| s.contains(h) || lower.contains(h))
}

fn is_event_token(s: &str) -> bool {
    let upper = s.trim().to_ascii_uppercase();
    // 典型同人展：C104 / C99 / COMIC1 / FF42 / 例大祭 / サンクリ / SC2024
    if let Some(rest) = upper.strip_prefix('C') {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    if let Some(rest) = upper.strip_prefix("FF") {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    let event_hints = [
        "COMIC1",
        "COMITIA",
        "例大祭",
        "紅楼夢",
        "红楼梦",
        "サンクリ",
        "エアコミケ",
        "COMIC MARKET",
        "COMIKET",
    ];
    event_hints.iter().any(|h| upper.contains(h))
}

fn split_circle_and_artist(content: &str) -> (Option<String>, Option<String>) {
    // 解析 `社团 (画师)` 或 `社团（画师）`
    let open_pos = content.find(['(', '（']);
    let close_pos = content.rfind([')', '）']);
    if let (Some(open), Some(close)) = (open_pos, close_pos) {
        if close > open {
            let circle = content[..open].trim();
            let inner_start = open + content[open..].chars().next().map_or(1, char::len_utf8);
            let artist = content[inner_start..close].trim();
            return (
                (!circle.is_empty()).then(|| circle.to_string()),
                (!artist.is_empty()).then(|| artist.to_string()),
            );
        }
    }
    let trimmed = content.trim();
    if trimmed.is_empty() {
        (None, None)
    } else {
        (None, Some(trimmed.to_string()))
    }
}

/// 标准本子文件名结构化解析：
/// `[汉化组] [社团 (画师)] 标题 (展会) (原作) [翻译状态]`
pub fn parse_filename_metadata(raw_title: &str) -> ParsedMetadata {
    let mut meta = ParsedMetadata::default();
    let chars: Vec<char> = raw_title.chars().collect();
    let n = chars.len();
    let mut i = 0;

    let mut title_parts: Vec<String> = Vec::new();
    let mut current_text = String::new();
    let mut seen_title_text = false;

    while i < n {
        let ch = chars[i];
        if ch == '[' || ch == '【' {
            if !current_text.trim().is_empty() {
                seen_title_text = true;
                title_parts.push(current_text.trim().to_string());
                current_text.clear();
            }
            let close_ch = if ch == '[' { ']' } else { '】' };
            let mut depth = 1usize;
            let start = i + 1;
            i += 1;
            while i < n && depth > 0 {
                if chars[i] == ch {
                    depth += 1;
                } else if chars[i] == close_ch {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                i += 1;
            }
            let content: String = chars[start..i].iter().collect();
            let content = content.trim();
            if i < n {
                i += 1;
            }

            if content.is_empty() {
                continue;
            }

            if let Some(lang) = detect_language_tag(content) {
                if meta.language.is_none() {
                    meta.language = Some(lang.to_string());
                }
                if is_translator_hint(content) && !seen_title_text && meta.translator.is_none() {
                    meta.translator = Some(content.to_string());
                }
                continue;
            }

            if is_edition_or_status_token(content) {
                meta.tags.push(("genre".to_string(), content.to_string()));
                continue;
            }

            if is_translator_hint(content) {
                if meta.translator.is_none() {
                    meta.translator = Some(content.to_string());
                }
                continue;
            }

            if !seen_title_text && meta.artist.is_none() && meta.circle.is_none() {
                let (circle, artist) = split_circle_and_artist(content);
                meta.circle = circle;
                meta.artist = artist;
            } else if !seen_title_text && meta.translator.is_none() {
                // 第二个前置方括号通常是社团/画师，前面的方括号回推为汉化组
                let (circle, artist) = split_circle_and_artist(content);
                if circle.is_some() || artist.is_some() {
                    if let Some(prev_artist) = meta.artist.take() {
                        if meta.circle.is_none() {
                            meta.translator = Some(prev_artist);
                        }
                    }
                    meta.circle = circle;
                    meta.artist = artist;
                }
            }
        } else if ch == '(' || ch == '（' {
            if !current_text.trim().is_empty() {
                seen_title_text = true;
                title_parts.push(current_text.trim().to_string());
                current_text.clear();
            }
            let close_ch = if ch == '(' { ')' } else { '）' };
            let mut depth = 1usize;
            let start = i + 1;
            i += 1;
            while i < n && depth > 0 {
                if chars[i] == ch {
                    depth += 1;
                } else if chars[i] == close_ch {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                i += 1;
            }
            let content: String = chars[start..i].iter().collect();
            let content = content.trim();
            if i < n {
                i += 1;
            }
            if content.is_empty() {
                continue;
            }

            if is_event_token(content) {
                meta.tags.push(("genre".to_string(), content.to_string()));
            } else if content.eq_ignore_ascii_case("original")
                || content == "オリジナル"
                || content == "原创"
                || content == "原創"
            {
                meta.tags.push(("genre".to_string(), "原创".to_string()));
            } else if seen_title_text && !content.chars().all(|c| c.is_ascii_digit()) {
                if meta.parody.is_none() {
                    meta.parody = Some(content.to_string());
                } else {
                    meta.tags.push(("parody".to_string(), content.to_string()));
                }
            }
        } else {
            current_text.push(ch);
            i += 1;
        }
    }

    if !current_text.trim().is_empty() {
        title_parts.push(current_text.trim().to_string());
    }

    let cleaned = title_parts.join(" ").trim().to_string();
    meta.clean_title = if cleaned.is_empty() {
        raw_title.trim().to_string()
    } else {
        cleaned
    };
    meta.finalize_tags();
    meta
}

/// 解析标准 `ComicInfo.xml`。
pub fn parse_comic_info_xml(xml: &str) -> ParsedMetadata {
    let mut reader = Reader::from_str(xml);
    let mut buf = Vec::new();
    let mut current_tag = String::new();
    let mut meta = ParsedMetadata::default();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                current_tag = String::from_utf8_lossy(e.local_name().as_ref())
                    .to_ascii_lowercase();
            }
            Ok(Event::Text(e)) => {
                if let Ok(text) = e.unescape() {
                    let val = text.trim();
                    if val.is_empty() {
                        continue;
                    }
                    match current_tag.as_str() {
                        "title" if meta.clean_title.is_empty() => {
                            meta.clean_title = val.to_string();
                        }
                        "writer" | "penciller" | "artist" => {
                            if meta.artist.is_none() {
                                meta.artist = Some(val.to_string());
                            }
                        }
                        "publisher" | "imprint" | "circle" => {
                            if meta.circle.is_none() {
                                meta.circle = Some(val.to_string());
                            }
                        }
                        "translator" => {
                            meta.translator = Some(val.to_string());
                        }
                        "languageiso" | "language" => {
                            meta.language = Some(
                                detect_language_tag(val)
                                    .unwrap_or(val)
                                    .to_string(),
                            );
                        }
                        "genre" => {
                            for g in split_multi_values(val) {
                                meta.tags.push(("genre".to_string(), g.to_string()));
                            }
                        }
                        "tags" => {
                            for t in split_multi_values(val) {
                                push_namespaced_or_custom(&mut meta.tags, t);
                            }
                        }
                        _ => {}
                    }
                }
            }
            Ok(Event::End(_)) => {
                current_tag.clear();
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    meta.finalize_tags();
    meta
}

fn push_namespaced_or_custom(tags: &mut Vec<(String, String)>, raw: &str) {
    if let Some((ns, val)) = raw.split_once(':') {
        let ns_clean = ns.trim().to_ascii_lowercase();
        let val_clean = val.trim();
        if val_clean.is_empty() {
            return;
        }
        let mapped_ns = match ns_clean.as_str() {
            "artist" | "author" => "artist",
            "circle" | "group" => "circle",
            "parody" | "series" => "parody",
            "genre" | "female" | "male" | "misc" | "language" | "category" => "genre",
            _ => "custom",
        };
        tags.push((mapped_ns.to_string(), val_clean.to_string()));
    } else if !raw.trim().is_empty() {
        tags.push(("genre".to_string(), raw.trim().to_string()));
    }
}

/// 解析常见 `info.json` / `details.json`。
pub fn parse_info_json(json_str: &str) -> Option<ParsedMetadata> {
    let value: serde_json::Value = serde_json::from_str(json_str).ok()?;
    let obj = value.as_object()?;
    let mut meta = ParsedMetadata::default();

    let pick_str = |keys: &[&str]| -> Option<String> {
        for key in keys {
            if let Some(s) = obj.get(*key).and_then(|v| v.as_str()) {
                let t = s.trim();
                if !t.is_empty() {
                    return Some(t.to_string());
                }
            }
        }
        None
    };

    if let Some(title) = pick_str(&["title", "name"]) {
        meta.clean_title = title;
    }
    meta.artist = pick_str(&["artist", "author"]);
    meta.circle = pick_str(&["circle", "group", "publisher"]);
    meta.translator = pick_str(&["translator"]);
    meta.parody = pick_str(&["parody"]);
    meta.language = pick_str(&["language"]).map(|l| detect_language_tag(&l).unwrap_or(&l).to_string());

    if let Some(tags_val) = obj.get("tags").or_else(|| obj.get("genre")) {
        if let Some(arr) = tags_val.as_array() {
            for item in arr {
                if let Some(s) = item.as_str() {
                    push_namespaced_or_custom(&mut meta.tags, s);
                }
            }
        } else if let Some(map) = tags_val.as_object() {
            for (k, v) in map {
                if let Some(arr) = v.as_array() {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            push_namespaced_or_custom(&mut meta.tags, &format!("{k}:{s}"));
                        }
                    }
                }
            }
        }
    }

    meta.finalize_tags();
    Some(meta)
}

fn read_sidecar_text_from_dir(dir: &Path, targets: &[&str]) -> Option<String> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if targets.iter().any(|t| name == *t) {
                if let Ok(content) = std::fs::read_to_string(&p) {
                    return Some(content);
                }
            }
        }
    }
    None
}

fn read_sidecar_text_from_zip(zip_path: &Path, targets: &[&str]) -> Option<String> {
    let file = File::open(zip_path).ok()?;
    let mut archive = ZipArchive::new(file).ok()?;
    for i in 0..archive.len() {
        if let Ok(mut entry) = archive.by_index(i) {
            if entry.is_dir() {
                continue;
            }
            let base = entry
                .name()
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or(entry.name())
                .to_ascii_lowercase();
            if targets.iter().any(|t| base == *t) {
                let mut content = String::new();
                if entry.read_to_string(&mut content).is_ok() {
                    return Some(content);
                }
            }
        }
    }
    None
}

/// 综合提取一个作品/篇目的元数据（优先级：ComicInfo.xml / info.json > 文件名解析）。
pub fn extract_metadata_for_source(
    abs_path: &Path,
    source_type: SourceType,
    raw_title: &str,
) -> ParsedMetadata {
    let mut result = parse_filename_metadata(raw_title);

    let (xml_opt, json_opt) = match source_type {
        SourceType::Dir => (
            read_sidecar_text_from_dir(abs_path, &["comicinfo.xml"]),
            read_sidecar_text_from_dir(abs_path, &["info.json", "details.json"]),
        ),
        SourceType::Zip | SourceType::Epub => (
            read_sidecar_text_from_zip(abs_path, &["comicinfo.xml"]),
            read_sidecar_text_from_zip(abs_path, &["info.json", "details.json"]),
        ),
        _ => (None, None),
    };

    if let Some(json_str) = json_opt {
        if let Some(parsed) = parse_info_json(&json_str) {
            result.merge_higher_priority(parsed);
        }
    }
    if let Some(xml_str) = xml_opt {
        result.merge_higher_priority(parse_comic_info_xml(&xml_str));
    }

    result.finalize_tags();
    result
}

/// 将自动解析的元数据安全写入数据库（不覆盖人工已编辑的 artist/circle 与 manual 标签）。
pub fn apply_auto_metadata_to_work(
    conn: &Connection,
    work_id: i64,
    meta: &ParsedMetadata,
    replace_auto_tags: bool,
) -> CoreResult<()> {
    let now = now_unix_ms();

    if meta.artist.is_some() || meta.circle.is_some() {
        conn.execute(
            "UPDATE works
             SET artist = COALESCE(NULLIF(TRIM(artist), ''), ?1),
                 circle = COALESCE(NULLIF(TRIM(circle), ''), ?2),
                 updated_at = ?3
             WHERE id = ?4",
            params![&meta.artist, &meta.circle, now, work_id],
        )?;
    }

    if replace_auto_tags {
        conn.execute(
            "DELETE FROM work_tags WHERE work_id = ?1 AND source = 'auto'",
            [work_id],
        )?;
    }

    for (ns, name) in &meta.tags {
        if !matches!(ns.as_str(), "artist" | "circle" | "parody" | "genre" | "custom") {
            continue;
        }
        conn.execute(
            "INSERT OR IGNORE INTO tags (namespace, name) VALUES (?1, ?2)",
            params![ns, name],
        )?;
        let tag_id: Option<i64> = conn
            .query_row(
                "SELECT id FROM tags WHERE namespace = ?1 AND name = ?2",
                params![ns, name],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(tid) = tag_id {
            conn.execute(
                "INSERT OR IGNORE INTO work_tags (work_id, tag_id, source)
                 VALUES (?1, ?2, 'auto')",
                params![work_id, tid],
            )?;
        }
    }

    Ok(())
}

/// 用于重复项相似度检测的标准化标题（剥离括号标签、空白与大小写）。
pub fn normalized_similarity_title(raw_title: &str) -> String {
    let parsed = parse_filename_metadata(raw_title);
    parsed
        .clean_title
        .chars()
        .filter(|c| !c.is_whitespace() && !c.is_ascii_punctuation())
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_doujin_filename() {
        let meta = parse_filename_metadata(
            "[喵萌汉化组] [青空社 (水色)] 夏日物语 (C104) (原神) [中国翻訳] [無修正]",
        );
        assert_eq!(meta.translator.as_deref(), Some("喵萌汉化组"));
        assert_eq!(meta.circle.as_deref(), Some("青空社"));
        assert_eq!(meta.artist.as_deref(), Some("水色"));
        assert_eq!(meta.parody.as_deref(), Some("原神"));
        assert_eq!(meta.language.as_deref(), Some("中文"));
        assert_eq!(meta.clean_title, "夏日物语");
        assert!(meta.tags.iter().any(|(ns, v)| ns == "artist" && v == "水色"));
        assert!(meta.tags.iter().any(|(ns, v)| ns == "circle" && v == "青空社"));
        assert!(meta.tags.iter().any(|(ns, v)| ns == "parody" && v == "原神"));
    }

    #[test]
    fn comic_info_overrides_filename_metadata() {
        let mut base = parse_filename_metadata("[OldArtist] SomeBook");
        let xml = r#"
            <ComicInfo>
                <Title>Exact Title</Title>
                <Writer>RealWriter</Writer>
                <Imprint>RealCircle</Imprint>
                <LanguageISO>zh</LanguageISO>
                <Tags>parody:FGO, custom:精选</Tags>
            </ComicInfo>
        "#;
        base.merge_higher_priority(parse_comic_info_xml(xml));
        base.finalize_tags();

        assert_eq!(base.artist.as_deref(), Some("RealWriter"));
        assert_eq!(base.circle.as_deref(), Some("RealCircle"));
        assert_eq!(base.language.as_deref(), Some("中文"));
        assert!(base.tags.iter().any(|(ns, v)| ns == "parody" && v == "FGO"));
    }
}
