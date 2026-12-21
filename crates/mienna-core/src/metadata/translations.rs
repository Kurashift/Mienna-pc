use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::{
    error::{CoreError, CoreResult},
    now_unix_ms,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationEntry {
    pub scope: String, // "work" | "folder" | "chapter"
    pub sync_uid: String,
    #[serde(default)]
    pub content_hash: Option<String>,
    pub rel_path: String,
    #[serde(default)]
    pub artist: Option<String>,
    pub original_title: String,
    #[serde(default)]
    pub translated_title: String,
    #[serde(default)]
    pub reference_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationExportBundle {
    pub format: String,
    pub exported_at: i64,
    pub only_untranslated: bool,
    pub items: Vec<TranslationEntry>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct TranslationExportQuery {
    #[serde(default = "default_json_format")]
    pub format: String, // "json" | "csv"
    pub work_id: Option<i64>,
    #[serde(default)]
    pub only_untranslated: bool,
}

fn default_json_format() -> String {
    "json".to_string()
}

#[derive(Debug, Clone, Deserialize)]
pub struct TranslationImportRequest {
    #[serde(default = "default_auto_format")]
    pub format: String, // "auto" | "json" | "csv"
    pub content: String,
}

fn default_auto_format() -> String {
    "auto".to_string()
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct TranslationImportReport {
    pub total_rows: usize,
    pub matched_works: usize,
    pub matched_folders: usize,
    pub matched_chapters: usize,
    pub skipped_empty: usize,
    pub skipped_reference: usize,
    pub unmatched: usize,
}

fn normalize_rel(s: &str) -> String {
    s.trim().trim_start_matches('/').replace('\\', "/")
}

/// 导出译名（严格对齐 docs/architecture.md 6.2 节，支持仅导出未翻译并附带同作者 `referenceOnly` 参考项）。
pub fn build_translation_export_entries(
    conn: &Connection,
    work_id: Option<i64>,
    only_untranslated: bool,
) -> CoreResult<Vec<TranslationEntry>> {
    let mut entries = Vec::new();
    let mut artists_needing_ref: HashSet<String> = HashSet::new();
    let mut exported_work_uids: HashSet<String> = HashSet::new();
    let mut exported_folder_uids: HashSet<String> = HashSet::new();
    let mut exported_chapter_uids: HashSet<String> = HashSet::new();

    // 1) 查询目标作品
    let work_sql = if work_id.is_some() {
        "SELECT id, sync_uid, rel_path, artist, original_title, COALESCE(translated_title, '')
         FROM works WHERE deleted_at IS NULL AND id = ?1 ORDER BY rel_path ASC"
    } else {
        "SELECT id, sync_uid, rel_path, artist, original_title, COALESCE(translated_title, '')
         FROM works WHERE deleted_at IS NULL ORDER BY rel_path ASC"
    };

    let mut work_rows: Vec<(i64, String, String, Option<String>, String, String)> = Vec::new();
    {
        let mut stmt = conn.prepare(work_sql)?;
        if let Some(wid) = work_id {
            for r in stmt.query_map([wid], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })? {
                work_rows.push(r?);
            }
        } else {
            for r in stmt.query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            })? {
                work_rows.push(r?);
            }
        }
    }

    let work_artist_map: HashMap<i64, Option<String>> = work_rows
        .iter()
        .map(|(id, _, _, artist, _, _)| (*id, artist.clone()))
        .collect();

    // 1.5) 查询目标子文件夹（3 层多话作品壳）
    let folder_sql = if work_id.is_some() {
        "SELECT f.work_id, f.sync_uid, f.rel_path, f.original_title, COALESCE(f.translated_title, '')
         FROM chapter_folders f
         JOIN works w ON w.id = f.work_id
         WHERE f.deleted_at IS NULL AND w.deleted_at IS NULL AND f.work_id = ?1
         ORDER BY f.rel_path ASC"
    } else {
        "SELECT f.work_id, f.sync_uid, f.rel_path, f.original_title, COALESCE(f.translated_title, '')
         FROM chapter_folders f
         JOIN works w ON w.id = f.work_id
         WHERE f.deleted_at IS NULL AND w.deleted_at IS NULL
         ORDER BY f.rel_path ASC"
    };
    struct FolderTransRow {
        work_id: i64,
        sync_uid: String,
        rel_path: String,
        original_title: String,
        translated_title: String,
    }
    let mut folder_rows: Vec<FolderTransRow> = Vec::new();
    {
        let mut stmt = conn.prepare(folder_sql)?;
        let map_row = |row: &rusqlite::Row<'_>| {
            Ok(FolderTransRow {
                work_id: row.get(0)?,
                sync_uid: row.get(1)?,
                rel_path: row.get(2)?,
                original_title: row.get(3)?,
                translated_title: row.get(4)?,
            })
        };
        if let Some(wid) = work_id {
            for r in stmt.query_map([wid], map_row)? {
                folder_rows.push(r?);
            }
        } else {
            for r in stmt.query_map([], map_row)? {
                folder_rows.push(r?);
            }
        }
    }

    // 2) 查询目标篇目
    let chapter_sql = if work_id.is_some() {
        "SELECT c.id, c.work_id, c.sync_uid, c.content_hash, c.rel_path,
                c.original_title, COALESCE(c.translated_title, '')
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL AND c.work_id = ?1
         ORDER BY c.rel_path ASC"
    } else {
        "SELECT c.id, c.work_id, c.sync_uid, c.content_hash, c.rel_path,
                c.original_title, COALESCE(c.translated_title, '')
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL
         ORDER BY c.rel_path ASC"
    };

    struct ChapterTransRow {
        work_id: i64,
        sync_uid: String,
        content_hash: Option<String>,
        rel_path: String,
        original_title: String,
        translated_title: String,
    }

    let mut chapter_rows: Vec<ChapterTransRow> = Vec::new();
    {
        let mut stmt = conn.prepare(chapter_sql)?;
        let map_row = |row: &rusqlite::Row<'_>| {
            Ok(ChapterTransRow {
                work_id: row.get(1)?,
                sync_uid: row.get(2)?,
                content_hash: row.get(3)?,
                rel_path: row.get(4)?,
                original_title: row.get(5)?,
                translated_title: row.get(6)?,
            })
        };
        if let Some(wid) = work_id {
            for r in stmt.query_map([wid], map_row)? {
                chapter_rows.push(r?);
            }
        } else {
            for r in stmt.query_map([], map_row)? {
                chapter_rows.push(r?);
            }
        }
    }

    for (_, sync_uid, rel_path, artist, original_title, translated_title) in &work_rows {
        let is_empty = translated_title.trim().is_empty();
        if only_untranslated && !is_empty {
            continue;
        }
        if is_empty {
            if let Some(a) = artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                artists_needing_ref.insert(a.to_string());
            }
        }
        exported_work_uids.insert(sync_uid.clone());
        entries.push(TranslationEntry {
            scope: "work".to_string(),
            sync_uid: sync_uid.clone(),
            content_hash: None,
            rel_path: rel_path.clone(),
            artist: artist.clone(),
            original_title: original_title.clone(),
            translated_title: translated_title.clone(),
            reference_only: false,
        });
    }

    for row in &folder_rows {
        let is_empty = row.translated_title.trim().is_empty();
        if only_untranslated && !is_empty {
            continue;
        }
        let artist = work_artist_map.get(&row.work_id).cloned().flatten();
        if is_empty {
            if let Some(a) = artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                artists_needing_ref.insert(a.to_string());
            }
        }
        exported_folder_uids.insert(row.sync_uid.clone());
        entries.push(TranslationEntry {
            scope: "folder".to_string(),
            sync_uid: row.sync_uid.clone(),
            content_hash: None,
            rel_path: row.rel_path.clone(),
            artist,
            original_title: row.original_title.clone(),
            translated_title: row.translated_title.clone(),
            reference_only: false,
        });
    }

    for row in &chapter_rows {
        let is_empty = row.translated_title.trim().is_empty();
        if only_untranslated && !is_empty {
            continue;
        }
        let artist = work_artist_map.get(&row.work_id).cloned().flatten();
        if is_empty {
            if let Some(a) = artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                artists_needing_ref.insert(a.to_string());
            }
        }
        exported_chapter_uids.insert(row.sync_uid.clone());
        entries.push(TranslationEntry {
            scope: "chapter".to_string(),
            sync_uid: row.sync_uid.clone(),
            content_hash: row.content_hash.clone(),
            rel_path: row.rel_path.clone(),
            artist,
            original_title: row.original_title.clone(),
            translated_title: row.translated_title.clone(),
            reference_only: false,
        });
    }

    // 3) 仅导出未翻译时，附带同作者已有译名并标 `referenceOnly = true` 供 AI 保持风格统一
    if only_untranslated && !artists_needing_ref.is_empty() {
        let mut ref_work_stmt = conn.prepare(
            "SELECT sync_uid, rel_path, artist, original_title, translated_title
             FROM works
             WHERE deleted_at IS NULL
               AND translated_title IS NOT NULL
               AND TRIM(translated_title) != ''
               AND artist = ?1
             ORDER BY rel_path ASC",
        )?;
        let mut ref_folder_stmt = conn.prepare(
            "SELECT f.sync_uid, f.rel_path, w.artist, f.original_title, f.translated_title
             FROM chapter_folders f
             JOIN works w ON w.id = f.work_id
             WHERE f.deleted_at IS NULL AND w.deleted_at IS NULL
               AND f.translated_title IS NOT NULL
               AND TRIM(f.translated_title) != ''
               AND w.artist = ?1
             ORDER BY f.rel_path ASC",
        )?;
        let mut ref_ch_stmt = conn.prepare(
            "SELECT c.sync_uid, c.content_hash, c.rel_path, w.artist,
                    c.original_title, c.translated_title
             FROM chapters c
             JOIN works w ON w.id = c.work_id
             WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL
               AND c.translated_title IS NOT NULL
               AND TRIM(c.translated_title) != ''
               AND w.artist = ?1
             ORDER BY c.rel_path ASC",
        )?;

        for artist in &artists_needing_ref {
            let w_iter = ref_work_stmt.query_map([artist], |row| {
                Ok(TranslationEntry {
                    scope: "work".to_string(),
                    sync_uid: row.get(0)?,
                    content_hash: None,
                    rel_path: row.get(1)?,
                    artist: row.get(2)?,
                    original_title: row.get(3)?,
                    translated_title: row.get(4)?,
                    reference_only: true,
                })
            })?;
            for item in w_iter.flatten() {
                if exported_work_uids.insert(item.sync_uid.clone()) {
                    entries.push(item);
                }
            }

            let f_iter = ref_folder_stmt.query_map([artist], |row| {
                Ok(TranslationEntry {
                    scope: "folder".to_string(),
                    sync_uid: row.get(0)?,
                    content_hash: None,
                    rel_path: row.get(1)?,
                    artist: row.get(2)?,
                    original_title: row.get(3)?,
                    translated_title: row.get(4)?,
                    reference_only: true,
                })
            })?;
            for item in f_iter.flatten() {
                if exported_folder_uids.insert(item.sync_uid.clone()) {
                    entries.push(item);
                }
            }

            let c_iter = ref_ch_stmt.query_map([artist], |row| {
                Ok(TranslationEntry {
                    scope: "chapter".to_string(),
                    sync_uid: row.get(0)?,
                    content_hash: row.get(1)?,
                    rel_path: row.get(2)?,
                    artist: row.get(3)?,
                    original_title: row.get(4)?,
                    translated_title: row.get(5)?,
                    reference_only: true,
                })
            })?;
            for item in c_iter.flatten() {
                if exported_chapter_uids.insert(item.sync_uid.clone()) {
                    entries.push(item);
                }
            }
        }
    }

    Ok(entries)
}

pub fn export_translations_json(
    conn: &Connection,
    work_id: Option<i64>,
    only_untranslated: bool,
) -> CoreResult<String> {
    let items = build_translation_export_entries(conn, work_id, only_untranslated)?;
    let bundle = TranslationExportBundle {
        format: "mienna-translations-v1".to_string(),
        exported_at: now_unix_ms(),
        only_untranslated,
        items,
    };
    serde_json::to_string_pretty(&bundle)
        .map_err(|e| CoreError::InvalidInput(format!("序列化译名 JSON 失败: {e}")))
}

pub fn export_translations_csv(
    conn: &Connection,
    work_id: Option<i64>,
    only_untranslated: bool,
) -> CoreResult<String> {
    let items = build_translation_export_entries(conn, work_id, only_untranslated)?;
    let mut writer = csv::Writer::from_writer(Vec::new());
    writer
        .write_record([
            "scope",
            "sync_uid",
            "content_hash",
            "rel_path",
            "artist",
            "original_title",
            "translated_title",
            "reference_only",
        ])
        .map_err(|e| CoreError::InvalidInput(format!("写入 CSV 表头失败: {e}")))?;

    for item in items {
        writer
            .write_record([
                item.scope,
                item.sync_uid,
                item.content_hash.unwrap_or_default(),
                item.rel_path,
                item.artist.unwrap_or_default(),
                item.original_title,
                item.translated_title,
                if item.reference_only { "true" } else { "false" }.to_string(),
            ])
            .map_err(|e| CoreError::InvalidInput(format!("写入 CSV 行失败: {e}")))?;
    }

    let bytes = writer
        .into_inner()
        .map_err(|e| CoreError::InvalidInput(format!("输出 CSV 失败: {e}")))?;
    // 附带 UTF-8 BOM，确保 Windows Excel 直接打开中文不乱码
    let mut out = String::from("\u{FEFF}");
    out.push_str(&String::from_utf8_lossy(&bytes));
    Ok(out)
}

#[derive(Debug, Default)]
struct ImportRow {
    scope: String,
    sync_uid: String,
    content_hash: String,
    rel_path: String,
    original_title: String,
    translated_title: String,
    reference_only: bool,
}

fn parse_import_json(content: &str) -> CoreResult<Vec<ImportRow>> {
    let clean = content.trim_start_matches('\u{FEFF}').trim();
    let val: serde_json::Value = serde_json::from_str(clean)
        .map_err(|e| CoreError::InvalidInput(format!("译名 JSON 格式无效: {e}")))?;

    let arr = if let Some(items) = val.get("items").and_then(|v| v.as_array()) {
        items
    } else if let Some(items) = val.as_array() {
        items
    } else {
        return Err(CoreError::InvalidInput(
            "JSON 需为数组或包含 items 数组字段".to_string(),
        ));
    };

    let mut rows = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let get_str = |keys: &[&str]| -> String {
            for k in keys {
                if let Some(s) = obj.get(*k).and_then(|v| v.as_str()) {
                    return s.to_string();
                }
            }
            String::new()
        };
        let reference_only = obj
            .get("referenceOnly")
            .or_else(|| obj.get("reference_only"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        rows.push(ImportRow {
            scope: get_str(&["scope", "type"]).to_ascii_lowercase(),
            sync_uid: get_str(&["syncUid", "sync_uid"]),
            content_hash: get_str(&["contentHash", "content_hash"]),
            rel_path: get_str(&["relPath", "rel_path", "path"]),
            original_title: get_str(&["originalTitle", "original_title"]),
            translated_title: get_str(&["translatedTitle", "translated_title", "translation"]),
            reference_only,
        });
    }
    Ok(rows)
}

fn parse_import_csv(content: &str) -> CoreResult<Vec<ImportRow>> {
    let clean = content.trim_start_matches('\u{FEFF}');
    let mut reader = csv::ReaderBuilder::new()
        .flexible(true)
        .from_reader(clean.as_bytes());

    let headers = reader
        .headers()
        .map_err(|e| CoreError::InvalidInput(format!("解析 CSV 表头失败: {e}")))?
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .collect::<Vec<_>>();

    let idx_of = |names: &[&str]| -> Option<usize> {
        headers.iter().position(|h| names.contains(&h.as_str()))
    };

    let scope_idx = idx_of(&["scope", "type"]);
    let uid_idx = idx_of(&["sync_uid", "syncuid"]);
    let hash_idx = idx_of(&["content_hash", "contenthash"]);
    let path_idx = idx_of(&["rel_path", "relpath", "path"]);
    let orig_idx = idx_of(&["original_title", "originaltitle"]);
    let trans_idx = idx_of(&["translated_title", "translatedtitle", "translation"]);
    let ref_idx = idx_of(&["reference_only", "referenceonly"]);

    if trans_idx.is_none() {
        return Err(CoreError::InvalidInput(
            "CSV 缺少 translated_title（或 translatedTitle）列".to_string(),
        ));
    }

    let mut rows = Vec::new();
    for rec in reader.records() {
        let rec = rec.map_err(|e| CoreError::InvalidInput(format!("解析 CSV 行失败: {e}")))?;
        let field = |opt: Option<usize>| -> String {
            opt.and_then(|i| rec.get(i))
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let ref_val = field(ref_idx).to_ascii_lowercase();
        let reference_only = matches!(ref_val.as_str(), "true" | "1" | "yes");

        rows.push(ImportRow {
            scope: field(scope_idx).to_ascii_lowercase(),
            sync_uid: field(uid_idx),
            content_hash: field(hash_idx),
            rel_path: field(path_idx),
            original_title: field(orig_idx),
            translated_title: field(trans_idx),
            reference_only,
        });
    }
    Ok(rows)
}

/// 事务化导入译名（严格遵循匹配优先级：rel_path → original_title + sync_uid/content_hash；空值绝不覆盖）。
pub fn import_translations(
    conn: &mut Connection,
    req: &TranslationImportRequest,
) -> CoreResult<TranslationImportReport> {
    let trimmed = req.content.trim_start_matches('\u{FEFF}').trim_start();
    let format = match req.format.to_ascii_lowercase().as_str() {
        "json" => "json",
        "csv" => "csv",
        _ => {
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                "json"
            } else {
                "csv"
            }
        }
    };

    let rows = if format == "json" {
        parse_import_json(&req.content)?
    } else {
        parse_import_csv(&req.content)?
    };

    // 预加载活跃 works 与 chapters 索引
    let mut work_by_path: HashMap<String, i64> = HashMap::new();
    let mut work_by_uid_orig: HashMap<(String, String), i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, sync_uid, rel_path, original_title FROM works WHERE deleted_at IS NULL",
        )?;
        for item in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .flatten()
        {
            work_by_path.insert(normalize_rel(&item.2), item.0);
            work_by_uid_orig.insert((item.1, item.3), item.0);
        }
    }

    let mut folder_by_path: HashMap<String, i64> = HashMap::new();
    let mut folder_by_uid_orig: HashMap<(String, String), i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, sync_uid, rel_path, original_title FROM chapter_folders WHERE deleted_at IS NULL",
        )?;
        for item in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .flatten()
        {
            folder_by_path.insert(normalize_rel(&item.2), item.0);
            folder_by_uid_orig.insert((item.1, item.3), item.0);
        }
    }

    let mut ch_by_path: HashMap<String, i64> = HashMap::new();
    let mut ch_by_uid_orig: HashMap<(String, String), i64> = HashMap::new();
    let mut ch_by_hash_orig: HashMap<(String, String), i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT id, sync_uid, content_hash, rel_path, original_title
             FROM chapters WHERE deleted_at IS NULL",
        )?;
        for item in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?
            .flatten()
        {
            ch_by_path.insert(normalize_rel(&item.3), item.0);
            ch_by_uid_orig.insert((item.1, item.4.clone()), item.0);
            if let Some(hash) = item.2 {
                ch_by_hash_orig.insert((hash, item.4), item.0);
            }
        }
    }

    let now = now_unix_ms();
    let mut report = TranslationImportReport {
        total_rows: rows.len(),
        ..Default::default()
    };

    let tx = conn.transaction()?;

    for row in rows {
        if row.reference_only {
            report.skipped_reference += 1;
            continue;
        }
        let translated = row.translated_title.trim();
        if translated.is_empty() {
            report.skipped_empty += 1;
            continue;
        }

        let rel = normalize_rel(&row.rel_path);
        let orig = row.original_title.trim().to_string();

        let matched_work = if row.scope == "work" || row.scope.is_empty() {
            (!rel.is_empty())
                .then(|| work_by_path.get(&rel).copied())
                .flatten()
                .or_else(|| {
                    (!row.sync_uid.is_empty() && !orig.is_empty())
                        .then(|| work_by_uid_orig.get(&(row.sync_uid.clone(), orig.clone())).copied())
                        .flatten()
                })
        } else {
            None
        };

        let matched_folder = if row.scope == "folder"
            || (row.scope.is_empty() && matched_work.is_none())
        {
            (!rel.is_empty())
                .then(|| folder_by_path.get(&rel).copied())
                .flatten()
                .or_else(|| {
                    (!row.sync_uid.is_empty() && !orig.is_empty())
                        .then(|| {
                            folder_by_uid_orig
                                .get(&(row.sync_uid.clone(), orig.clone()))
                                .copied()
                        })
                        .flatten()
                })
        } else {
            None
        };

        let matched_chapter = if row.scope == "chapter"
            || (row.scope.is_empty() && matched_work.is_none() && matched_folder.is_none())
        {
            (!rel.is_empty())
                .then(|| ch_by_path.get(&rel).copied())
                .flatten()
                .or_else(|| {
                    (!row.sync_uid.is_empty() && !orig.is_empty())
                        .then(|| ch_by_uid_orig.get(&(row.sync_uid.clone(), orig.clone())).copied())
                        .flatten()
                })
                .or_else(|| {
                    (!row.content_hash.is_empty() && !orig.is_empty())
                        .then(|| {
                            ch_by_hash_orig
                                .get(&(row.content_hash.clone(), orig.clone()))
                                .copied()
                        })
                        .flatten()
                })
        } else {
            None
        };

        if let Some(wid) = matched_work {
            tx.execute(
                "UPDATE works SET translated_title = ?1, title_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
                params![translated, now, wid],
            )?;
            report.matched_works += 1;
        } else if let Some(fid) = matched_folder {
            tx.execute(
                "UPDATE chapter_folders SET translated_title = ?1, title_updated_at = ?2, updated_at = ?2 WHERE id = ?3",
                params![translated, now, fid],
            )?;
            report.matched_folders += 1;
        } else if let Some(cid) = matched_chapter {
            tx.execute(
                "UPDATE chapters SET translated_title = ?1, updated_at = ?2 WHERE id = ?3",
                params![translated, now, cid],
            )?;
            report.matched_chapters += 1;
        } else {
            report.unmatched += 1;
        }
    }

    tx.commit()?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::Database, new_sync_uid};
    use tempfile::tempdir;

    #[test]
    fn exports_untranslated_with_same_artist_reference_and_imports_safely() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();

        // 同作者两部作品：W1 已有译名，W2 尚无译名
        let uid1 = new_sync_uid();
        let uid2 = new_sync_uid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, translated_title, artist, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA/Book1.cbz', 1, 'Book1', '已有译名1', 'ArtistA', ?3, ?3)",
            params![uid1, root_id, now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, translated_title, artist, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistA/Book2.cbz', 1, 'Book2', NULL, 'ArtistA', ?3, ?3)",
            params![uid2, root_id, now],
        )
        .unwrap();

        let entries = build_translation_export_entries(&conn, None, true).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(entries
            .iter()
            .any(|e| e.original_title == "Book2" && !e.reference_only));
        assert!(entries
            .iter()
            .any(|e| e.original_title == "Book1" && e.reference_only && e.translated_title == "已有译名1"));

        // 导出 CSV 再修改译名导入（并故意尝试对 Book1 传空值和 referenceOnly，验证绝不覆盖！）
        let csv_raw = export_translations_csv(&conn, None, false).unwrap();
        assert!(csv_raw.starts_with('\u{FEFF}'));

        let import_json = serde_json::json!({
            "items": [
                {
                    "scope": "work",
                    "relPath": "ArtistA/Book1.cbz",
                    "originalTitle": "Book1",
                    "translatedTitle": "",
                    "referenceOnly": false
                },
                {
                    "scope": "work",
                    "relPath": "ArtistA/Book1.cbz",
                    "originalTitle": "Book1",
                    "translatedTitle": "不应覆盖的参考译名",
                    "referenceOnly": true
                },
                {
                    "scope": "work",
                    "relPath": "ArtistA/Book2.cbz",
                    "originalTitle": "Book2",
                    "translatedTitle": "新导入译名2",
                    "referenceOnly": false
                }
            ]
        })
        .to_string();

        let report = import_translations(
            &mut conn,
            &TranslationImportRequest {
                format: "auto".to_string(),
                content: import_json,
            },
        )
        .unwrap();
        assert_eq!(report.matched_works, 1);
        assert_eq!(report.skipped_empty, 1);
        assert_eq!(report.skipped_reference, 1);

        let t1: String = conn
            .query_row(
                "SELECT translated_title FROM works WHERE rel_path = 'ArtistA/Book1.cbz'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let t2: String = conn
            .query_row(
                "SELECT translated_title FROM works WHERE rel_path = 'ArtistA/Book2.cbz'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(t1, "已有译名1");
        assert_eq!(t2, "新导入译名2");
    }

    #[test]
    fn exports_and_imports_folder_scope_translations_safely() {
        let tmp = tempdir().unwrap();
        let db = Database::open(tmp.path().join("mienna.db")).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        conn.execute(
            "INSERT INTO library_roots (path, name, watch_enabled, created_at, updated_at)
             VALUES ('D:/Lib', 'Lib', 1, ?1, ?1)",
            [now],
        )
        .unwrap();
        let root_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO works (sync_uid, root_id, rel_path, is_single_chapter, original_title, translated_title, artist, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF', 0, 'ArtistF', '作者F', 'ArtistF', ?3, ?3)",
            params![new_sync_uid(), root_id, now],
        )
        .unwrap();
        let wid = conn.last_insert_rowid();
        let f_uid = new_sync_uid();
        conn.execute(
            "INSERT INTO chapter_folders (sync_uid, work_id, rel_path, original_title, translated_title, created_at, updated_at)
             VALUES (?1, ?2, 'ArtistF/SeriesOne', 'SeriesOne', NULL, ?3, ?3)",
            params![f_uid, wid, now],
        )
        .unwrap();

        let entries = build_translation_export_entries(&conn, Some(wid), true).unwrap();
        assert!(entries.iter().any(|e| e.scope == "folder" && e.rel_path == "ArtistF/SeriesOne" && !e.reference_only));
        assert!(entries.iter().any(|e| e.scope == "work" && e.reference_only));

        let payload = serde_json::json!({
            "items": [
                {
                    "scope": "folder",
                    "relPath": "ArtistF/SeriesOne",
                    "originalTitle": "SeriesOne",
                    "translatedTitle": "系列作品中文译名"
                }
            ]
        })
        .to_string();
        let rep = import_translations(
            &mut conn,
            &TranslationImportRequest {
                format: "json".to_string(),
                content: payload,
            },
        )
        .unwrap();
        assert_eq!(rep.matched_folders, 1);

        let trans: String = conn
            .query_row(
                "SELECT translated_title FROM chapter_folders WHERE rel_path = 'ArtistF/SeriesOne'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(trans, "系列作品中文译名");
    }
}
