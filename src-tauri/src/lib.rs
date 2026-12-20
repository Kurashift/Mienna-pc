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
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, RunEvent, State, WindowEvent,
};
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
                tauri::async_runtime::block_on(self.app_state.sync.flush_before_shutdown());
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
fn hide_to_tray(window: tauri::Window) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    if let Some(state) = app.try_state::<BackendState>() {
        state.shutdown();
    }
    app.exit(0);
}

#[tauri::command]
fn install_downloaded_update(
    app: tauri::AppHandle,
    state: State<'_, BackendState>,
) -> Result<(), String> {
    let installer = state
        .app_state
        .updater
        .ready_installer_path()
        .ok_or_else(|| "尚未检测到已就绪的安装包".to_string())?;

    #[cfg(target_os = "windows")]
    {
        // 通过 Windows ShellExecute（explorer）独立拉起安装包，自动适配 UAC 与普通用户安装模式
        std::process::Command::new("explorer")
            .arg(&installer)
            .spawn()
            .map_err(|e| format!("启动安装程序失败: {e}"))?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        return Err(format!(
            "请手动运行安装包：{}",
            installer.display()
        ));
    }

    state.shutdown();
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("仅支持打开 http/https 链接".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(())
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
    let mut builder = tauri::Builder::default();
    if std::env::var("MIENNA_ALLOW_MULTI_INSTANCE").as_deref() != Ok("1") {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }));
    }

    let app = builder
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
                "Mienna 后端运行时初始化完成"
            );

            app.manage(BackendState {
                api_info,
                app_state,
                server: Mutex::new(Some(server_handle)),
                _log_guard: log_guard,
            });

            // 注册 Windows 系统托盘图标与右键菜单（显示主窗口 / 退出）
            let show_item =
                MenuItem::with_id(app, "tray_show", "显示 Mienna", true, None::<&str>)?;
            let quit_item =
                MenuItem::with_id(app, "tray_quit", "退出 Mienna", true, None::<&str>)?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&tray_menu)
                .tooltip("Mienna")
                .show_menu_on_left_click(false)
                .on_menu_event(|app_handle, event| match event.id().as_ref() {
                    "tray_show" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "tray_quit" => {
                        if let Some(state) = app_handle.try_state::<BackendState>() {
                            state.shutdown();
                        }
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app_handle = tray.app_handle();
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.unminimize();
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("app-close-requested", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_api_info,
            toggle_fullscreen,
            hide_to_tray,
            exit_app,
            install_downloaded_update,
            reveal_in_explorer,
            open_external_url,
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
