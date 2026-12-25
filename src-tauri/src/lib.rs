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
fn get_fullscreen(window: tauri::Window) -> Result<bool, String> {
    window.is_fullscreen().map_err(|e| e.to_string())
}

#[tauri::command]
fn toggle_fullscreen(window: tauri::Window) -> Result<bool, String> {
    let current = window.is_fullscreen().map_err(|e| e.to_string())?;
    let next = !current;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[cfg(target_os = "windows")]
fn parse_hex_rgb(hex: &str) -> Option<(u8, u8, u8)> {
    let s = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if s.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&s[0..2], 16).ok()?;
    let g = u8::from_str_radix(&s[2..4], 16).ok()?;
    let b = u8::from_str_radix(&s[4..6], 16).ok()?;
    Some((r, g, b))
}

#[cfg(target_os = "windows")]
fn to_colorref(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

#[cfg(target_os = "windows")]
#[link(name = "dwmapi")]
extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: *mut core::ffi::c_void,
        dw_attribute: u32,
        pv_attribute: *const core::ffi::c_void,
        cb_attribute: u32,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn apply_windows_titlebar_colors(
    window: &tauri::Window,
    is_dark: bool,
    caption_rgb: (u8, u8, u8),
    text_rgb: (u8, u8, u8),
    border_rgb: Option<(u8, u8, u8)>,
) {
    const DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1: u32 = 19;
    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let raw_hwnd = hwnd.0;

    let dark_val: i32 = if is_dark { 1 } else { 0 };
    let caption_val = to_colorref(caption_rgb.0, caption_rgb.1, caption_rgb.2);
    let text_val = to_colorref(text_rgb.0, text_rgb.1, text_rgb.2);

    unsafe {
        let hr = DwmSetWindowAttribute(
            raw_hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark_val as *const i32).cast(),
            core::mem::size_of::<i32>() as u32,
        );
        if hr != 0 {
            let _ = DwmSetWindowAttribute(
                raw_hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE_BEFORE_20H1,
                (&dark_val as *const i32).cast(),
                core::mem::size_of::<i32>() as u32,
            );
        }
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            DWMWA_CAPTION_COLOR,
            (&caption_val as *const u32).cast(),
            core::mem::size_of::<u32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            raw_hwnd,
            DWMWA_TEXT_COLOR,
            (&text_val as *const u32).cast(),
            core::mem::size_of::<u32>() as u32,
        );
        if let Some((br, bg, bb)) = border_rgb {
            let border_val = to_colorref(br, bg, bb);
            let _ = DwmSetWindowAttribute(
                raw_hwnd,
                DWMWA_BORDER_COLOR,
                (&border_val as *const u32).cast(),
                core::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[tauri::command]
fn set_window_appearance(
    window: tauri::Window,
    is_dark: bool,
    caption_color: String,
    text_color: String,
    background_color: Option<String>,
    border_color: Option<String>,
) -> Result<(), String> {
    let target_theme = if is_dark {
        tauri::Theme::Dark
    } else {
        tauri::Theme::Light
    };
    let _ = window.set_theme(Some(target_theme));

    #[cfg(target_os = "windows")]
    {
        if let Some(bg_rgb) = background_color.as_deref().and_then(parse_hex_rgb) {
            let _ = window.set_background_color(Some(tauri::window::Color(
                bg_rgb.0, bg_rgb.1, bg_rgb.2, 255,
            )));
        }
        if let (Some(caption_rgb), Some(text_rgb)) =
            (parse_hex_rgb(&caption_color), parse_hex_rgb(&text_color))
        {
            let border_rgb = border_color.as_deref().and_then(parse_hex_rgb);
            apply_windows_titlebar_colors(&window, is_dark, caption_rgb, text_rgb, border_rgb);
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (caption_color, text_color, background_color, border_color);
    }

    Ok(())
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

fn is_tray_arg(arg: &str) -> bool {
    matches!(arg, "--tray" | "--hidden")
}

fn should_start_in_tray() -> bool {
    std::env::args().skip(1).any(|arg| is_tray_arg(&arg))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_in_tray = should_start_in_tray();
    let mut builder = tauri::Builder::default();
    if std::env::var("MIENNA_ALLOW_MULTI_INSTANCE").as_deref() != Ok("1") {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // 静默托盘参数再次拉起时，保持隐藏不抢前台焦点
            if argv.iter().skip(1).any(|arg| is_tray_arg(arg)) {
                return;
            }
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }));
    }

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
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

            // 主窗口在 tauri.conf.json 中默认 visible: false，避免 --tray 静默启动时闪现
            if start_in_tray {
                info!("已按 --tray/--hidden 静默启动至系统托盘");
            } else if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }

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
            get_fullscreen,
            toggle_fullscreen,
            set_window_appearance,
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
