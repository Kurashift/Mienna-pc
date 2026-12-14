use std::{
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
    sync::Mutex,
};

use mienna_core::{
    db::Database,
    logging::init_logging,
    server::{start_server, ServerConfig, ServerHandle},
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
                },
            ))?;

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
                server: Mutex::new(Some(server_handle)),
                _log_guard: log_guard,
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_api_info])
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
