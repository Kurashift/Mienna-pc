use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{
    extract::{Path, Query, State},
    Json,
};
use serde::{Deserialize, Serialize};

use crate::{
    error::{CoreError, CoreResult},
    library_ops::{
        self, AbsorbChaptersToFolderRequest, CreateFolderFromChaptersRequest, DuplicateGroup,
        EjectChaptersFromFolderRequest, FolderDragOpResponse, ImportPathsRequest,
        ImportPathsResponse, MergeDuplicatesRequest, MergeDuplicatesResponse, MoveChaptersRequest,
        MoveChaptersResponse, MoveFolderRequest, OpJournalEntry, PackCbzResponse, RenameRequest,
        RenameResponse, TrashResponse, UndoFolderMoveRequest,
    },
    server::AppState,
};

#[derive(Debug, Deserialize)]
pub struct JournalQuery {
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct RevealPathRequest {
    pub path: String,
}

#[derive(Debug, Serialize)]
pub struct RevealPathResponse {
    pub revealed: bool,
    pub path: String,
}

pub async fn import_paths_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ImportPathsRequest>,
) -> CoreResult<Json<ImportPathsResponse>> {
    let db = state.db.clone();
    let resp = tokio::task::spawn_blocking(move || library_ops::import_paths(&db, &req)).await??;
    Ok(Json(resp))
}

pub async fn pack_chapter_cbz_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<PackCbzResponse>> {
    let db = state.db.clone();
    let resp =
        tokio::task::spawn_blocking(move || library_ops::pack_chapter_to_cbz(&db, chapter_id))
            .await??;
    Ok(Json(resp))
}

pub async fn move_chapters_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MoveChaptersRequest>,
) -> CoreResult<Json<MoveChaptersResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::move_chapters_to_work(&st.db, &req);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn rename_work_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<RenameRequest>,
) -> CoreResult<Json<RenameResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::rename_work_on_disk(&st.db, work_id, &req.new_name);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn rename_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
    Json(req): Json<RenameRequest>,
) -> CoreResult<Json<RenameResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::rename_chapter_on_disk(&st.db, chapter_id, &req.new_name);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn find_duplicates_handler(
    State(state): State<Arc<AppState>>,
) -> CoreResult<Json<Vec<DuplicateGroup>>> {
    let db = state.db.clone();
    let groups = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        library_ops::find_duplicates(&conn)
    })
    .await??;
    Ok(Json(groups))
}

pub async fn merge_duplicates_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<MergeDuplicatesRequest>,
) -> CoreResult<Json<MergeDuplicatesResponse>> {
    let db = state.db.clone();
    let resp =
        tokio::task::spawn_blocking(move || library_ops::merge_duplicates(&db, &req)).await??;
    Ok(Json(resp))
}

pub async fn list_journal_handler(
    State(state): State<Arc<AppState>>,
    Query(query): Query<JournalQuery>,
) -> CoreResult<Json<Vec<OpJournalEntry>>> {
    let db = state.db.clone();
    let limit = query.limit.unwrap_or(50);
    let rows = tokio::task::spawn_blocking(move || {
        let conn = db.get_conn()?;
        library_ops::list_op_journal(&conn, limit)
    })
    .await??;
    Ok(Json(rows))
}

pub async fn trash_work_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
) -> CoreResult<Json<TrashResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::trash_work(&st.db, work_id);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn trash_chapter_handler(
    State(state): State<Arc<AppState>>,
    Path(chapter_id): Path<i64>,
) -> CoreResult<Json<TrashResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::trash_chapter(&st.db, chapter_id);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn rename_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<RenameRequest>,
) -> CoreResult<Json<RenameResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::rename_folder_on_disk(&st.db, folder_id, &req.new_name);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn move_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<MoveFolderRequest>,
) -> CoreResult<Json<MoveChaptersResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::move_folder_to_work(&st.db, folder_id, req.target_work_id);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

pub async fn trash_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
) -> CoreResult<Json<TrashResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::trash_folder(&st.db, folder_id);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    Ok(Json(resp))
}

const WATCHER_SUPPRESS_WINDOW: Duration = Duration::from_secs(4);

pub async fn create_folder_from_chapters_handler(
    State(state): State<Arc<AppState>>,
    Path(work_id): Path<i64>,
    Json(req): Json<CreateFolderFromChaptersRequest>,
) -> CoreResult<Json<FolderDragOpResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::create_folder_from_chapters(
            &st.db,
            &st.folder_move_undo,
            work_id,
            &req,
        );
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    state.sync.mark_dirty();
    Ok(Json(resp))
}

pub async fn absorb_chapters_into_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<AbsorbChaptersToFolderRequest>,
) -> CoreResult<Json<FolderDragOpResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::absorb_chapters_into_folder(
            &st.db,
            &st.folder_move_undo,
            folder_id,
            &req,
        );
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    state.sync.mark_dirty();
    Ok(Json(resp))
}

pub async fn eject_chapters_from_folder_handler(
    State(state): State<Arc<AppState>>,
    Path(folder_id): Path<i64>,
    Json(req): Json<EjectChaptersFromFolderRequest>,
) -> CoreResult<Json<FolderDragOpResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::eject_chapters_from_folder(
            &st.db,
            &st.folder_move_undo,
            folder_id,
            &req,
        );
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    state.sync.mark_dirty();
    Ok(Json(resp))
}

pub async fn undo_folder_move_handler(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UndoFolderMoveRequest>,
) -> CoreResult<Json<FolderDragOpResponse>> {
    state.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
    let st = Arc::clone(&state);
    let resp = tokio::task::spawn_blocking(move || {
        let _op_guard = st.scanner.begin_library_op();
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        let res = library_ops::undo_folder_move(&st.db, &st.folder_move_undo, &req.undo_token);
        st.watcher.suppress_for(WATCHER_SUPPRESS_WINDOW);
        res
    })
    .await??;
    state.sync.mark_dirty();
    Ok(Json(resp))
}

pub fn normalize_reveal_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = if let Some(rest) = trimmed.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        trimmed.to_string()
    };

    #[cfg(windows)]
    {
        let replaced = stripped.replace('/', "\\");
        let is_unc = replaced.starts_with(r"\\");
        let mut out = String::with_capacity(replaced.len());
        let mut prev_sep = false;
        for (idx, ch) in replaced.chars().enumerate() {
            if ch == '\\' {
                if is_unc && idx < 2 {
                    out.push(ch);
                } else if !prev_sep {
                    out.push(ch);
                }
                prev_sep = true;
            } else {
                out.push(ch);
                prev_sep = false;
            }
        }
        // 去掉非盘符根目录的尾部反斜杠（保留 "C:\"）
        while out.len() > 3 && out.ends_with('\\') {
            out.pop();
        }
        out
    }

    #[cfg(not(windows))]
    {
        stripped
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn reveal_path_windows(target: &std::path::Path, clean_path: &str) -> CoreResult<()> {
    use std::ffi::c_void;
    use std::os::windows::process::CommandExt;

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *mut c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ILCreateFromPathW(psz_path: *const u16) -> *mut c_void;
        fn ILFree(pidl: *mut c_void);
        fn SHOpenFolderAndSelectItems(
            pidl_folder: *const c_void,
            cidl: u32,
            apidl: *const *const c_void,
            dw_flags: u32,
        ) -> i32;
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const SW_SHOWNORMAL: i32 = 1;

    let wide_path = to_wide_null(clean_path);

    if target.is_dir() {
        let wide_open = to_wide_null("open");
        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                wide_open.as_ptr(),
                wide_path.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if res > 32 {
            return Ok(());
        }
        // 兜底：使用 raw_arg 精确保留引号，避免 Rust Command::arg 破坏含空格路径
        let mut cmd = std::process::Command::new("explorer.exe");
        cmd.raw_arg(format!("\"{clean_path}\""));
        cmd.spawn()
            .map_err(|e| CoreError::Io(e))?;
        return Ok(());
    }

    // 文件场景：通过 Windows Shell 原生 API 定位父目录并高亮选中文件（100% 兼容空格、逗号、括号与中日文）
    let selected_ok = unsafe {
        let hr_init = CoInitializeEx(std::ptr::null_mut(), COINIT_APARTMENTTHREADED);
        let need_uninit = hr_init == 0 || hr_init == 1;
        let pidl = ILCreateFromPathW(wide_path.as_ptr());
        let ok = if !pidl.is_null() {
            let hr = SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0);
            ILFree(pidl);
            hr >= 0
        } else {
            false
        };
        if need_uninit {
            CoUninitialize();
        }
        ok
    };

    if selected_ok {
        return Ok(());
    }

    // 兜底：raw_arg 精确构造 /select,"<path>"，绝不把 /select, 一并包进引号
    let mut cmd = std::process::Command::new("explorer.exe");
    cmd.raw_arg(format!("/select,\"{clean_path}\""));
    cmd.spawn().map_err(CoreError::Io)?;
    Ok(())
}

pub async fn reveal_path_handler(
    Json(req): Json<RevealPathRequest>,
) -> CoreResult<Json<RevealPathResponse>> {
    let raw = req.path;
    let clean = tokio::task::spawn_blocking(move || -> CoreResult<String> {
        let clean = normalize_reveal_path(&raw);
        if clean.is_empty() {
            return Err(CoreError::InvalidInput("路径为空".to_string()));
        }
        let target = PathBuf::from(&clean);
        if !target.exists() {
            return Err(CoreError::NotFound(format!("路径不存在：{clean}")));
        }

        #[cfg(windows)]
        {
            reveal_path_windows(&target, &clean)?;
        }

        #[cfg(target_os = "macos")]
        {
            std::process::Command::new("open")
                .args(["-R", &clean])
                .spawn()?;
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let dir = if target.is_file() {
                target.parent().unwrap_or(&target)
            } else {
                &target
            };
            std::process::Command::new("xdg-open").arg(dir).spawn()?;
        }

        Ok(clean)
    })
    .await??;

    Ok(Json(RevealPathResponse {
        revealed: true,
        path: clean,
    }))
}

#[cfg(test)]
mod tests {
    use super::normalize_reveal_path;

    #[test]
    fn normalize_reveal_path_handles_spaces_verbatim_and_slashes() {
        #[cfg(windows)]
        {
            assert_eq!(
                normalize_reveal_path(r"  \\?\D:\KDR\lost film\本\Mihon\local/100 Yen Locker\  "),
                r"D:\KDR\lost film\本\Mihon\local\100 Yen Locker"
            );
            assert_eq!(
                normalize_reveal_path(r"\\?\UNC\server\share\dir/file.cbz"),
                r"\\server\share\dir\file.cbz"
            );
            assert_eq!(normalize_reveal_path(r"D:\"), r"D:\");
        }
    }
}
