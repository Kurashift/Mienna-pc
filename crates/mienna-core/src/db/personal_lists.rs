use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::{
    db::queries::{get_chapter_item, ChapterItem},
    error::{CoreError, CoreResult},
    new_sync_uid, now_unix_ms,
    sync::{normalize_rel_path, relay::load_relay_config},
};

pub const DEFAULT_MARKS_LIST_SLUG: &str = "default_marks";
pub const PRESET_DROPPED_SLUG: &str = "preset_dropped";
pub const PRESET_AUTHORS_SLUG: &str = "preset_authors";

pub fn normalize_color_key(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "coral" => "coral",
        "teal" => "teal",
        "blue" => "blue",
        "purple" => "purple",
        "green" => "green",
        "rose" => "rose",
        "slate" => "slate",
        _ => "amber",
    }
}

pub fn normalize_icon_key(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "block" => "block",
        "person" => "person",
        "bookmark" => "bookmark",
        "star" => "star",
        "folder" => "folder",
        "schedule" => "schedule",
        "label" => "label",
        _ => "flag",
    }
}

// ============================================================
// 自定义个人清单（对齐 Mihon PersonalListStore）
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonalListSummary {
    pub id: i64,
    pub sync_uid: String,
    pub slug: Option<String>,
    pub name: String,
    pub color_key: String,
    pub icon_key: String,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub item_count: i64,
    pub work_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonalListEntry {
    pub id: i64,
    pub list_id: i64,
    pub list_name: String,
    pub list_color_key: String,
    pub list_icon_key: String,
    pub work_id: i64,
    pub work_title: String,
    pub work_cover_version: i64,
    pub work_rel_path: String,
    pub chapter_id: Option<i64>,
    pub chapter_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_rel_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_display_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_episode_total: Option<i64>,
    pub chapter_read_page: Option<i64>,
    pub chapter_page_count: Option<i64>,
    pub chapter_is_read: Option<bool>,
    pub chapter_updated_at: Option<i64>,
    pub note: String,
    pub added_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadingOverview {
    pub read_work_count: i64,
    pub completed_work_count: i64,
    pub read_chapter_count: i64,
    pub total_read_duration_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedHistoryEntry {
    pub entry_key: String,
    /// `"local"` | `"remote_ledger"`
    pub source_kind: String,
    pub chapter: Option<ChapterItem>,
    pub record_key: Option<String>,
    pub work_title: String,
    pub chapter_title: String,
    pub source_id: i64,
    pub read_at: i64,
    pub read_duration_ms: i64,
    pub is_read: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_history_count: Option<usize>,
}

/// PC 端本地阅读/已读变更向 `reading_ledger` 永久账本同步的事件类型。
#[derive(Debug, Clone, Copy)]
pub enum LocalLedgerEvent {
    /// 真实阅读器打开（满足有效阅读/停留门槛后触发）：刷新 read_at 与历史可见性。
    Opened { at: i64 },
    /// 真实阅读器翻页/进度推进：刷新 read_at、has_read_activity 与历史可见性。
    Progress { at: i64, has_read_activity: bool },
    /// 完结已读：`from_reader = true` 表示阅读器自然看完（刷新历史时间）；
    /// `from_reader = false` 表示列表/详情页手动标已读（绝不伪造历史时间，只推进 completed 与 state_version）。
    Completed { at: i64, from_reader: bool },
    /// 显式标为未读：推进 state_version 且置 completed = 0，确保同步到手机后权威撤回已读。
    MarkedUnread { at: i64 },
}

/// 将 PC 端本地篇目的阅读活动与已读/未读状态权威写入 `reading_ledger`（source_id = 0），
/// 保证与手机端 Mihon Vienna `history` 永久账本在 `state_version` 与 `read_at` 上完全对齐。
pub fn sync_local_chapter_to_ledger(
    conn: &Connection,
    chapter_id: i64,
    event: LocalLedgerEvent,
) -> CoreResult<()> {
    let row: Option<(String, String, String, String, String)> = conn
        .query_row(
            "SELECT c.sync_uid, c.rel_path,
                    COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title),
                    w.rel_path,
                    COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title)
             FROM chapters c
             JOIN works w ON w.id = c.work_id
             WHERE c.id = ?1 AND c.deleted_at IS NULL AND w.deleted_at IS NULL",
            [chapter_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((ch_uid, ch_rel, ch_title, work_rel, work_title)) = row else {
        return Ok(());
    };

    let norm_ch_rel = normalize_rel_path(&ch_rel);
    let norm_work_rel = normalize_rel_path(&work_rel);
    if norm_ch_rel.is_empty() || norm_work_rel.is_empty() {
        return Ok(());
    }

    let actor = load_relay_config(conn)
        .map(|c| c.client_id)
        .unwrap_or_else(|_| "mienna-pc".to_string());

    let existing: Option<(String, i64, i64, i64, i64, i64, i64, i64)> = conn
        .query_row(
            "SELECT record_key, read_at, has_read_activity, completed, state_version, hidden, visibility_updated_at, updated_at
             FROM reading_ledger
             WHERE source_id = 0 AND LOWER(chapter_url) = LOWER(?1)
               AND (manga_url = '' OR LOWER(manga_url) = LOWER(?2))
             LIMIT 1",
            params![&norm_ch_rel, &norm_work_rel],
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
                ))
            },
        )
        .optional()?;

    if let Some((record_key, cur_ra, cur_act, cur_comp, cur_sv, cur_hid, cur_vis, cur_upd)) =
        existing
    {
        match event {
            LocalLedgerEvent::Opened { at } => {
                let next_ra = cur_ra.max(at);
                let next_vis = cur_vis.max(at);
                conn.execute(
                    "UPDATE reading_ledger
                     SET manga_url = ?1,
                         manga_title = ?2,
                         chapter_name = ?3,
                         read_at = ?4,
                         hidden = 0,
                         visibility_updated_at = ?5,
                         updated_at = ?6
                     WHERE record_key = ?7",
                    params![
                        norm_work_rel,
                        work_title,
                        ch_title,
                        next_ra,
                        next_vis,
                        cur_upd.max(at),
                        record_key
                    ],
                )?;
            }
            LocalLedgerEvent::Progress {
                at,
                has_read_activity,
            } => {
                let next_ra = cur_ra.max(at);
                let next_act = if cur_act != 0 || has_read_activity { 1i64 } else { 0i64 };
                let next_vis = cur_vis.max(at);
                conn.execute(
                    "UPDATE reading_ledger
                     SET manga_url = ?1,
                         manga_title = ?2,
                         chapter_name = ?3,
                         read_at = ?4,
                         has_read_activity = ?5,
                         hidden = 0,
                         visibility_updated_at = ?6,
                         updated_at = ?7
                     WHERE record_key = ?8",
                    params![
                        norm_work_rel,
                        work_title,
                        ch_title,
                        next_ra,
                        next_act,
                        next_vis,
                        cur_upd.max(at),
                        record_key
                    ],
                )?;
            }
            LocalLedgerEvent::Completed { at, from_reader } => {
                let bump_state = cur_comp != 1 || cur_sv == 0;
                let next_sv = if bump_state { cur_sv + 1 } else { cur_sv };
                let next_ra = if from_reader { cur_ra.max(at) } else { cur_ra };
                let next_act = if from_reader || cur_act != 0 { 1i64 } else { 0i64 };
                let next_hid = if from_reader { 0i64 } else { cur_hid };
                let next_vis = if from_reader { cur_vis.max(at) } else { cur_vis };
                conn.execute(
                    "UPDATE reading_ledger
                     SET manga_url = ?1,
                         manga_title = ?2,
                         chapter_name = ?3,
                         read_at = ?4,
                         has_read_activity = ?5,
                         completed = 1,
                         state_version = ?6,
                         state_actor = CASE WHEN ?7 = 1 THEN ?8 ELSE state_actor END,
                         hidden = ?9,
                         visibility_updated_at = ?10,
                         updated_at = ?11
                     WHERE record_key = ?12",
                    params![
                        norm_work_rel,
                        work_title,
                        ch_title,
                        next_ra,
                        next_act,
                        next_sv,
                        i64::from(bump_state),
                        actor,
                        next_hid,
                        next_vis,
                        cur_upd.max(at),
                        record_key
                    ],
                )?;
            }
            LocalLedgerEvent::MarkedUnread { at } => {
                let bump_state = cur_comp != 0 || cur_sv == 0;
                let next_sv = if bump_state { cur_sv + 1 } else { cur_sv };
                conn.execute(
                    "UPDATE reading_ledger
                     SET manga_url = ?1,
                         manga_title = ?2,
                         chapter_name = ?3,
                         completed = 0,
                         state_version = ?4,
                         state_actor = CASE WHEN ?5 = 1 THEN ?6 ELSE state_actor END,
                         updated_at = ?7
                     WHERE record_key = ?8",
                    params![
                        norm_work_rel,
                        work_title,
                        ch_title,
                        next_sv,
                        i64::from(bump_state),
                        actor,
                        cur_upd.max(at),
                        record_key
                    ],
                )?;
            }
        }
    } else {
        let record_key = format!("record:{ch_uid}");
        let existing_work_key: Option<String> = conn
            .query_row(
                "SELECT work_key FROM reading_ledger WHERE source_id = 0 AND LOWER(manga_url) = LOWER(?1) LIMIT 1",
                [&norm_work_rel],
                |r| r.get(0),
            )
            .optional()?;
        let work_key = existing_work_key
            .unwrap_or_else(|| format!("work:0:{}:{}", norm_work_rel.len(), norm_work_rel));

        let (read_at, has_act, completed, sv, hidden, vis_ts, upd_at) = match event {
            LocalLedgerEvent::Opened { at } => (at, 0i64, 0i64, 0i64, 0i64, at, at),
            LocalLedgerEvent::Progress {
                at,
                has_read_activity,
            } => (at, i64::from(has_read_activity), 0i64, 0i64, 0i64, at, at),
            LocalLedgerEvent::Completed { at, from_reader } => {
                if from_reader {
                    (at, 1i64, 1i64, 1i64, 0i64, at, at)
                } else {
                    // 纯手动标已读：绝不伪造阅读历史（read_at = 0, hidden = 1），仅记录权威完成态
                    (0i64, 0i64, 1i64, 1i64, 1i64, 0i64, at)
                }
            }
            LocalLedgerEvent::MarkedUnread { at } => (0i64, 0i64, 0i64, 1i64, 1i64, 0i64, at),
        };

        conn.execute(
            "INSERT INTO reading_ledger (
                record_key, work_key, source_id, manga_url, manga_title,
                chapter_url, chapter_name, read_at, read_duration,
                has_read_activity, completed, state_version, state_actor,
                hidden, visibility_updated_at, updated_at
             ) VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(record_key) DO UPDATE SET
                manga_title = excluded.manga_title,
                chapter_name = excluded.chapter_name,
                read_at = MAX(reading_ledger.read_at, excluded.read_at),
                has_read_activity = MAX(reading_ledger.has_read_activity, excluded.has_read_activity),
                completed = CASE
                    WHEN excluded.state_version > reading_ledger.state_version
                      OR (excluded.state_version = reading_ledger.state_version AND excluded.state_actor > reading_ledger.state_actor)
                    THEN excluded.completed
                    ELSE reading_ledger.completed
                END,
                state_version = MAX(reading_ledger.state_version, excluded.state_version),
                state_actor = CASE
                    WHEN excluded.state_version > reading_ledger.state_version
                      OR (excluded.state_version = reading_ledger.state_version AND excluded.state_actor > reading_ledger.state_actor)
                    THEN excluded.state_actor
                    ELSE reading_ledger.state_actor
                END,
                hidden = CASE
                    WHEN excluded.read_at > 0 AND excluded.hidden = 0 AND excluded.visibility_updated_at > reading_ledger.visibility_updated_at
                    THEN 0
                    ELSE reading_ledger.hidden
                END,
                visibility_updated_at = MAX(reading_ledger.visibility_updated_at, excluded.visibility_updated_at),
                updated_at = MAX(reading_ledger.updated_at, excluded.updated_at)",
            params![
                record_key,
                work_key,
                norm_work_rel,
                work_title,
                norm_ch_rel,
                ch_title,
                read_at,
                has_act,
                completed,
                sv,
                actor,
                hidden,
                vis_ts,
                upd_at
            ],
        )?;
    }

    Ok(())
}

/// 批量将某部作品下所有活跃篇目的已读/未读状态同步到 `reading_ledger`。
pub fn sync_work_chapters_read_to_ledger(
    conn: &Connection,
    work_id: i64,
    is_read: bool,
    now: i64,
) -> CoreResult<()> {
    let chapter_ids: Vec<i64> = {
        let mut stmt = conn.prepare(
            "SELECT id FROM chapters WHERE work_id = ?1 AND deleted_at IS NULL",
        )?;
        let rows = stmt
            .query_map([work_id], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    let event = if is_read {
        LocalLedgerEvent::Completed {
            at: now,
            from_reader: false,
        }
    } else {
        LocalLedgerEvent::MarkedUnread { at: now }
    };
    for cid in chapter_ids {
        sync_local_chapter_to_ledger(conn, cid, event)?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct UnifiedHistoryResponse {
    pub items: Vec<UnifiedHistoryEntry>,
    pub overview: ReadingOverview,
}

pub fn ensure_default_marks_list(conn: &Connection) -> CoreResult<i64> {
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM personal_lists WHERE slug = ?1",
            [DEFAULT_MARKS_LIST_SLUG],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
    {
        // 如果此前被软删过，访问默认标记时自动恢复
        conn.execute(
            "UPDATE personal_lists SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL",
            [id],
        )?;
        return Ok(id);
    }

    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO personal_lists (sync_uid, slug, name, color_key, icon_key, sort_order, created_at, updated_at, deleted_at)
         VALUES ('preset:default_marks', ?1, '标记清单', 'amber', 'flag', 0, ?2, ?2, NULL)",
        params![DEFAULT_MARKS_LIST_SLUG, now],
    )?;
    Ok(conn.last_insert_rowid())
}

/// 保持既有 `chapter_flags` 动作与默认「标记清单」完全联动。
pub fn sync_chapter_flag_to_default_marks(
    conn: &Connection,
    chapter_id: i64,
    work_id: i64,
    active: bool,
    now: i64,
) -> CoreResult<()> {
    let list_id = ensure_default_marks_list(conn)?;
    if active {
        conn.execute(
            "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?3, '', ?4, ?4, NULL)
             ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                chapter_id = excluded.chapter_id,
                added_at = excluded.added_at,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![list_id, work_id, chapter_id, now],
        )?;
    } else {
        conn.execute(
            "UPDATE personal_list_items
             SET deleted_at = ?3, updated_at = ?3
             WHERE list_id = ?1 AND chapter_key = ?2 AND deleted_at IS NULL",
            params![list_id, chapter_id, now],
        )?;
    }
    Ok(())
}

/// 当默认「标记清单」发生篇目级变更时，反向维护 `chapter_flags` 以兼容书架角标与旧接口。
pub fn sync_default_marks_to_chapter_flag(
    conn: &Connection,
    list_id: i64,
    chapter_id: i64,
    work_id: i64,
    active: bool,
    now: i64,
) -> CoreResult<()> {
    let slug: Option<String> = conn
        .query_row(
            "SELECT slug FROM personal_lists WHERE id = ?1",
            [list_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    if slug.as_deref() != Some(DEFAULT_MARKS_LIST_SLUG) {
        return Ok(());
    }
    if active {
        conn.execute(
            "INSERT INTO chapter_flags (chapter_id, work_id, marked_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?3, NULL)
             ON CONFLICT(chapter_id) DO UPDATE SET
                work_id = excluded.work_id,
                marked_at = excluded.marked_at,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![chapter_id, work_id, now],
        )?;
    } else {
        conn.execute(
            "UPDATE chapter_flags SET deleted_at = ?2, updated_at = ?2
             WHERE chapter_id = ?1 AND deleted_at IS NULL",
            params![chapter_id, now],
        )?;
    }
    Ok(())
}

pub fn list_personal_lists(conn: &Connection) -> CoreResult<Vec<PersonalListSummary>> {
    let mut stmt = conn.prepare(
        "SELECT l.id, l.sync_uid, l.slug, l.name, l.color_key, l.icon_key,
                l.sort_order, l.created_at, l.updated_at,
                (SELECT COUNT(1)
                 FROM personal_list_items i
                 JOIN works w ON w.id = i.work_id AND w.deleted_at IS NULL AND w.hidden_at IS NULL
                 LEFT JOIN chapters c ON c.id = i.chapter_id
                 WHERE i.list_id = l.id
                   AND i.deleted_at IS NULL
                   AND (i.chapter_id IS NULL OR (c.id IS NOT NULL AND c.deleted_at IS NULL))) AS item_count,
                (SELECT COUNT(DISTINCT i.work_id)
                 FROM personal_list_items i
                 JOIN works w ON w.id = i.work_id AND w.deleted_at IS NULL AND w.hidden_at IS NULL
                 LEFT JOIN chapters c ON c.id = i.chapter_id
                 WHERE i.list_id = l.id
                   AND i.deleted_at IS NULL
                   AND (i.chapter_id IS NULL OR (c.id IS NOT NULL AND c.deleted_at IS NULL))) AS work_count
         FROM personal_lists l
         WHERE l.deleted_at IS NULL
         ORDER BY l.sort_order ASC, l.id ASC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(PersonalListSummary {
                id: r.get(0)?,
                sync_uid: r.get(1)?,
                slug: r.get(2)?,
                name: r.get(3)?,
                color_key: r.get(4)?,
                icon_key: r.get(5)?,
                sort_order: r.get(6)?,
                created_at: r.get(7)?,
                updated_at: r.get(8)?,
                item_count: r.get(9)?,
                work_count: r.get(10)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn create_personal_list(
    conn: &Connection,
    name: &str,
    color_key: Option<&str>,
    icon_key: Option<&str>,
) -> CoreResult<PersonalListSummary> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput("清单名称不能为空".to_string()));
    }
    let color = normalize_color_key(color_key.unwrap_or("amber"));
    let icon = normalize_icon_key(icon_key.unwrap_or("flag"));
    let now = now_unix_ms();

    let next_order: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM personal_lists WHERE deleted_at IS NULL",
        [],
        |r| r.get(0),
    )?;
    let uid = new_sync_uid();
    conn.execute(
        "INSERT INTO personal_lists (sync_uid, slug, name, color_key, icon_key, sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, NULL, ?2, ?3, ?4, ?5, ?6, ?6, NULL)",
        params![uid, trimmed, color, icon, next_order, now],
    )?;
    let id = conn.last_insert_rowid();
    Ok(PersonalListSummary {
        id,
        sync_uid: uid,
        slug: None,
        name: trimmed.to_string(),
        color_key: color.to_string(),
        icon_key: icon.to_string(),
        sort_order: next_order,
        created_at: now,
        updated_at: now,
        item_count: 0,
        work_count: 0,
    })
}

pub fn update_personal_list(
    conn: &Connection,
    list_id: i64,
    name: Option<&str>,
    color_key: Option<&str>,
    icon_key: Option<&str>,
) -> CoreResult<PersonalListSummary> {
    let existing = list_personal_lists(conn)?
        .into_iter()
        .find(|l| l.id == list_id)
        .ok_or_else(|| CoreError::NotFound(format!("未找到清单 id={list_id}")))?;

    let next_name = match name.map(str::trim) {
        Some("") => return Err(CoreError::InvalidInput("清单名称不能为空".to_string())),
        Some(n) => n.to_string(),
        None => existing.name,
    };
    let next_color = color_key
        .map(normalize_color_key)
        .unwrap_or(&existing.color_key)
        .to_string();
    let next_icon = icon_key
        .map(normalize_icon_key)
        .unwrap_or(&existing.icon_key)
        .to_string();
    let now = now_unix_ms();

    conn.execute(
        "UPDATE personal_lists
         SET name = ?1, color_key = ?2, icon_key = ?3, updated_at = ?4
         WHERE id = ?5 AND deleted_at IS NULL",
        params![next_name, next_color, next_icon, now, list_id],
    )?;

    list_personal_lists(conn)?
        .into_iter()
        .find(|l| l.id == list_id)
        .ok_or_else(|| CoreError::NotFound(format!("未找到清单 id={list_id}")))
}

pub fn reorder_personal_lists(conn: &mut Connection, ordered_ids: &[i64]) -> CoreResult<()> {
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    for (idx, &id) in ordered_ids.iter().enumerate() {
        tx.execute(
            "UPDATE personal_lists SET sort_order = ?1, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
            params![idx as i64, now, id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_personal_list(conn: &mut Connection, list_id: i64) -> CoreResult<()> {
    let slug: Option<Option<String>> = conn
        .query_row(
            "SELECT slug FROM personal_lists WHERE id = ?1 AND deleted_at IS NULL",
            [list_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(slug) = slug else {
        return Err(CoreError::NotFound(format!("未找到清单 id={list_id}")));
    };

    let now = now_unix_ms();
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE personal_lists SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
        params![now, list_id],
    )?;
    tx.execute(
        "UPDATE personal_list_items SET deleted_at = ?1, updated_at = ?1 WHERE list_id = ?2 AND deleted_at IS NULL",
        params![now, list_id],
    )?;
    if slug.as_deref() == Some(DEFAULT_MARKS_LIST_SLUG) {
        tx.execute(
            "UPDATE chapter_flags SET deleted_at = ?1, updated_at = ?1 WHERE deleted_at IS NULL",
            [now],
        )?;
    }
    tx.commit()?;
    Ok(())
}

pub fn list_personal_list_items(
    conn: &Connection,
    list_id: Option<i64>,
    q: Option<&str>,
    granularity: Option<&str>,
) -> CoreResult<Vec<PersonalListEntry>> {
    let mut clauses = vec![
        "i.deleted_at IS NULL".to_string(),
        "l.deleted_at IS NULL".to_string(),
        "w.deleted_at IS NULL".to_string(),
        "w.hidden_at IS NULL".to_string(),
        "(i.chapter_id IS NULL OR (c.id IS NOT NULL AND c.deleted_at IS NULL))".to_string(),
    ];
    let mut bind: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(lid) = list_id {
        clauses.push("i.list_id = ?".to_string());
        bind.push(rusqlite::types::Value::Integer(lid));
    }
    match granularity.map(str::trim) {
        Some("work") => clauses.push("i.chapter_id IS NULL".to_string()),
        Some("chapter") => clauses.push("i.chapter_id IS NOT NULL".to_string()),
        _ => {}
    }
    if let Some(keyword) = q.map(str::trim).filter(|s| !s.is_empty()) {
        let pat = format!("%{}%", keyword.to_lowercase());
        clauses.push(
            "(LOWER(w.original_title) LIKE ? \
             OR LOWER(COALESCE(w.translated_title, '')) LIKE ? \
             OR LOWER(COALESCE(c.original_title, '')) LIKE ? \
             OR LOWER(COALESCE(c.translated_title, '')) LIKE ? \
             OR LOWER(COALESCE(cfld.original_title, '')) LIKE ? \
             OR LOWER(COALESCE(cfld.translated_title, '')) LIKE ? \
             OR LOWER(i.note) LIKE ?)"
                .to_string(),
        );
        for _ in 0..7 {
            bind.push(rusqlite::types::Value::Text(pat.clone()));
        }
    }

    let sql = format!(
        "SELECT i.id, i.list_id, l.name, l.color_key, l.icon_key,
                w.id,
                COALESCE(NULLIF(TRIM(w.translated_title), ''), w.original_title) AS work_title,
                MAX(w.updated_at, COALESCE(w.custom_cover_updated_at, 0)) AS work_cover_version, w.rel_path,
                i.chapter_id,
                CASE WHEN c.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(c.translated_title), ''), c.original_title) ELSE NULL END AS chapter_title,
                cfld.id AS folder_id,
                c.folder_rel_path,
                CASE WHEN cfld.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(cfld.translated_title), ''), cfld.original_title) ELSE NULL END AS folder_display_title,
                c.read_page, c.page_count, c.is_read,
                CASE WHEN c.id IS NOT NULL THEN MAX(c.updated_at, COALESCE(c.custom_cover_updated_at, 0)) ELSE NULL END AS chapter_cover_version,
                i.note, i.added_at
         FROM personal_list_items i
         JOIN personal_lists l ON l.id = i.list_id
         JOIN works w ON w.id = i.work_id
         LEFT JOIN chapters c ON c.id = i.chapter_id
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         WHERE {}
         ORDER BY i.added_at DESC, i.id DESC",
        clauses.join(" AND ")
    );

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt
        .query_map(rusqlite::params_from_iter(bind.iter()), |r| {
            Ok(PersonalListEntry {
                id: r.get(0)?,
                list_id: r.get(1)?,
                list_name: r.get(2)?,
                list_color_key: r.get(3)?,
                list_icon_key: r.get(4)?,
                work_id: r.get(5)?,
                work_title: r.get(6)?,
                work_cover_version: r.get(7)?,
                work_rel_path: r.get(8)?,
                chapter_id: r.get(9)?,
                chapter_title: r.get(10)?,
                folder_id: r.get(11)?,
                folder_rel_path: r.get(12)?,
                folder_display_title: r.get(13)?,
                folder_episode_total: None,
                chapter_read_page: r.get(14)?,
                chapter_page_count: r.get(15)?,
                chapter_is_read: r.get::<_, Option<i64>>(16)?.map(|v| v != 0),
                chapter_updated_at: r.get(17)?,
                note: r.get(18)?,
                added_at: r.get(19)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    // 批量回填涉及文件夹的总话数（单次 SQL，无 N+1）
    let folder_rels: HashSet<String> = rows
        .iter()
        .filter_map(|e| e.folder_rel_path.clone())
        .collect();
    if !folder_rels.is_empty() {
        let mut counts_by_folder: HashMap<String, i64> = HashMap::new();
        let mut cstmt = conn.prepare(
            "SELECT folder_rel_path, COUNT(1)
             FROM chapters
             WHERE deleted_at IS NULL AND folder_rel_path IS NOT NULL
             GROUP BY folder_rel_path",
        )?;
        for pair in cstmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .flatten()
        {
            counts_by_folder.insert(pair.0, pair.1);
        }
        for e in &mut rows {
            if let Some(ref frel) = e.folder_rel_path {
                e.folder_episode_total = counts_by_folder.get(frel).copied();
            }
        }
    }

    Ok(rows)
}

pub fn get_work_personal_list_ids(conn: &Connection, work_id: i64) -> CoreResult<(Vec<i64>, String)> {
    let mut stmt = conn.prepare(
        "SELECT i.list_id, i.note
         FROM personal_list_items i
         JOIN personal_lists l ON l.id = i.list_id
         WHERE i.work_id = ?1 AND i.chapter_key = 0
           AND i.deleted_at IS NULL AND l.deleted_at IS NULL
         ORDER BY l.sort_order ASC, l.id ASC",
    )?;
    let pairs: Vec<(i64, String)> = stmt
        .query_map([work_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let note = pairs
        .iter()
        .find(|(_, n)| !n.trim().is_empty())
        .map(|(_, n)| n.clone())
        .unwrap_or_default();
    Ok((pairs.into_iter().map(|(id, _)| id).collect(), note))
}

pub fn get_chapter_personal_list_ids(
    conn: &Connection,
    chapter_id: i64,
) -> CoreResult<(Vec<i64>, String)> {
    let mut stmt = conn.prepare(
        "SELECT i.list_id, i.note
         FROM personal_list_items i
         JOIN personal_lists l ON l.id = i.list_id
         WHERE i.chapter_key = ?1
           AND i.deleted_at IS NULL AND l.deleted_at IS NULL
         ORDER BY l.sort_order ASC, l.id ASC",
    )?;
    let pairs: Vec<(i64, String)> = stmt
        .query_map([chapter_id], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let note = pairs
        .iter()
        .find(|(_, n)| !n.trim().is_empty())
        .map(|(_, n)| n.clone())
        .unwrap_or_default();
    Ok((pairs.into_iter().map(|(id, _)| id).collect(), note))
}

/// 检查当前篇目或其所属作品是否已被加入任一活跃个人清单（供阅读器顶栏指示点使用）。
pub fn is_chapter_or_work_in_personal_lists(
    conn: &Connection,
    work_id: i64,
    chapter_id: i64,
) -> CoreResult<bool> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM personal_list_items i
             JOIN personal_lists l ON l.id = i.list_id
             WHERE i.deleted_at IS NULL
               AND l.deleted_at IS NULL
               AND ((i.work_id = ?1 AND i.chapter_key = 0) OR i.chapter_key = ?2)
             LIMIT 1",
            params![work_id, chapter_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

pub fn set_work_personal_lists(
    conn: &mut Connection,
    work_id: i64,
    list_ids: &[i64],
    note: Option<&str>,
) -> CoreResult<Vec<i64>> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM works WHERE id = ?1 AND deleted_at IS NULL",
            [work_id],
            |r| r.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到作品 id={work_id}")));
    }

    let now = now_unix_ms();
    let target_set: HashSet<i64> = list_ids.iter().copied().collect();
    let cleaned_note = note.map(|s| s.trim().to_string());

    let tx = conn.transaction()?;
    let current_ids: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT list_id FROM personal_list_items
             WHERE work_id = ?1 AND chapter_key = 0 AND deleted_at IS NULL",
        )?;
        let rows = stmt
            .query_map([work_id], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    for lid in current_ids {
        if !target_set.contains(&lid) {
            tx.execute(
                "UPDATE personal_list_items SET deleted_at = ?1, updated_at = ?1
                 WHERE list_id = ?2 AND work_id = ?3 AND chapter_key = 0 AND deleted_at IS NULL",
                params![now, lid, work_id],
            )?;
        }
    }

    for &lid in &target_set {
        let existing_note: Option<String> = tx
            .query_row(
                "SELECT note FROM personal_list_items
                 WHERE list_id = ?1 AND work_id = ?2 AND chapter_key = 0",
                params![lid, work_id],
                |r| r.get(0),
            )
            .optional()?;
        let final_note = cleaned_note
            .clone()
            .unwrap_or_else(|| existing_note.unwrap_or_default());
        tx.execute(
            "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
             SELECT id, ?2, NULL, 0, ?3, ?4, ?4, NULL FROM personal_lists WHERE id = ?1 AND deleted_at IS NULL
             ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                note = excluded.note,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![lid, work_id, final_note, now],
        )?;
    }

    tx.commit()?;
    Ok(get_work_personal_list_ids(conn, work_id)?.0)
}

pub fn set_chapter_personal_lists(
    conn: &mut Connection,
    chapter_id: i64,
    list_ids: &[i64],
    note: Option<&str>,
) -> CoreResult<Vec<i64>> {
    let work_id: i64 = conn
        .query_row(
            "SELECT work_id FROM chapters WHERE id = ?1 AND deleted_at IS NULL",
            [chapter_id],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| CoreError::NotFound(format!("未找到篇目 id={chapter_id}")))?;

    let now = now_unix_ms();
    let target_set: HashSet<i64> = list_ids.iter().copied().collect();
    let cleaned_note = note.map(|s| s.trim().to_string());

    let tx = conn.transaction()?;
    let current_ids: Vec<i64> = {
        let mut stmt = tx.prepare(
            "SELECT list_id FROM personal_list_items
             WHERE chapter_key = ?1 AND deleted_at IS NULL",
        )?;
        let rows = stmt
            .query_map([chapter_id], |r| r.get::<_, i64>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    for lid in current_ids {
        if !target_set.contains(&lid) {
            tx.execute(
                "UPDATE personal_list_items SET deleted_at = ?1, updated_at = ?1
                 WHERE list_id = ?2 AND chapter_key = ?3 AND deleted_at IS NULL",
                params![now, lid, chapter_id],
            )?;
            sync_default_marks_to_chapter_flag(&tx, lid, chapter_id, work_id, false, now)?;
        }
    }

    for &lid in &target_set {
        let existing_note: Option<String> = tx
            .query_row(
                "SELECT note FROM personal_list_items
                 WHERE list_id = ?1 AND work_id = ?2 AND chapter_key = ?3",
                params![lid, work_id, chapter_id],
                |r| r.get(0),
            )
            .optional()?;
        let final_note = cleaned_note
            .clone()
            .unwrap_or_else(|| existing_note.unwrap_or_default());
        tx.execute(
            "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
             SELECT id, ?2, ?3, ?3, ?4, ?5, ?5, NULL FROM personal_lists WHERE id = ?1 AND deleted_at IS NULL
             ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                chapter_id = excluded.chapter_id,
                note = excluded.note,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![lid, work_id, chapter_id, final_note, now],
        )?;
        sync_default_marks_to_chapter_flag(&tx, lid, chapter_id, work_id, true, now)?;
    }

    tx.commit()?;
    Ok(get_chapter_personal_list_ids(conn, chapter_id)?.0)
}

pub fn update_personal_list_item_note(
    conn: &Connection,
    item_id: i64,
    note: &str,
) -> CoreResult<()> {
    let now = now_unix_ms();
    let affected = conn.execute(
        "UPDATE personal_list_items SET note = ?1, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
        params![note.trim(), now, item_id],
    )?;
    if affected == 0 {
        return Err(CoreError::NotFound(format!("未找到清单条目 id={item_id}")));
    }
    Ok(())
}

pub fn remove_personal_list_items(conn: &mut Connection, item_ids: &[i64]) -> CoreResult<usize> {
    if item_ids.is_empty() {
        return Ok(0);
    }
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut removed = 0usize;
    for &item_id in item_ids {
        let meta: Option<(i64, i64, Option<i64>)> = tx
            .query_row(
                "SELECT list_id, work_id, chapter_id FROM personal_list_items WHERE id = ?1 AND deleted_at IS NULL",
                [item_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((lid, wid, cid_opt)) = meta {
            tx.execute(
                "UPDATE personal_list_items SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, item_id],
            )?;
            if let Some(cid) = cid_opt {
                sync_default_marks_to_chapter_flag(&tx, lid, cid, wid, false, now)?;
            }
            removed += 1;
        }
    }
    tx.commit()?;
    Ok(removed)
}

/// 单事务恢复被软删除的个人清单条目（保留原备注、原添加时间并重同步默认「标记」清单）。
pub fn restore_personal_list_items(conn: &mut Connection, item_ids: &[i64]) -> CoreResult<usize> {
    if item_ids.is_empty() {
        return Ok(0);
    }
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut restored = 0usize;
    for &item_id in item_ids {
        let meta: Option<(i64, i64, Option<i64>)> = tx
            .query_row(
                "SELECT list_id, work_id, chapter_id
                 FROM personal_list_items
                 WHERE id = ?1 AND deleted_at IS NOT NULL",
                [item_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((lid, wid, cid_opt)) = meta {
            tx.execute(
                "UPDATE personal_list_items SET deleted_at = NULL, updated_at = ?1 WHERE id = ?2",
                params![now, item_id],
            )?;
            if let Some(cid) = cid_opt {
                sync_default_marks_to_chapter_flag(&tx, lid, cid, wid, true, now)?;
            }
            restored += 1;
        }
    }
    tx.commit()?;
    Ok(restored)
}

pub fn move_personal_list_items(
    conn: &mut Connection,
    item_ids: &[i64],
    target_list_id: i64,
) -> CoreResult<usize> {
    if item_ids.is_empty() {
        return Ok(0);
    }
    let target_exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM personal_lists WHERE id = ?1 AND deleted_at IS NULL",
            [target_list_id],
            |r| r.get(0),
        )
        .optional()?;
    if target_exists.is_none() {
        return Err(CoreError::NotFound(format!("未找到目标清单 id={target_list_id}")));
    }

    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut moved = 0usize;
    for &item_id in item_ids {
        let row: Option<(i64, i64, Option<i64>, i64, String, i64)> = tx
            .query_row(
                "SELECT list_id, work_id, chapter_id, chapter_key, note, added_at
                 FROM personal_list_items
                 WHERE id = ?1 AND deleted_at IS NULL",
                [item_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((src_list_id, wid, cid_opt, ckey, note, added_at)) = row else {
            continue;
        };
        if src_list_id == target_list_id {
            continue;
        }
        tx.execute(
            "INSERT INTO personal_list_items (list_id, work_id, chapter_id, chapter_key, note, added_at, updated_at, deleted_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)
             ON CONFLICT(list_id, work_id, chapter_key) DO UPDATE SET
                chapter_id = excluded.chapter_id,
                note = CASE WHEN TRIM(excluded.note) != '' THEN excluded.note ELSE personal_list_items.note END,
                updated_at = excluded.updated_at,
                deleted_at = NULL",
            params![target_list_id, wid, cid_opt, ckey, note, added_at, now],
        )?;
        tx.execute(
            "UPDATE personal_list_items SET deleted_at = ?1, updated_at = ?1 WHERE id = ?2",
            params![now, item_id],
        )?;
        if let Some(cid) = cid_opt {
            sync_default_marks_to_chapter_flag(&tx, src_list_id, cid, wid, false, now)?;
            sync_default_marks_to_chapter_flag(&tx, target_list_id, cid, wid, true, now)?;
        }
        moved += 1;
    }
    tx.commit()?;
    Ok(moved)
}

pub fn list_good_doujin_chapters(conn: &Connection, q: Option<&str>) -> CoreResult<Vec<ChapterItem>> {
    let mut ids_sql = String::from(
        "SELECT c.id
         FROM good_doujins gd
         JOIN chapters c ON c.id = gd.chapter_id AND c.deleted_at IS NULL
         JOIN works w ON w.id = c.work_id AND w.deleted_at IS NULL AND w.hidden_at IS NULL
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         WHERE gd.deleted_at IS NULL",
    );
    let mut bind: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(kw) = q.map(str::trim).filter(|s| !s.is_empty()) {
        let pat = format!("%{}%", kw.to_lowercase());
        ids_sql.push_str(
            " AND (LOWER(w.original_title) LIKE ? OR LOWER(COALESCE(w.translated_title, '')) LIKE ? \
              OR LOWER(c.original_title) LIKE ? OR LOWER(COALESCE(c.translated_title, '')) LIKE ? \
              OR LOWER(COALESCE(cfld.original_title, '')) LIKE ? OR LOWER(COALESCE(cfld.translated_title, '')) LIKE ?)",
        );
        for _ in 0..6 {
            bind.push(rusqlite::types::Value::Text(pat.clone()));
        }
    }
    ids_sql.push_str(" ORDER BY gd.marked_at DESC, c.id DESC");
    let mut stmt = conn.prepare(&ids_sql)?;
    let ids: Vec<i64> = stmt
        .query_map(rusqlite::params_from_iter(bind.iter()), |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut items = Vec::with_capacity(ids.len());
    for id in ids {
        if let Ok(ch) = get_chapter_item(conn, id) {
            items.push(ch);
        }
    }
    Ok(items)
}

pub fn list_read_review_chapters(
    conn: &Connection,
    q: Option<&str>,
    limit: usize,
) -> CoreResult<Vec<ChapterItem>> {
    let mut ids_sql = String::from(
        "SELECT c.id
         FROM chapters c
         JOIN works w ON w.id = c.work_id AND w.deleted_at IS NULL AND w.hidden_at IS NULL
         LEFT JOIN chapter_folders cfld
           ON cfld.work_id = c.work_id AND cfld.rel_path = c.folder_rel_path AND cfld.deleted_at IS NULL
         WHERE c.deleted_at IS NULL AND c.is_read = 1",
    );
    let mut bind: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(kw) = q.map(str::trim).filter(|s| !s.is_empty()) {
        let pat = format!("%{}%", kw.to_lowercase());
        ids_sql.push_str(
            " AND (LOWER(w.original_title) LIKE ? OR LOWER(COALESCE(w.translated_title, '')) LIKE ? \
              OR LOWER(c.original_title) LIKE ? OR LOWER(COALESCE(c.translated_title, '')) LIKE ? \
              OR LOWER(COALESCE(cfld.original_title, '')) LIKE ? OR LOWER(COALESCE(cfld.translated_title, '')) LIKE ?)",
        );
        for _ in 0..6 {
            bind.push(rusqlite::types::Value::Text(pat.clone()));
        }
    }
    ids_sql.push_str(" ORDER BY COALESCE(c.marked_read_at, c.last_read_at, c.updated_at) DESC, c.id DESC LIMIT ?");
    bind.push(rusqlite::types::Value::Integer(limit.min(500) as i64));

    let mut stmt = conn.prepare(&ids_sql)?;
    let ids: Vec<i64> = stmt
        .query_map(rusqlite::params_from_iter(bind.iter()), |r| r.get(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut items = Vec::with_capacity(ids.len());
    for id in ids {
        if let Ok(ch) = get_chapter_item(conn, id) {
            items.push(ch);
        }
    }
    Ok(items)
}

// ============================================================
// 统一历史记录（本地库 + 永久账本）、隐藏墓碑与阅读统计概览
// ============================================================

pub fn record_local_reading_duration(
    conn: &Connection,
    chapter_id: i64,
    delta_ms: i64,
) -> CoreResult<()> {
    record_local_reading_duration_with_options(conn, chapter_id, delta_ms, true)
}

/// 记录本机篇目会话阅读时长；
/// - `touch_history == true`：伴随真实翻页/完结事件，同步刷新 `reading_ledger.read_at` 与可见态；
/// - `touch_history == false`：用于 `duration_only` 或 `stale_rejected`（仅落盘时长，绝不刷新 `read_at` 或复活已隐藏历史）。
pub fn record_local_reading_duration_with_options(
    conn: &Connection,
    chapter_id: i64,
    delta_ms: i64,
    touch_history: bool,
) -> CoreResult<()> {
    // 过滤极短噪音或异常挂机时长（单次上报上限 4 小时）
    let clamped = delta_ms.clamp(0, 4 * 60 * 60 * 1000);
    if clamped < 1_000 {
        return Ok(());
    }
    let now = now_unix_ms();
    let cfg = load_relay_config(conn)?;
    let client_id = cfg.client_id;
    conn.execute(
        "INSERT INTO reading_duration_buckets (chapter_id, client_id, duration_ms, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(chapter_id, client_id) DO UPDATE SET
            duration_ms = duration_ms + excluded.duration_ms,
            updated_at = MAX(updated_at, excluded.updated_at)",
        params![chapter_id, client_id, clamped, now],
    )?;

    // 若 reading_ledger 中已有该本地篇目的永久记录，按本次会话增量 clamped 累加（幂等同步至手机），
    // 绝不对 reading_duration_buckets 中多个 mihon-* 累计桶做 SUM 造成 2x/6x 膨胀。
    if let Some(rel) = conn
        .query_row(
            "SELECT rel_path FROM chapters WHERE id = ?1",
            [chapter_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        let bucket_floor: i64 = conn.query_row(
            "SELECT MAX(
                COALESCE(MAX(CASE WHEN LOWER(client_id) LIKE 'mihon-%' THEN duration_ms END), 0),
                COALESCE(SUM(CASE WHEN LOWER(client_id) NOT LIKE 'mihon-%' THEN duration_ms END), 0)
             )
             FROM reading_duration_buckets
             WHERE chapter_id = ?1",
            [chapter_id],
            |r| r.get(0),
        )?;
        let norm_rel = normalize_rel_path(&rel);
        if touch_history {
            conn.execute(
                "UPDATE reading_ledger
                 SET read_duration = MAX(read_duration + ?1, ?2),
                     read_at = MAX(read_at, ?3),
                     has_read_activity = 1,
                     hidden = 0,
                     visibility_updated_at = MAX(visibility_updated_at, ?3),
                     updated_at = MAX(updated_at, ?3)
                 WHERE source_id = 0 AND LOWER(chapter_url) = LOWER(?4)",
                params![clamped, bucket_floor, now, norm_rel],
            )?;
        } else {
            conn.execute(
                "UPDATE reading_ledger
                 SET read_duration = MAX(read_duration + ?1, ?2),
                     updated_at = MAX(updated_at, ?3)
                 WHERE source_id = 0 AND LOWER(chapter_url) = LOWER(?4)",
                params![clamped, bucket_floor, now, norm_rel],
            )?;
        }
    }

    Ok(())
}

/// 以 O(N) 线性扫描加载所有本地有效篇目的去重累计阅读时长（毫秒）：
/// 1) 同一篇目的所有 `mihon-*` 累计桶取 MAX，避免多端导出/导入叠加翻倍；
/// 2) 非 `mihon-*` 的 PC 独立会话桶求和；
/// 3) 再与 `reading_ledger(source_id=0)` 取 MAX，不走未建索引的相关子查询，避免 O(N×M) 慢查询卡死历史页。
pub fn load_effective_local_durations(conn: &Connection) -> CoreResult<HashMap<i64, i64>> {
    let mut rel_to_cid: HashMap<String, i64> = HashMap::new();
    let mut active_cids: HashSet<i64> = HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT id, rel_path FROM chapters WHERE deleted_at IS NULL")?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?
            .flatten()
        {
            active_cids.insert(row.0);
            rel_to_cid.insert(normalize_rel_path(&row.1).to_lowercase(), row.0);
        }
    }

    let mut dur_by_cid: HashMap<i64, i64> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT chapter_id,
                    MAX(
                        COALESCE(MAX(CASE WHEN LOWER(client_id) LIKE 'mihon-%' THEN duration_ms END), 0),
                        COALESCE(SUM(CASE WHEN LOWER(client_id) NOT LIKE 'mihon-%' THEN duration_ms END), 0)
                    )
             FROM reading_duration_buckets
             GROUP BY chapter_id",
        )?;
        for (cid, dur) in stmt
            .query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
            .flatten()
        {
            if dur > 0 && active_cids.contains(&cid) {
                dur_by_cid.insert(cid, dur);
            }
        }
    }

    {
        let mut stmt = conn.prepare(
            "SELECT chapter_url, read_duration
             FROM reading_ledger
             WHERE source_id = 0 AND read_duration > 0",
        )?;
        for (url, dur) in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .flatten()
        {
            if let Some(&cid) = rel_to_cid.get(&normalize_rel_path(&url).to_lowercase()) {
                let entry = dur_by_cid.entry(cid).or_insert(0);
                if dur > *entry {
                    *entry = dur;
                }
            }
        }
    }

    Ok(dur_by_cid)
}

pub fn get_reading_overview(conn: &Connection) -> CoreResult<ReadingOverview> {
    // 1) 本机书库维度统计（严格与 list_works 同源：仅 is_read=1 或 read_page>=2 计为在读/已开读，
    //    绝不把仅打开未翻页的 read_page=0 && last_read_at>0 计入在读作品数）
    let (local_read_works, local_completed_works, local_read_chapters): (i64, i64, i64) =
        conn.query_row(
            "WITH per_work AS (
                SELECT w.id,
                       COUNT(c.id) AS total_cnt,
                       SUM(CASE WHEN c.is_read = 1 THEN 1 ELSE 0 END) AS read_cnt,
                       SUM(CASE WHEN c.is_read = 1 OR c.read_page >= 2 THEN 1 ELSE 0 END) AS active_cnt
                FROM works w
                JOIN chapters c ON c.work_id = w.id AND c.deleted_at IS NULL
                WHERE w.deleted_at IS NULL AND w.hidden_at IS NULL
                GROUP BY w.id
             )
             SELECT
                COALESCE(SUM(CASE WHEN active_cnt > 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN total_cnt > 0 AND read_cnt = total_cnt THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(read_cnt), 0)
             FROM per_work",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;

    let local_durations = load_effective_local_durations(conn)?;
    let local_duration_ms: i64 = local_durations.values().copied().sum();

    // 2) 累加永久账本中「仅存在手机/线上源（本机从未存在过本地章节）」的记录：
    //    同时排除活跃本地章节与已软删本地章节（deleted_at IS NOT NULL），避免文件重整/删除后的旧路径账本被误算为「来自手机」虚增时长。
    let mut local_known_rels_lower: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT rel_path FROM chapters")?;
        for rel in stmt.query_map([], |r| r.get::<_, String>(0))?.flatten() {
            local_known_rels_lower.insert(normalize_rel_path(&rel).to_lowercase());
        }
    }

    let mut extra_work_stats: HashMap<String, (i64, i64, i64)> = HashMap::new(); // (known, completed, active)
    let mut extra_read_chapters = 0i64;
    let mut extra_duration_ms = 0i64;
    {
        let mut stmt = conn.prepare(
            "SELECT work_key, source_id, chapter_url, read_duration, has_read_activity, completed
             FROM reading_ledger",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)? != 0,
                r.get::<_, i64>(5)? != 0,
            ))
        })?;
        for row in rows.flatten() {
            let (work_key, source_id, chapter_url, dur, has_act, completed) = row;
            if source_id == 0
                && local_known_rels_lower.contains(&normalize_rel_path(&chapter_url).to_lowercase())
            {
                continue;
            }
            extra_duration_ms += dur.max(0);
            if completed {
                extra_read_chapters += 1;
            }
            let entry = extra_work_stats.entry(work_key).or_insert((0, 0, 0));
            entry.0 += 1;
            if completed {
                entry.1 += 1;
            }
            if has_act || completed {
                entry.2 += 1;
            }
        }
    }

    let extra_read_works = extra_work_stats.values().filter(|(_, _, a)| *a > 0).count() as i64;
    let extra_completed_works = extra_work_stats
        .values()
        .filter(|(k, c, _)| *k > 0 && *c == *k)
        .count() as i64;

    Ok(ReadingOverview {
        read_work_count: local_read_works + extra_read_works,
        completed_work_count: local_completed_works + extra_completed_works,
        read_chapter_count: local_read_chapters + extra_read_chapters,
        total_read_duration_ms: local_duration_ms + extra_duration_ms,
    })
}

pub fn list_unified_history(
    conn: &Connection,
    q: Option<&str>,
    limit: usize,
) -> CoreResult<UnifiedHistoryResponse> {
    list_unified_history_grouped(conn, q, limit, Some("work"))
}

/// 查询统一阅读历史：
/// - `group_by = Some("work")`（默认，严格对齐手机端 `historyView.sq`）：每部作品/作者只保留最近读过的 1 条，并附带该作品可见历史条数与跨篇总时长；
/// - `group_by = Some("chapter")`：按篇目逐条展开，方便追溯同一作者看过的每一篇。
pub fn list_unified_history_grouped(
    conn: &Connection,
    q: Option<&str>,
    limit: usize,
    group_by: Option<&str>,
) -> CoreResult<UnifiedHistoryResponse> {
    let keyword = q.map(str::trim).filter(|s| !s.is_empty()).map(|s| s.to_lowercase());
    let limit_clamped = limit.clamp(1, 500);
    let by_work = !matches!(
        group_by.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("chapter")
    );

    // 预加载每章跨设备总阅读时长（O(N) 线性扫描 + mihon-* 累计桶 MAX 去重）
    let dur_by_chapter = load_effective_local_durations(conn)?;

    // 1) 查询所有本地活跃且可见的历史记录（线性扫描，不使用相关子查询，确保大库百毫秒内返回）
    let mut local_ids_stmt = conn.prepare(
        "SELECT c.id,
                c.work_id,
                MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) AS effective_at
         FROM chapters c
         JOIN works w ON w.id = c.work_id
         WHERE c.deleted_at IS NULL AND w.deleted_at IS NULL AND w.hidden_at IS NULL
           AND MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) > 0
           AND (c.history_hidden_at IS NULL
                OR MAX(COALESCE(c.last_opened_at, 0), COALESCE(c.last_read_at, 0)) > c.history_hidden_at)
         ORDER BY effective_at DESC, c.id DESC",
    )?;
    let local_all_visible: Vec<(i64, i64, i64)> = local_ids_stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<Result<Vec<_>, _>>()?;

    // 同时包含活跃与已软删的本机章节路径（大小写无关），避免已软删/重整的本地旧路径账本被伪装成「来自手机」条目
    let mut local_known_rels_lower: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare("SELECT rel_path FROM chapters")?;
        for rel in stmt.query_map([], |r| r.get::<_, String>(0))?.flatten() {
            local_known_rels_lower.insert(normalize_rel_path(&rel).to_lowercase());
        }
    }

    let mut entries: Vec<UnifiedHistoryEntry> = Vec::new();
    if by_work {
        // 按 work_id 聚合：因查询已按 effective_at DESC 排序，首次遇到的即该作品最新一篇
        let mut work_order: Vec<i64> = Vec::new();
        let mut work_best: HashMap<i64, (i64, i64, usize, i64)> = HashMap::new(); // (latest_cid, latest_at, count, total_dur)
        for (cid, wid, eff_at) in local_all_visible {
            let dur = dur_by_chapter.get(&cid).copied().unwrap_or(0);
            match work_best.get_mut(&wid) {
                Some(agg) => {
                    agg.2 += 1;
                    agg.3 += dur;
                }
                None => {
                    work_order.push(wid);
                    work_best.insert(wid, (cid, eff_at, 1, dur));
                }
            }
        }
        for wid in work_order {
            if entries.len() >= limit_clamped * 2 && keyword.is_none() {
                break;
            }
            let Some(&(cid, eff_at, cnt, total_dur)) = work_best.get(&wid) else {
                continue;
            };
            let Ok(ch) = get_chapter_item(conn, cid) else {
                continue;
            };
            let display_ch_title = match ch.folder_display_title.as_deref() {
                Some(ft) if !ft.trim().is_empty() => format!("{} · {}", ft.trim(), ch.display_title),
                _ => ch.display_title.clone(),
            };
            if let Some(ref kw) = keyword {
                let hit = display_ch_title.to_lowercase().contains(kw)
                    || ch.work_title.to_lowercase().contains(kw)
                    || ch.original_title.to_lowercase().contains(kw);
                if !hit {
                    continue;
                }
            }
            entries.push(UnifiedHistoryEntry {
                entry_key: format!("local-work:{wid}"),
                source_kind: "local".to_string(),
                work_title: ch.work_title.clone(),
                chapter_title: display_ch_title,
                source_id: 0,
                read_at: eff_at,
                read_duration_ms: total_dur,
                is_read: ch.is_read,
                work_id: Some(wid),
                work_history_count: Some(cnt),
                chapter: Some(ch),
                record_key: None,
            });
        }
    } else {
        for (cid, wid, eff_at) in local_all_visible {
            if entries.len() >= limit_clamped * 2 && keyword.is_none() {
                break;
            }
            let Ok(ch) = get_chapter_item(conn, cid) else {
                continue;
            };
            let display_ch_title = match ch.folder_display_title.as_deref() {
                Some(ft) if !ft.trim().is_empty() => format!("{} · {}", ft.trim(), ch.display_title),
                _ => ch.display_title.clone(),
            };
            if let Some(ref kw) = keyword {
                let hit = display_ch_title.to_lowercase().contains(kw)
                    || ch.work_title.to_lowercase().contains(kw)
                    || ch.original_title.to_lowercase().contains(kw);
                if !hit {
                    continue;
                }
            }
            let dur = dur_by_chapter.get(&cid).copied().unwrap_or(0);
            entries.push(UnifiedHistoryEntry {
                entry_key: format!("local:{cid}"),
                source_kind: "local".to_string(),
                work_title: ch.work_title.clone(),
                chapter_title: display_ch_title,
                source_id: 0,
                read_at: eff_at,
                read_duration_ms: dur,
                is_read: ch.is_read,
                work_id: Some(wid),
                work_history_count: None,
                chapter: Some(ch),
                record_key: None,
            });
        }
    }

    // 2) 融合永久账本中「仅在手机/线上源存在」且未隐藏的历史记录
    let mut ledger_stmt = conn.prepare(
        "SELECT record_key, work_key, source_id, manga_title, chapter_url, chapter_name,
                read_at, read_duration, completed
         FROM reading_ledger
         WHERE hidden = 0 AND read_at > 0
         ORDER BY read_at DESC",
    )?;
    let ledger_rows = ledger_stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)? != 0,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    if by_work {
        let mut seen_work_keys: HashMap<String, usize> = HashMap::new();
        for (rec_key, work_key, source_id, manga_title, chapter_url, chapter_name, read_at, dur, completed) in
            ledger_rows
        {
            if source_id == 0
                && local_known_rels_lower.contains(&normalize_rel_path(&chapter_url).to_lowercase())
            {
                continue;
            }
            if let Some(&idx) = seen_work_keys.get(&work_key) {
                if let Some(existing) = entries.get_mut(idx) {
                    existing.read_duration_ms += dur.max(0);
                    existing.work_history_count = Some(existing.work_history_count.unwrap_or(1) + 1);
                }
                continue;
            }
            if let Some(ref kw) = keyword {
                let hit = manga_title.to_lowercase().contains(kw)
                    || chapter_name.to_lowercase().contains(kw);
                if !hit {
                    continue;
                }
            }
            let idx = entries.len();
            seen_work_keys.insert(work_key, idx);
            entries.push(UnifiedHistoryEntry {
                entry_key: format!("ledger:{rec_key}"),
                source_kind: "remote_ledger".to_string(),
                chapter: None,
                record_key: Some(rec_key),
                work_title: manga_title,
                chapter_title: chapter_name,
                source_id,
                read_at,
                read_duration_ms: dur.max(0),
                is_read: completed,
                work_id: None,
                work_history_count: Some(1),
            });
        }
    } else {
        for (rec_key, _work_key, source_id, manga_title, chapter_url, chapter_name, read_at, dur, completed) in
            ledger_rows
        {
            if source_id == 0
                && local_known_rels_lower.contains(&normalize_rel_path(&chapter_url).to_lowercase())
            {
                continue;
            }
            if let Some(ref kw) = keyword {
                let hit = manga_title.to_lowercase().contains(kw)
                    || chapter_name.to_lowercase().contains(kw);
                if !hit {
                    continue;
                }
            }
            entries.push(UnifiedHistoryEntry {
                entry_key: format!("ledger:{rec_key}"),
                source_kind: "remote_ledger".to_string(),
                chapter: None,
                record_key: Some(rec_key),
                work_title: manga_title,
                chapter_title: chapter_name,
                source_id,
                read_at,
                read_duration_ms: dur.max(0),
                is_read: completed,
                work_id: None,
                work_history_count: None,
            });
        }
    }

    entries.sort_by_key(|a| std::cmp::Reverse(a.read_at));
    entries.truncate(limit_clamped);

    let overview = get_reading_overview(conn)?;
    Ok(UnifiedHistoryResponse {
        items: entries,
        overview,
    })
}

pub fn hide_history_entries(
    conn: &mut Connection,
    chapter_ids: &[i64],
    ledger_keys: &[String],
) -> CoreResult<usize> {
    let (count, _) = hide_history_entries_extended(conn, chapter_ids, &[], ledger_keys)?;
    Ok(count)
}

/// 隐藏指定篇目、作品下全部可见历史或远端账本记录，返回 `(隐藏条数, 实际被隐藏的本地 chapter_ids)` 以支持精确撤销。
pub fn hide_history_entries_extended(
    conn: &mut Connection,
    chapter_ids: &[i64],
    work_ids: &[i64],
    ledger_keys: &[String],
) -> CoreResult<(usize, Vec<i64>)> {
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut count = 0usize;
    let mut all_cids: Vec<i64> = chapter_ids.to_vec();

    if !work_ids.is_empty() {
        let mut seen: HashSet<i64> = all_cids.iter().copied().collect();
        for &wid in work_ids {
            let mut stmt = tx.prepare(
                "SELECT id FROM chapters
                 WHERE work_id = ?1 AND deleted_at IS NULL
                   AND MAX(COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0)) > 0
                   AND (history_hidden_at IS NULL
                        OR MAX(COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0)) > history_hidden_at)",
            )?;
            let ids: Vec<i64> = stmt
                .query_map([wid], |r| r.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for cid in ids {
                if seen.insert(cid) {
                    all_cids.push(cid);
                }
            }
        }
    }

    let mut hidden_cids: Vec<i64> = Vec::new();
    for cid in all_cids {
        let rel: Option<String> = tx
            .query_row("SELECT rel_path FROM chapters WHERE id = ?1", [cid], |r| r.get(0))
            .optional()?;
        let affected = tx.execute(
            "UPDATE chapters
             SET history_hidden_at = MAX(?1, COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0)),
                 history_visibility_updated_at = MAX(?1, COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0), history_visibility_updated_at),
                 updated_at = MAX(updated_at, ?1)
             WHERE id = ?2",
            params![now, cid],
        )?;
        if affected > 0 {
            count += 1;
            hidden_cids.push(cid);
            if let Some(r) = rel {
                let norm = normalize_rel_path(&r);
                tx.execute(
                    "UPDATE reading_ledger
                     SET hidden = 1, visibility_updated_at = ?1, updated_at = MAX(updated_at, ?1)
                     WHERE source_id = 0 AND chapter_url = ?2",
                    params![now, norm],
                )?;
            }
        }
    }

    for key in ledger_keys {
        let affected = tx.execute(
            "UPDATE reading_ledger
             SET hidden = 1, visibility_updated_at = ?1, updated_at = MAX(updated_at, ?1)
             WHERE record_key = ?2",
            params![now, key],
        )?;
        count += affected;
    }

    tx.commit()?;
    Ok((count, hidden_cids))
}

/// 撤销历史移除：将指定篇目与账本记录恢复为历史可见状态。
pub fn unhide_history_entries(
    conn: &mut Connection,
    chapter_ids: &[i64],
    ledger_keys: &[String],
) -> CoreResult<usize> {
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let mut count = 0usize;

    for &cid in chapter_ids {
        let rel: Option<String> = tx
            .query_row("SELECT rel_path FROM chapters WHERE id = ?1", [cid], |r| r.get(0))
            .optional()?;
        let affected = tx.execute(
            "UPDATE chapters
             SET history_hidden_at = NULL,
                 history_visibility_updated_at = ?1,
                 updated_at = MAX(updated_at, ?1)
             WHERE id = ?2",
            params![now, cid],
        )?;
        if affected > 0 {
            count += 1;
            if let Some(r) = rel {
                let norm = normalize_rel_path(&r);
                tx.execute(
                    "UPDATE reading_ledger
                     SET hidden = 0, visibility_updated_at = ?1, updated_at = MAX(updated_at, ?1)
                     WHERE source_id = 0 AND chapter_url = ?2",
                    params![now, norm],
                )?;
            }
        }
    }

    for key in ledger_keys {
        let affected = tx.execute(
            "UPDATE reading_ledger
             SET hidden = 0, visibility_updated_at = ?1, updated_at = MAX(updated_at, ?1)
             WHERE record_key = ?2",
            params![now, key],
        )?;
        count += affected;
    }

    tx.commit()?;
    Ok(count)
}

pub fn clear_all_history(conn: &mut Connection) -> CoreResult<usize> {
    let now = now_unix_ms();
    let tx = conn.transaction()?;
    let c1 = tx.execute(
        "UPDATE chapters
         SET history_hidden_at = ?1,
             history_visibility_updated_at = ?1,
             updated_at = MAX(updated_at, ?1)
         WHERE MAX(COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0)) > 0
           AND (history_hidden_at IS NULL
                OR MAX(COALESCE(last_opened_at, 0), COALESCE(last_read_at, 0)) > history_hidden_at)",
        [now],
    )?;
    let c2 = tx.execute(
        "UPDATE reading_ledger
         SET hidden = 1, visibility_updated_at = ?1, updated_at = MAX(updated_at, ?1)
         WHERE hidden = 0",
        [now],
    )?;
    tx.commit()?;
    Ok(c1 + c2)
}

#[cfg(test)]
mod undo_restore_tests {
    use super::*;
    use crate::db::{
        queries::{self, ChapterSnapshotEntry, RestoreChaptersSnapshotRequest},
        Database,
    };

    #[test]
    fn undo_restore_chapters_list_items_and_history_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("undo_test.db");
        let db = Database::open(&db_path).unwrap();
        let mut conn = db.get_conn().unwrap();
        let now = now_unix_ms();

        // 1. 建立最小书库根、作品与篇目（中途在读 7/20 页 + 珍藏）
        conn.execute(
            "INSERT INTO library_roots (id, name, path, created_at, updated_at) VALUES (1, 'R', 'D:/R', ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO works (id, sync_uid, root_id, rel_path, original_title, is_single_chapter, created_at, updated_at)
             VALUES (10, 'w-10', 1, 'AuthorA', 'AuthorA', 0, ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chapters (id, sync_uid, work_id, rel_path, original_title, source_type, page_count, read_page, is_read, last_read_at, last_opened_at, created_at, updated_at)
             VALUES (100, 'c-100', 10, 'AuthorA/ep1.cbz', 'ep1', 'zip', 20, 7, 0, ?1, ?1, ?1, ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO good_doujins (chapter_id, work_id, marked_at, updated_at, deleted_at)
             VALUES (100, 10, ?1, ?1, NULL)",
            [now],
        )
        .unwrap();

        // 模拟误标为已读 + 移出珍藏，再用 restore_chapters_snapshot 精准回滚
        queries::update_chapter_progress(&conn, 100, 19, Some(true), Some(true), None).unwrap();
        conn.execute(
            "UPDATE good_doujins SET deleted_at = ?1 WHERE chapter_id = 100",
            [now + 10],
        )
        .unwrap();

        let resp = queries::restore_chapters_snapshot(
            &mut conn,
            &RestoreChaptersSnapshotRequest {
                items: vec![ChapterSnapshotEntry {
                    chapter_id: 100,
                    restore_read_state: true,
                    is_read: Some(false),
                    read_page: Some(7),
                    marked_read_at: None,
                    last_read_at: Some(now),
                    is_good_doujin: Some(true),
                }],
            },
        )
        .unwrap();
        assert_eq!(resp.affected, 1);

        let (read_page, is_read): (i64, i64) = conn
            .query_row(
                "SELECT read_page, is_read FROM chapters WHERE id = 100",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(read_page, 7);
        assert_eq!(is_read, 0);
        let good_deleted: Option<i64> = conn
            .query_row(
                "SELECT deleted_at FROM good_doujins WHERE chapter_id = 100",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(good_deleted.is_none());

        // 2. 个人清单移出 -> restore_personal_list_items 无损恢复（含备注）
        let list = create_personal_list(&conn, "待看", Some("amber"), Some("bookmark")).unwrap();
        set_chapter_personal_lists(&mut conn, 100, &[list.id], Some("必重温")).unwrap();
        let items = list_personal_list_items(&conn, Some(list.id), None, Some("all")).unwrap();
        assert_eq!(items.len(), 1);
        let item_id = items[0].id;

        assert_eq!(remove_personal_list_items(&mut conn, &[item_id]).unwrap(), 1);
        assert!(list_personal_list_items(&conn, Some(list.id), None, Some("all"))
            .unwrap()
            .is_empty());

        assert_eq!(restore_personal_list_items(&mut conn, &[item_id]).unwrap(), 1);
        let restored = list_personal_list_items(&conn, Some(list.id), None, Some("all")).unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].note, "必重温");

        // 3. 历史移除 -> unhide_history_entries 恢复可见
        assert_eq!(hide_history_entries(&mut conn, &[100], &[]).unwrap(), 1);
        let hidden_at: Option<i64> = conn
            .query_row(
                "SELECT history_hidden_at FROM chapters WHERE id = 100",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(hidden_at.is_some());

        assert_eq!(unhide_history_entries(&mut conn, &[100], &[]).unwrap(), 1);
        let restored_hidden: Option<i64> = conn
            .query_row(
                "SELECT history_hidden_at FROM chapters WHERE id = 100",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(restored_hidden.is_none());
    }
}
