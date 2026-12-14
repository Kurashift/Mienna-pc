use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket},
    sync::Mutex,
};

use qrcode::{render::svg, QrCode};
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;

use crate::{
    error::{CoreError, CoreResult},
    now_unix_ms,
};

pub const DEFAULT_LAN_PORT: u16 = 14280;
const LAN_SETTINGS_KEY: &str = "lan_access";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanSettings {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    pub device_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LanStatusResponse {
    pub enabled: bool,
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub device_name: String,
    pub primary_ip: String,
    pub candidate_urls: Vec<String>,
    pub pair_uri: String,
    pub qr_svg: String,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct LanSettingsUpdateRequest {
    pub enabled: Option<bool>,
    pub port: Option<u16>,
    pub device_name: Option<String>,
    #[serde(default)]
    pub rotate_token: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncClientItem {
    pub client_id: String,
    pub device_name: String,
    pub last_sync_at: Option<i64>,
    pub created_at: i64,
}

pub fn generate_bearer_token() -> String {
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn default_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(|host| format!("Mienna PC ({host})"))
        .unwrap_or_else(|| "Mienna PC".to_string())
}

pub fn load_or_init_lan_settings(conn: &Connection) -> CoreResult<LanSettings> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT value_json FROM app_settings WHERE key = ?1",
            [LAN_SETTINGS_KEY],
            |r| r.get(0),
        )
        .optional()?;

    if let Some(json_str) = existing {
        if let Ok(mut parsed) = serde_json::from_str::<LanSettings>(&json_str) {
            if parsed.token.trim().len() < 16 {
                parsed.token = generate_bearer_token();
                save_lan_settings(conn, &parsed)?;
            }
            if parsed.port == 0 {
                parsed.port = DEFAULT_LAN_PORT;
            }
            return Ok(parsed);
        }
    }

    let settings = LanSettings {
        enabled: false,
        port: DEFAULT_LAN_PORT,
        token: generate_bearer_token(),
        device_name: default_device_name(),
    };
    save_lan_settings(conn, &settings)?;
    Ok(settings)
}

pub fn save_lan_settings(conn: &Connection, settings: &LanSettings) -> CoreResult<()> {
    let json = serde_json::to_string(settings)
        .map_err(|e| CoreError::InvalidInput(format!("序列化局域网配置失败: {e}")))?;
    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
        params![LAN_SETTINGS_KEY, json, now],
    )?;
    Ok(())
}

/// 通过无连接 UDP 探测本机默认局域网出口 IPv4 地址（不产生外部网络发包）。
pub fn detect_primary_lan_ip() -> String {
    if let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) {
        if socket.connect("192.0.2.1:80").is_ok() {
            if let Ok(SocketAddr::V4(v4)) = socket.local_addr() {
                let ip = *v4.ip();
                if !ip.is_unspecified() && !ip.is_loopback() {
                    return ip.to_string();
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

/// 严格校验客户端来源 IP 是否属于私网 / 环回 / 链路本地地址（确保仅内网可用）。
pub fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                // CGNAT 100.64.0.0/10（兼容 Tailscale / 局域网组网场景）
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_loopback_ip(IpAddr::V4(mapped));
            }
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // Unique Local (fc00::/7)
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // Link-Local (fe80::/10)
        }
    }
}

/// 常量时间 Bearer Token 比对，防止时序泄露。
pub fn verify_token_ct(provided: &str, expected: &str) -> bool {
    if provided.is_empty() || expected.is_empty() {
        return false;
    }
    let a = provided.as_bytes();
    let b = expected.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    a.ct_eq(b).into()
}

fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.as_bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(*byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

pub fn build_pair_uri(ip: &str, port: u16, token: &str, device_name: &str) -> String {
    format!(
        "mienna://pair?host={}&port={}&token={}&name={}",
        percent_encode_component(ip),
        port,
        percent_encode_component(token),
        percent_encode_component(device_name),
    )
}

pub fn render_qr_svg(content: &str) -> String {
    match QrCode::new(content.as_bytes()) {
        Ok(code) => code
            .render::<svg::Color<'_>>()
            .min_dimensions(200, 200)
            .quiet_zone(true)
            .dark_color(svg::Color("#1B1B1F"))
            .light_color(svg::Color("#FFFFFF"))
            .build(),
        Err(_) => String::new(),
    }
}

pub fn list_sync_clients(conn: &Connection) -> CoreResult<Vec<SyncClientItem>> {
    let mut stmt = conn.prepare(
        "SELECT client_id, device_name, last_sync_at, created_at
         FROM sync_clients
         ORDER BY COALESCE(last_sync_at, created_at) DESC",
    )?;
    let rows = stmt
        .query_map([], |r| {
            Ok(SyncClientItem {
                client_id: r.get(0)?,
                device_name: r.get(1)?,
                last_sync_at: r.get(2)?,
                created_at: r.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn upsert_sync_client(
    conn: &Connection,
    client_id: &str,
    device_name: &str,
    last_sync_at: Option<i64>,
) -> CoreResult<()> {
    let now = now_unix_ms();
    conn.execute(
        "INSERT INTO sync_clients (client_id, device_name, last_sync_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?4)
         ON CONFLICT(client_id) DO UPDATE SET
            device_name = excluded.device_name,
            last_sync_at = COALESCE(excluded.last_sync_at, sync_clients.last_sync_at),
            updated_at = excluded.updated_at",
        params![client_id.trim(), device_name.trim(), last_sync_at, now],
    )?;
    Ok(())
}

/// 动态管理局域网监听器的生命周期与当前鉴权快照。
pub struct LanRuntime {
    inner: Mutex<LanRuntimeInner>,
}

struct LanRuntimeInner {
    settings: LanSettings,
    running: bool,
    bound_port: u16,
    shutdown_tx: Option<oneshot::Sender<()>>,
    last_error: Option<String>,
}

impl LanRuntime {
    pub fn new(settings: LanSettings) -> Self {
        let port = settings.port;
        Self {
            inner: Mutex::new(LanRuntimeInner {
                settings,
                running: false,
                bound_port: port,
                shutdown_tx: None,
                last_error: None,
            }),
        }
    }

    pub fn current_token(&self) -> String {
        self.inner
            .lock()
            .map(|g| g.settings.token.clone())
            .unwrap_or_default()
    }

    pub fn settings(&self) -> LanSettings {
        self.inner
            .lock()
            .map(|g| g.settings.clone())
            .unwrap_or(LanSettings {
                enabled: false,
                port: DEFAULT_LAN_PORT,
                token: String::new(),
                device_name: "Mienna PC".to_string(),
            })
    }

    pub fn set_settings(&self, settings: LanSettings) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.settings = settings;
        }
    }

    pub fn set_running(
        &self,
        bound_port: u16,
        shutdown_tx: oneshot::Sender<()>,
    ) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(old) = guard.shutdown_tx.take() {
                let _ = old.send(());
            }
            guard.running = true;
            guard.bound_port = bound_port;
            guard.shutdown_tx = Some(shutdown_tx);
            guard.last_error = None;
        }
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(old) = guard.shutdown_tx.take() {
                let _ = old.send(());
            }
            guard.running = false;
        }
    }

    pub fn set_error(&self, err: String) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.running = false;
            guard.last_error = Some(err);
        }
    }

    pub fn status_response(&self) -> LanStatusResponse {
        let (settings, running, bound_port, last_error) = match self.inner.lock() {
            Ok(g) => (
                g.settings.clone(),
                g.running,
                if g.running { g.bound_port } else { g.settings.port },
                g.last_error.clone(),
            ),
            Err(_) => (
                LanSettings {
                    enabled: false,
                    port: DEFAULT_LAN_PORT,
                    token: String::new(),
                    device_name: "Mienna PC".to_string(),
                },
                false,
                DEFAULT_LAN_PORT,
                None,
            ),
        };

        let primary_ip = detect_primary_lan_ip();
        let mut candidate_urls = Vec::new();
        if primary_ip != "127.0.0.1" {
            candidate_urls.push(format!("http://{primary_ip}:{bound_port}"));
        }
        candidate_urls.push(format!("http://127.0.0.1:{bound_port}"));

        let pair_uri = build_pair_uri(&primary_ip, bound_port, &settings.token, &settings.device_name);
        let qr_svg = render_qr_svg(&pair_uri);

        LanStatusResponse {
            enabled: settings.enabled,
            running,
            port: bound_port,
            token: settings.token,
            device_name: settings.device_name,
            primary_ip,
            candidate_urls,
            pair_uri,
            qr_svg,
            last_error,
        }
    }
}

impl Drop for LanRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv6Addr;

    #[test]
    fn validates_private_ips_token_ct_and_qr_svg() {
        assert!(is_private_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20))));
        assert!(is_private_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 5))));
        assert!(is_private_or_loopback_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(is_private_or_loopback_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(!is_private_or_loopback_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));

        let tok = generate_bearer_token();
        assert_eq!(tok.len(), 48);
        assert!(verify_token_ct(&tok, &tok));
        assert!(!verify_token_ct("wrong", &tok));

        let uri = build_pair_uri("192.168.1.10", 14280, &tok, "My PC");
        assert!(uri.starts_with("mienna://pair?host=192.168.1.10&port=14280&token="));
        let svg = render_qr_svg(&uri);
        assert!(svg.contains("<svg"));
        assert!(svg.contains("</svg>"));
    }
}
