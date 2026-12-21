#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
mod installer;

#[cfg(not(windows))]
fn main() {
    eprintln!("mienna-setup 仅支持 Windows 平台。");
}

#[cfg(windows)]
fn main() {
    use installer::{
        build_init_state, launch_installed_app, normalize_picked_dir, query_free_disk_bytes,
        run_install, run_uninstall, InstallOptions, UninstallOptions,
    };
    use serde::Deserialize;
    use serde_json::json;
    use std::path::PathBuf;
    use std::thread;
    use tao::dpi::{LogicalSize, PhysicalPosition};
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoopBuilder};
    use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
    use tao::window::WindowBuilder;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DWM_WINDOW_CORNER_PREFERENCE,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        LoadImageW, SendMessageW, ICON_BIG, ICON_SMALL, IMAGE_ICON, LR_DEFAULTSIZE, LR_SHARED,
        WM_SETICON,
    };
    use wry::{WebContext, WebViewBuilder};

    let args: Vec<String> = std::env::args().collect();
    let uninstall_mode = args.iter().any(|a| a.eq_ignore_ascii_case("--uninstall"));
    let quiet_mode = args
        .iter()
        .any(|a| a.eq_ignore_ascii_case("--quiet") || a.eq_ignore_ascii_case("/S"));

    if uninstall_mode && quiet_mode {
        let _ = run_uninstall(&UninstallOptions { delete_app_data: false }, |_| {});
        return;
    }

    #[derive(Debug)]
    enum UserEvent {
        Ipc(String),
        ToJs(serde_json::Value),
    }

    #[derive(Debug, Deserialize)]
    #[serde(tag = "cmd", rename_all = "camelCase")]
    enum ClientCommand {
        Bootstrap,
        Ready,
        Drag,
        Minimize,
        Close,
        #[serde(rename_all = "camelCase")]
        BrowseDir {
            current_dir: String,
        },
        #[serde(rename_all = "camelCase")]
        QuerySpace {
            path: String,
        },
        #[serde(rename_all = "camelCase")]
        StartInstall {
            install_dir: String,
            create_desktop_shortcut: bool,
            create_start_menu_shortcut: bool,
        },
        #[serde(rename_all = "camelCase")]
        StartUninstall {
            delete_app_data: bool,
        },
        #[serde(rename_all = "camelCase")]
        Launch {
            install_dir: String,
        },
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let win_title = if uninstall_mode {
        "卸载 Mienna"
    } else {
        "Mienna 安装程序"
    };

    let window = WindowBuilder::new()
        .with_title(win_title)
        .with_inner_size(LogicalSize::new(500.0, 342.0))
        .with_resizable(false)
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_visible(false)
        .build(&event_loop)
        .expect("创建安装窗口失败");

    // 居中显示到主显示器
    if let Some(monitor) = window
        .current_monitor()
        .or_else(|| window.primary_monitor())
    {
        let mon_pos = monitor.position();
        let mon_size = monitor.size();
        let win_size = window.outer_size();
        let x = mon_pos.x + ((mon_size.width as i32 - win_size.width as i32) / 2).max(0);
        let y = mon_pos.y + ((mon_size.height as i32 - win_size.height as i32) / 2).max(0);
        window.set_outer_position(PhysicalPosition::new(x, y));
    }

    // 启用 Win11 原生深色圆角与细边框，并将内嵌 EXE 资源图标同步到窗口/任务栏
    unsafe {
        let hwnd = HWND(window.hwnd() as *mut _);
        if let Ok(hmod) = GetModuleHandleW(None) {
            let icon_res = PCWSTR(1usize as *const u16);
            if let Ok(hicon) =
                LoadImageW(Some(hmod.into()), icon_res, IMAGE_ICON, 0, 0, LR_DEFAULTSIZE | LR_SHARED)
            {
                let _ = SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_BIG as usize)), Some(LPARAM(hicon.0 as isize)));
                let _ = SendMessageW(hwnd, WM_SETICON, Some(WPARAM(ICON_SMALL as usize)), Some(LPARAM(hicon.0 as isize)));
            }
        }
        let dark: u32 = 0;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
        let corner: DWM_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&corner as *const DWM_WINDOW_CORNER_PREFERENCE).cast(),
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
        // COLORREF 格式 0x00BBGGRR，浅米灰柔和边框 #D8D0C2
        let border_color: u32 = 0x00C2_D0D8;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            (&border_color as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
    }

    // 将 WebView2 运行时数据目录固定在 %TEMP%，绝不污染用户安装目录或下载目录
    let webview_data_dir = std::env::temp_dir().join("MiennaSetupWebView");
    let mut web_context = WebContext::new(Some(webview_data_dir));

    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_background_color((246, 241, 230, 255))
        .with_devtools(cfg!(debug_assertions))
        .with_html(include_str!("ui.html"))
        .with_ipc_handler(move |req| {
            let _ = ipc_proxy.send_event(UserEvent::Ipc(req.into_body()));
        })
        .build(&window)
        .expect("初始化 WebView2 界面失败（请确认系统已安装 Microsoft Edge WebView2 运行时）");

    let send_to_js = |wv: &wry::WebView, val: &serde_json::Value| {
        if let Ok(json_str) = serde_json::to_string(val) {
            let script = format!("window.__setupReceive && window.__setupReceive({json_str});");
            let _ = wv.evaluate_script(&script);
        }
    };

    let init_state = build_init_state(uninstall_mode);
    let mut is_busy = false;

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if !is_busy {
                    *control_flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(UserEvent::ToJs(val)) => {
                if matches!(
                    val.get("type").and_then(|v| v.as_str()),
                    Some("installDone" | "uninstallDone" | "error")
                ) {
                    is_busy = false;
                }
                send_to_js(&webview, &val);
            }
            Event::UserEvent(UserEvent::Ipc(body)) => {
                let Ok(cmd) = serde_json::from_str::<ClientCommand>(&body) else {
                    return;
                };
                match cmd {
                    ClientCommand::Bootstrap => {
                        send_to_js(
                            &webview,
                            &json!({
                                "type": "init",
                                "data": init_state
                            }),
                        );
                    }
                    ClientCommand::Ready => {
                        window.set_visible(true);
                        window.set_focus();
                    }
                    ClientCommand::Drag => {
                        let _ = window.drag_window();
                    }
                    ClientCommand::Minimize => {
                        window.set_minimized(true);
                    }
                    ClientCommand::Close => {
                        if !is_busy {
                            *control_flow = ControlFlow::Exit;
                        }
                    }
                    ClientCommand::BrowseDir { current_dir } => {
                        let mut dialog = rfd::FileDialog::new()
                            .set_title("选择 Mienna 安装位置")
                            .set_parent(&window);
                        let cur = PathBuf::from(current_dir.trim());
                        if cur.is_dir() {
                            dialog = dialog.set_directory(&cur);
                        } else if let Some(parent) = cur.parent().filter(|p| p.is_dir()) {
                            dialog = dialog.set_directory(parent);
                        }
                        if let Some(picked) = dialog.pick_folder() {
                            let final_dir = normalize_picked_dir(&picked);
                            let free = query_free_disk_bytes(&final_dir);
                            send_to_js(
                                &webview,
                                &json!({
                                    "type": "dirPicked",
                                    "dir": final_dir.to_string_lossy(),
                                    "freeBytes": free
                                }),
                            );
                        }
                    }
                    ClientCommand::QuerySpace { path } => {
                        let free = query_free_disk_bytes(std::path::Path::new(&path));
                        send_to_js(
                            &webview,
                            &json!({
                                "type": "freeSpace",
                                "freeBytes": free
                            }),
                        );
                    }
                    ClientCommand::StartInstall {
                        install_dir,
                        create_desktop_shortcut,
                        create_start_menu_shortcut,
                    } => {
                        if is_busy {
                            return;
                        }
                        is_busy = true;
                        let bg_proxy = proxy.clone();
                        let opts = InstallOptions {
                            install_dir: install_dir.clone(),
                            create_desktop_shortcut,
                            create_start_menu_shortcut,
                        };
                        thread::spawn(move || {
                            let res = run_install(&opts, |p| {
                                let _ = bg_proxy.send_event(UserEvent::ToJs(json!({
                                    "type": "progress",
                                    "percent": p.percent,
                                    "message": p.message
                                })));
                            });
                            match res {
                                Ok(_) => {
                                    let _ = bg_proxy.send_event(UserEvent::ToJs(json!({
                                        "type": "installDone",
                                        "installDir": opts.install_dir
                                    })));
                                }
                                Err(msg) => {
                                    let _ = bg_proxy.send_event(UserEvent::ToJs(json!({
                                        "type": "error",
                                        "message": msg
                                    })));
                                }
                            }
                        });
                    }
                    ClientCommand::StartUninstall { delete_app_data } => {
                        if is_busy {
                            return;
                        }
                        is_busy = true;
                        let bg_proxy = proxy.clone();
                        let opts = UninstallOptions { delete_app_data };
                        thread::spawn(move || {
                            let res = run_uninstall(&opts, |p| {
                                let _ = bg_proxy.send_event(UserEvent::ToJs(json!({
                                    "type": "progress",
                                    "percent": p.percent,
                                    "message": p.message
                                })));
                            });
                            match res {
                                Ok(()) => {
                                    let _ = bg_proxy.send_event(UserEvent::ToJs(json!({
                                        "type": "uninstallDone"
                                    })));
                                }
                                Err(msg) => {
                                    let _ = bg_proxy.send_event(UserEvent::ToJs(json!({
                                        "type": "error",
                                        "message": msg
                                    })));
                                }
                            }
                        });
                    }
                    ClientCommand::Launch { install_dir } => {
                        match launch_installed_app(&install_dir) {
                            Ok(()) => {
                                *control_flow = ControlFlow::Exit;
                            }
                            Err(msg) => {
                                send_to_js(
                                    &webview,
                                    &json!({
                                        "type": "launchError",
                                        "message": msg
                                    }),
                                );
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    });
}
