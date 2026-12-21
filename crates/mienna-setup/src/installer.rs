#![cfg(windows)]

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::Duration;
use windows::core::{Interface, BOOL, HSTRING, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, WPARAM};
use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
use windows::Win32::UI::Shell::{
    FOLDERID_Desktop, FOLDERID_Programs, IShellLinkW, SHGetKnownFolderPath, ShellLink,
    KF_FLAG_DEFAULT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowThreadProcessId, PostMessageW, WM_CLOSE,
};
use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
use winreg::RegKey;

include!(concat!(env!("OUT_DIR"), "/payload_meta.rs"));

const PAYLOAD_ZST: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/mienna.exe.zst"));
pub const ICON_DATA_URI: &str = include_str!(concat!(env!("OUT_DIR"), "/icon_data_uri.txt"));
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

const APP_NAME: &str = "Mienna";
const PUBLISHER: &str = "Kurashift";
const HOMEPAGE: &str = "https://github.com/Kurashift/Mienna-pc";
const MAIN_EXE_NAME: &str = "mienna.exe";
const UNINSTALL_EXE_NAME: &str = "uninstall.exe";
const UNINSTALL_REG_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Mienna";
const APP_REG_PATH: &str = r"Software\Kurashift\Mienna";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupInitState {
    pub mode: String,
    pub version: String,
    pub icon_data_uri: String,
    pub install_dir: String,
    pub existing_version: Option<String>,
    pub is_upgrade: bool,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
    pub required_bytes: u64,
    pub free_bytes: Option<u64>,
    pub has_payload: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallOptions {
    pub install_dir: String,
    pub create_desktop_shortcut: bool,
    pub create_start_menu_shortcut: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallOptions {
    pub delete_app_data: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub percent: u8,
    pub message: String,
}

pub fn default_install_dir() -> PathBuf {
    if let Some(dir) = read_existing_install_dir() {
        return dir;
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join(APP_NAME);
    }
    PathBuf::from(r"C:\Mienna")
}

pub fn read_existing_install_dir() -> Option<PathBuf> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey_with_flags(UNINSTALL_REG_PATH, KEY_READ) {
        if let Ok(loc) = key.get_value::<String, _>("InstallLocation") {
            let trimmed = loc.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    if let Ok(key) = hkcu.open_subkey_with_flags(APP_REG_PATH, KEY_READ) {
        if let Ok(loc) = key.get_value::<String, _>("InstallDir") {
            let trimmed = loc.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed));
            }
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let fallback = PathBuf::from(local).join(APP_NAME);
        if fallback.join(MAIN_EXE_NAME).is_file() {
            return Some(fallback);
        }
    }
    None
}

pub fn read_existing_version() -> Option<String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey_with_flags(UNINSTALL_REG_PATH, KEY_READ) {
        if let Ok(ver) = key.get_value::<String, _>("DisplayVersion") {
            let trimmed = ver.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    if let Some(dir) = read_existing_install_dir() {
        if dir.join(MAIN_EXE_NAME).is_file() {
            return Some("未知版本".to_string());
        }
    }
    None
}

pub fn build_init_state(uninstall_mode: bool) -> SetupInitState {
    let existing_dir = read_existing_install_dir();
    let existing_version = read_existing_version();
    let install_dir = if uninstall_mode {
        // 卸载模式下：仅当当前程序本身就是 uninstall.exe 时优先取所在目录，否则读注册表
        std::env::current_exe()
            .ok()
            .filter(|p| {
                p.file_name()
                    .and_then(OsStr::to_str)
                    .map(|n| n.eq_ignore_ascii_case(UNINSTALL_EXE_NAME))
                    .unwrap_or(false)
            })
            .and_then(|p| p.parent().map(Path::to_path_buf))
            .or(existing_dir)
            .unwrap_or_else(default_install_dir)
    } else {
        existing_dir.unwrap_or_else(default_install_dir)
    };

    let required_bytes = estimated_install_bytes();
    let free_bytes = query_free_disk_bytes(&install_dir);

    let (desktop_pref, start_pref) = read_shortcut_prefs();

    SetupInitState {
        mode: if uninstall_mode {
            "uninstall".to_string()
        } else {
            "install".to_string()
        },
        version: APP_VERSION.to_string(),
        icon_data_uri: ICON_DATA_URI.to_string(),
        install_dir: install_dir.to_string_lossy().to_string(),
        is_upgrade: existing_version.is_some(),
        existing_version,
        create_desktop_shortcut: desktop_pref,
        create_start_menu_shortcut: start_pref,
        required_bytes,
        free_bytes,
        has_payload: HAS_PAYLOAD,
    }
}

fn read_shortcut_prefs() -> (bool, bool) {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey_with_flags(APP_REG_PATH, KEY_READ) {
        let desktop = key
            .get_value::<u32, _>("CreateDesktopShortcut")
            .map(|v| v != 0)
            .unwrap_or(true);
        let start = key
            .get_value::<u32, _>("CreateStartMenuShortcut")
            .map(|v| v != 0)
            .unwrap_or(true);
        return (desktop, start);
    }
    (true, true)
}

pub fn estimated_install_bytes() -> u64 {
    let self_len = std::env::current_exe()
        .ok()
        .and_then(|p| fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(4 * 1024 * 1024);
    if PAYLOAD_RAW_SIZE > 0 {
        PAYLOAD_RAW_SIZE.saturating_add(self_len)
    } else {
        20 * 1024 * 1024
    }
}

/// 规范化用户从“更改目录”对话框选中的路径：
/// 若选中的是已包含其他文件的通用父目录（如 `D:\Software`），自动拼接 `\Mienna`，
/// 避免把程序文件散装进公共目录。
pub fn normalize_picked_dir(picked: &Path) -> PathBuf {
    let ends_with_mienna = picked
        .file_name()
        .and_then(OsStr::to_str)
        .map(|name| name.eq_ignore_ascii_case(APP_NAME))
        .unwrap_or(false);

    if ends_with_mienna || picked.join(MAIN_EXE_NAME).is_file() {
        return picked.to_path_buf();
    }

    let is_empty_dir = fs::read_dir(picked)
        .map(|mut entries| entries.next().is_none())
        .unwrap_or(false);
    if is_empty_dir && picked.parent().is_some() {
        return picked.to_path_buf();
    }

    picked.join(APP_NAME)
}

pub fn query_free_disk_bytes(path: &Path) -> Option<u64> {
    let mut probe = path.to_path_buf();
    while !probe.exists() {
        if !probe.pop() {
            break;
        }
    }
    if !probe.exists() {
        // 退回盘符根（如 D:\）
        let s = path.to_string_lossy();
        if s.len() >= 2 && s.as_bytes()[1] == b':' {
            probe = PathBuf::from(format!("{}\\", &s[..2]));
        } else {
            return None;
        }
    }

    let wide = to_wide_null(probe.as_os_str());
    let mut free_available: u64 = 0;
    unsafe {
        if GetDiskFreeSpaceExW(
            PCWSTR(wide.as_ptr()),
            Some(&mut free_available),
            None,
            None,
        )
        .is_ok()
        {
            return Some(free_available);
        }
    }
    None
}

pub fn run_install<F>(opts: &InstallOptions, mut report: F) -> Result<PathBuf, String>
where
    F: FnMut(ProgressEvent),
{
    if !HAS_PAYLOAD || PAYLOAD_ZST.is_empty() {
        return Err("当前安装程序未内嵌主程序文件（开发占位构建）".to_string());
    }

    let raw_dir = opts.install_dir.trim().trim_matches('"');
    if raw_dir.is_empty() {
        return Err("请先选择有效的安装目录".to_string());
    }
    let install_dir = PathBuf::from(raw_dir);
    if !install_dir.is_absolute() {
        return Err("安装目录必须是完整路径（例如 C:\\Users\\...\\Mienna 或 D:\\Mienna）".to_string());
    }

    report(ProgressEvent {
        percent: 8,
        message: "正在检查安装目录与权限…".to_string(),
    });

    if let Some(free) = query_free_disk_bytes(&install_dir) {
        let need = estimated_install_bytes().saturating_add(8 * 1024 * 1024);
        if free < need {
            return Err("所选磁盘可用空间不足，请清理空间或更换其他分区".to_string());
        }
    }

    fs::create_dir_all(&install_dir).map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            "所选目录需要管理员权限，请选择其他目录（例如用户目录或 D 盘）".to_string()
        } else {
            format!("无法创建安装目录：{e}")
        }
    })?;

    // 校验可写权限
    let probe_file = install_dir.join(".mienna_write_probe.tmp");
    fs::write(&probe_file, b"ok").map_err(|e| {
        if e.kind() == std::io::ErrorKind::PermissionDenied {
            "所选目录没有写入权限，请更换到其他目录".to_string()
        } else {
            format!("无法写入所选目录：{e}")
        }
    })?;
    let _ = fs::remove_file(&probe_file);

    report(ProgressEvent {
        percent: 16,
        message: "正在检查并关闭运行中的 Mienna…".to_string(),
    });
    stop_running_mienna();

    report(ProgressEvent {
        percent: 24,
        message: "正在解压安装主程序…".to_string(),
    });

    let stage_exe = install_dir.join("mienna.exe.new");
    let target_exe = install_dir.join(MAIN_EXE_NAME);

    extract_and_verify_payload(&stage_exe, |frac| {
        let pct = 24 + (frac * 54.0).round().clamp(0.0, 54.0) as u8;
        report(ProgressEvent {
            percent: pct,
            message: "正在解压安装主程序…".to_string(),
        });
    })?;

    report(ProgressEvent {
        percent: 82,
        message: "正在写入程序文件…".to_string(),
    });
    replace_file_with_retry(&stage_exe, &target_exe)?;

    // 复制自身为卸载程序
    report(ProgressEvent {
        percent: 88,
        message: "正在配置卸载程序…".to_string(),
    });
    let uninstall_exe = install_dir.join(UNINSTALL_EXE_NAME);
    if let Ok(current_exe) = std::env::current_exe() {
        if !same_path(&current_exe, &uninstall_exe) {
            let uninstall_tmp = install_dir.join("uninstall.exe.new");
            if fs::copy(&current_exe, &uninstall_tmp).is_ok() {
                let _ = replace_file_with_retry(&uninstall_tmp, &uninstall_exe);
            }
        }
    }

    report(ProgressEvent {
        percent: 93,
        message: "正在创建快捷方式与系统注册信息…".to_string(),
    });

    let desktop_lnk = if opts.create_desktop_shortcut {
        create_shortcut_in_known_folder(&FOLDERID_Desktop, &target_exe, &install_dir).ok()
    } else {
        None
    };

    let start_menu_lnk = if opts.create_start_menu_shortcut {
        create_shortcut_in_known_folder(&FOLDERID_Programs, &target_exe, &install_dir).ok()
    } else {
        None
    };

    write_install_registry(
        &install_dir,
        &target_exe,
        &uninstall_exe,
        opts.create_desktop_shortcut,
        opts.create_start_menu_shortcut,
        desktop_lnk.as_deref(),
        start_menu_lnk.as_deref(),
    )?;

    report(ProgressEvent {
        percent: 100,
        message: "安装完成".to_string(),
    });

    Ok(target_exe)
}

pub fn run_uninstall<F>(opts: &UninstallOptions, mut report: F) -> Result<(), String>
where
    F: FnMut(ProgressEvent),
{
    let install_dir = std::env::current_exe()
        .ok()
        .filter(|p| {
            p.file_name()
                .and_then(OsStr::to_str)
                .map(|n| n.eq_ignore_ascii_case(UNINSTALL_EXE_NAME))
                .unwrap_or(false)
        })
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .or_else(read_existing_install_dir)
        .unwrap_or_else(default_install_dir);

    report(ProgressEvent {
        percent: 15,
        message: "正在关闭运行中的 Mienna…".to_string(),
    });
    stop_running_mienna();

    report(ProgressEvent {
        percent: 40,
        message: "正在移除程序文件…".to_string(),
    });
    let main_exe = install_dir.join(MAIN_EXE_NAME);
    if main_exe.exists() {
        remove_file_with_retry(&main_exe)?;
    }

    report(ProgressEvent {
        percent: 65,
        message: "正在清理快捷方式与卸载记录…".to_string(),
    });
    cleanup_shortcuts();
    cleanup_registry();

    if opts.delete_app_data {
        report(ProgressEvent {
            percent: 82,
            message: "正在清除本地索引与缓存…".to_string(),
        });
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let app_data = PathBuf::from(local).join("com.mienna.pc");
            if app_data.is_dir() {
                let _ = fs::remove_dir_all(&app_data);
            }
        }
    }

    report(ProgressEvent {
        percent: 95,
        message: "正在收尾清理…".to_string(),
    });
    schedule_self_cleanup(&install_dir);

    report(ProgressEvent {
        percent: 100,
        message: "卸载完成".to_string(),
    });
    Ok(())
}

pub fn launch_installed_app(install_dir: &str) -> Result<(), String> {
    let exe = PathBuf::from(install_dir).join(MAIN_EXE_NAME);
    if !exe.is_file() {
        return Err(format!("未找到主程序：{}", exe.display()));
    }
    Command::new(&exe)
        .current_dir(install_dir)
        .spawn()
        .map_err(|e| format!("启动 Mienna 失败：{e}"))?;
    Ok(())
}

fn extract_and_verify_payload<F>(dest: &Path, mut on_progress: F) -> Result<(), String>
where
    F: FnMut(f64),
{
    let mut decoder =
        zstd::stream::read::Decoder::new(PAYLOAD_ZST).map_err(|e| format!("初始化解压器失败：{e}"))?;
    let mut out = File::create(dest).map_err(|e| format!("创建临时安装文件失败：{e}"))?;
    let mut hasher = Sha256::new();

    let mut buf = vec![0u8; 256 * 1024];
    let mut written: u64 = 0;
    let total = PAYLOAD_RAW_SIZE.max(1);
    let mut last_bucket: u8 = 0;

    loop {
        let n = decoder
            .read(&mut buf)
            .map_err(|e| format!("解压主程序失败：{e}"))?;
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])
            .map_err(|e| format!("写入磁盘失败：{e}"))?;
        hasher.update(&buf[..n]);
        written += n as u64;

        let frac = (written as f64 / total as f64).min(1.0);
        let bucket = (frac * 20.0) as u8;
        if bucket > last_bucket {
            last_bucket = bucket;
            on_progress(frac);
        }
    }
    out.flush().map_err(|e| format!("刷新文件缓冲失败：{e}"))?;
    drop(out);

    let actual_sha = format!("{:x}", hasher.finalize());
    if !PAYLOAD_SHA256.is_empty() && actual_sha != PAYLOAD_SHA256 {
        let _ = fs::remove_file(dest);
        return Err("安装包完整性校验失败，请重新下载安装包".to_string());
    }
    on_progress(1.0);
    Ok(())
}

fn replace_file_with_retry(src: &Path, dst: &Path) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..12 {
        if dst.exists() {
            if let Err(e) = fs::remove_file(dst) {
                last_err = Some(e);
                if attempt == 2 {
                    stop_running_mienna();
                }
                thread::sleep(Duration::from_millis(160));
                continue;
            }
        }
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                thread::sleep(Duration::from_millis(160));
            }
        }
    }
    let _ = fs::remove_file(src);
    Err(format!(
        "无法写入 {}，请确认 Mienna 已完全退出后重试（{}）",
        dst.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "文件被占用".to_string())
    ))
}

fn remove_file_with_retry(path: &Path) -> Result<(), String> {
    let mut last_err = None;
    for attempt in 0..10 {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt == 2 {
                    stop_running_mienna();
                }
                thread::sleep(Duration::from_millis(150));
            }
        }
    }
    Err(format!(
        "无法移除 {}（{}）",
        path.display(),
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "文件被占用".to_string())
    ))
}

fn stop_running_mienna() {
    let pids = find_process_ids_by_name(MAIN_EXE_NAME);
    if pids.is_empty() {
        return;
    }

    // 先发送 WM_CLOSE 让主程序优雅落盘退出
    for &pid in &pids {
        post_close_to_pid(pid);
    }

    for _ in 0..16 {
        thread::sleep(Duration::from_millis(120));
        if find_process_ids_by_name(MAIN_EXE_NAME).is_empty() {
            return;
        }
    }

    // 若仍驻留托盘未退出，强制结束
    for pid in find_process_ids_by_name(MAIN_EXE_NAME) {
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(handle, 0);
                let _ = CloseHandle(handle);
            }
        }
    }
    thread::sleep(Duration::from_millis(250));
}

fn find_process_ids_by_name(target_exe: &str) -> Vec<u32> {
    let mut pids = Vec::new();
    let self_pid = std::process::id();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return pids;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if name.eq_ignore_ascii_case(target_exe) && entry.th32ProcessID != self_pid {
                    pids.push(entry.th32ProcessID);
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }
    pids
}

fn post_close_to_pid(target_pid: u32) {
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let expected_pid = lparam.0 as u32;
        let mut win_pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
        if win_pid == expected_pid {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
        BOOL(1)
    }

    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM(target_pid as isize));
    }
}

fn known_folder_path(folder_id: &windows::core::GUID) -> Result<PathBuf, String> {
    unsafe {
        let raw = SHGetKnownFolderPath(folder_id, KF_FLAG_DEFAULT, None)
            .map_err(|e| format!("获取系统目录失败：{e}"))?;
        let text = raw
            .to_string()
            .map_err(|e| format!("解析系统目录路径失败：{e}"))?;
        windows::Win32::System::Com::CoTaskMemFree(Some(raw.as_ptr().cast()));
        Ok(PathBuf::from(text))
    }
}

fn create_shortcut_in_known_folder(
    folder_id: &windows::core::GUID,
    target_exe: &Path,
    working_dir: &Path,
) -> Result<PathBuf, String> {
    let dir = known_folder_path(folder_id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法访问快捷方式目录：{e}"))?;
    let lnk_path = dir.join(format!("{APP_NAME}.lnk"));
    create_shell_shortcut(&lnk_path, target_exe, working_dir)?;
    Ok(lnk_path)
}

fn create_shell_shortcut(
    lnk_path: &Path,
    target_exe: &Path,
    working_dir: &Path,
) -> Result<(), String> {
    unsafe {
        let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let need_uninit = hr.is_ok();

        let result = (|| -> Result<(), String> {
            let link: IShellLinkW =
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
                    .map_err(|e| format!("创建 ShellLink 实例失败：{e}"))?;
            let target_h = HSTRING::from(target_exe.as_os_str());
            let work_h = HSTRING::from(working_dir.as_os_str());
            let desc_h = HSTRING::from("Mienna 本地漫画阅读器");

            link.SetPath(PCWSTR(target_h.as_ptr()))
                .map_err(|e| format!("设置快捷方式目标失败：{e}"))?;
            link.SetWorkingDirectory(PCWSTR(work_h.as_ptr()))
                .map_err(|e| format!("设置工作目录失败：{e}"))?;
            link.SetIconLocation(PCWSTR(target_h.as_ptr()), 0)
                .map_err(|e| format!("设置快捷方式图标失败：{e}"))?;
            link.SetDescription(PCWSTR(desc_h.as_ptr()))
                .map_err(|e| format!("设置快捷方式说明失败：{e}"))?;

            let persist: IPersistFile = link
                .cast()
                .map_err(|e| format!("获取 IPersistFile 接口失败：{e}"))?;
            let lnk_h = HSTRING::from(lnk_path.as_os_str());
            persist
                .Save(PCWSTR(lnk_h.as_ptr()), true)
                .map_err(|e| format!("保存快捷方式失败：{e}"))?;
            Ok(())
        })();

        if need_uninit {
            CoUninitialize();
        }
        result
    }
}

fn write_install_registry(
    install_dir: &Path,
    target_exe: &Path,
    uninstall_exe: &Path,
    desktop_enabled: bool,
    start_menu_enabled: bool,
    desktop_lnk: Option<&Path>,
    start_menu_lnk: Option<&Path>,
) -> Result<(), String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (uninst, _) = hkcu
        .create_subkey(UNINSTALL_REG_PATH)
        .map_err(|e| format!("写入系统卸载信息失败：{e}"))?;

    let install_dir_str = install_dir.to_string_lossy().to_string();
    let target_exe_str = target_exe.to_string_lossy().to_string();
    let uninstall_cmd = format!("\"{}\" --uninstall", uninstall_exe.display());
    let quiet_uninstall_cmd = format!("\"{}\" --uninstall --quiet", uninstall_exe.display());
    let est_kb = ((estimated_install_bytes() / 1024).max(1)) as u32;

    let _ = uninst.set_value("DisplayName", &APP_NAME);
    let _ = uninst.set_value("DisplayVersion", &APP_VERSION);
    let _ = uninst.set_value("Publisher", &PUBLISHER);
    let _ = uninst.set_value("DisplayIcon", &format!("{target_exe_str},0"));
    let _ = uninst.set_value("InstallLocation", &install_dir_str);
    let _ = uninst.set_value("UninstallString", &uninstall_cmd);
    let _ = uninst.set_value("QuietUninstallString", &quiet_uninstall_cmd);
    let _ = uninst.set_value("URLInfoAbout", &HOMEPAGE);
    let _ = uninst.set_value("EstimatedSize", &est_kb);
    let _ = uninst.set_value("NoModify", &1u32);
    let _ = uninst.set_value("NoRepair", &1u32);

    if let Ok((app_key, _)) = hkcu.create_subkey(APP_REG_PATH) {
        let _ = app_key.set_value("InstallDir", &install_dir_str);
        let _ = app_key.set_value("CreateDesktopShortcut", &(u32::from(desktop_enabled)));
        let _ = app_key.set_value("CreateStartMenuShortcut", &(u32::from(start_menu_enabled)));
        if let Some(p) = desktop_lnk {
            let _ = app_key.set_value("DesktopShortcutPath", &p.to_string_lossy().to_string());
        }
        if let Some(p) = start_menu_lnk {
            let _ = app_key.set_value("StartMenuShortcutPath", &p.to_string_lossy().to_string());
        }
    }
    Ok(())
}

fn cleanup_shortcuts() {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(key) = hkcu.open_subkey_with_flags(APP_REG_PATH, KEY_READ) {
        for field in ["DesktopShortcutPath", "StartMenuShortcutPath"] {
            if let Ok(p) = key.get_value::<String, _>(field) {
                let _ = fs::remove_file(p);
            }
        }
    }
    if let Ok(desktop) = known_folder_path(&FOLDERID_Desktop) {
        let _ = fs::remove_file(desktop.join(format!("{APP_NAME}.lnk")));
    }
    if let Ok(programs) = known_folder_path(&FOLDERID_Programs) {
        let _ = fs::remove_file(programs.join(format!("{APP_NAME}.lnk")));
    }
}

fn cleanup_registry() {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let _ = hkcu.delete_subkey_all(UNINSTALL_REG_PATH);
    let _ = hkcu.delete_subkey_all(APP_REG_PATH);
}

fn schedule_self_cleanup(install_dir: &Path) {
    let Ok(self_exe) = std::env::current_exe() else {
        return;
    };
    let in_install_dir = self_exe
        .parent()
        .map(|p| same_path(p, install_dir))
        .unwrap_or(false);
    if !in_install_dir {
        let _ = fs::remove_file(install_dir.join(UNINSTALL_EXE_NAME));
        let _ = fs::remove_dir(install_dir);
        return;
    }

    // 卸载程序自身退出后由 cmd 延迟删除自身，并仅在目录为空时移除空目录（不递归误删用户文件）
    let script = format!(
        "ping 127.0.0.1 -n 3 > nul & del /F /Q \"{}\" > nul 2>&1 & rmdir \"{}\" > nul 2>&1",
        self_exe.display(),
        install_dir.display()
    );
    let _ = Command::new("cmd")
        .args(["/C", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

fn same_path(a: &Path, b: &Path) -> bool {
    let na = a.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    let nb = b.to_string_lossy().replace('/', "\\").to_ascii_lowercase();
    na.trim_end_matches('\\') == nb.trim_end_matches('\\')
}

fn to_wide_null(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_picked_dir_appends_mienna_for_non_empty_generic_folder() {
        let tmp = std::env::temp_dir().join("mienna_setup_norm_test");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        fs::write(tmp.join("other.txt"), b"x").unwrap();

        let normalized = normalize_picked_dir(&tmp);
        assert_eq!(normalized, tmp.join("Mienna"));

        let already = tmp.join("Mienna");
        fs::create_dir_all(&already).unwrap();
        assert_eq!(normalize_picked_dir(&already), already);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn normalize_picked_dir_keeps_empty_custom_folder() {
        let tmp = std::env::temp_dir().join("mienna_setup_empty_custom");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let normalized = normalize_picked_dir(&tmp);
        assert_eq!(normalized, tmp);

        let _ = fs::remove_dir_all(&tmp);
    }
}
