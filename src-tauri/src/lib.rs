use std::{
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
    sync::{Arc, Mutex},
};

use mienna_core::{
    db::Database,
    logging::init_logging,
    server::{reader::read_chapter_page_raw, start_server, AppState, ServerConfig, ServerHandle},
};
use serde::Serialize;
use tauri::{Manager, RunEvent, State};
use tracing::info;
use tracing_appender::non_blocking::WorkerGuard;

#[derive(Debug, Clone, Serialize)]
pub struct ApiInfo {
    pub base_url: String,
    pub port: u16,
    pub data_dir: String,
    pub db_path: String,
}

struct BackendState {
    api_info: ApiInfo,
    app_state: Arc<AppState>,
    server: Mutex<Option<ServerHandle>>,
    _log_guard: WorkerGuard,
}

impl BackendState {
    fn shutdown(&self) {
        if let Ok(mut guard) = self.server.lock() {
            if let Some(mut handle) = guard.take() {
                handle.shutdown();
            }
        }
    }
}

#[tauri::command]
fn get_api_info(state: State<'_, BackendState>) -> ApiInfo {
    state.api_info.clone()
}

#[tauri::command]
fn toggle_fullscreen(window: tauri::Window) -> Result<bool, String> {
    let current = window.is_fullscreen().map_err(|e| e.to_string())?;
    let next = !current;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err(format!("路径不存在: {path}"));
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = std::process::Command::new("explorer");
        if target.is_file() {
            cmd.arg(format!("/select,{}", target.display()));
        } else {
            cmd.arg(&target);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
    }

    Ok(())
}

#[tauri::command]
async fn export_chapter_page(
    state: State<'_, BackendState>,
    chapter_id: i64,
    page_index: usize,
    dest_path: String,
) -> Result<(), String> {
    let app_state = Arc::clone(&state.app_state);
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = read_chapter_page_raw(&app_state, chapter_id, page_index)
            .map_err(|e| e.to_string())?;
        std::fs::write(&dest_path, bytes).map_err(|e| e.to_string())?;
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_text_file(dest_path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::write(&dest_path, content.as_bytes()).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn read_text_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::read_to_string(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resolve_data_dir(app: &tauri::App) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Ok(custom) = std::env::var("MIENNA_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(app.path().app_local_data_dir()?)
}

fn resolve_api_port() -> u16 {
    std::env::var("MIENNA_API_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(0)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = resolve_data_dir(app)?;
            std::fs::create_dir_all(&data_dir)?;

            let log_guard = init_logging(data_dir.join("logs"))?;
            let db_path = data_dir.join("mienna.db");
            let db = Database::open(&db_path)?;

            let port = resolve_api_port();
            let server_handle = tauri::async_runtime::block_on(start_server(
                db,
                ServerConfig {
                    host: IpAddr::V4(Ipv4Addr::LOCALHOST),
                    port,
                    cache_dir: Some(data_dir.join("cache")),
                },
            ))?;

            let app_state = server_handle.state();
            let api_info = ApiInfo {
                base_url: server_handle.base_url(),
                port: server_handle.port(),
                data_dir: data_dir.display().to_string(),
                db_path: db_path.display().to_string(),
            };

            info!(
                base_url = %api_info.base_url,
                db_path = %api_info.db_path,
                "Mienna PC 后端运行时初始化完成"
            );

            app.manage(BackendState {
                api_info,
                app_state,
                server: Mutex::new(Some(server_handle)),
                _log_guard: log_guard,
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_api_info,
            toggle_fullscreen,
            reveal_in_explorer,
            export_chapter_page,
            save_text_file,
            read_text_file
        ])
        .build(tauri::generate_context!())
        .expect("构建 Tauri 应用失败");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<BackendState>() {
                state.shutdown();
            }
        }
    });
}
