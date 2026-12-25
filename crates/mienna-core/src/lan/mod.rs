pub mod firewall;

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
        .map(|host| format!("Mienna ({host})"))
        .unwrap_or_else(|| "Mienna".to_string())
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

/// 判断是否为 RFC 2544 基准测试网段（198.18.0.0/15），Clash/Mihomo/sing-box 等 TUN 默认使用该网段。
fn is_benchmark_or_fake_tun_ip(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

/// 判断是否为 CGNAT 100.64.0.0/10（常见于 Tailscale 等组网虚拟网卡）。
fn is_cgnat_ip(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (b & 0b1100_0000) == 64
}

/// 判断 IPv4 地址是否具备作为局域网访问地址的基本条件。
fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_unspecified()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_multicast()
        && !ip.is_broadcast()
        && !is_benchmark_or_fake_tun_ip(ip)
}

const IF_TYPE_ETHERNET: u32 = 6;
const IF_TYPE_PROP_VIRTUAL: u32 = 53;
const IF_TYPE_IEEE80211: u32 = 71;
const IF_TYPE_SOFTWARE_LOOPBACK: u32 = 24;
const IF_TYPE_TUNNEL: u32 = 131;

#[derive(Debug, Clone)]
struct LanInterfaceCandidate {
    ip: Ipv4Addr,
    prefix_len: u8,
    friendly_name: String,
    description: String,
    if_type: u32,
    has_gateway: bool,
    metric: u32,
}

fn has_tun_or_tap_token(text_lower: &str) -> bool {
    text_lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .any(|tok| {
            matches!(tok, "tun" | "tap" | "utun" | "vpn" | "wsl" | "wg")
                || tok
                    .strip_prefix("tun")
                    .or_else(|| tok.strip_prefix("utun"))
                    .or_else(|| tok.strip_prefix("tap"))
                    .or_else(|| tok.strip_prefix("wg"))
                    .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
        })
}

fn is_virtual_or_tunnel_adapter(friendly_name: &str, description: &str, if_type: u32) -> bool {
    if matches!(if_type, IF_TYPE_TUNNEL | IF_TYPE_PROP_VIRTUAL | IF_TYPE_SOFTWARE_LOOPBACK) {
        return true;
    }

    let combined = format!("{} {}", friendly_name, description).to_lowercase();
    const SUBSTRINGS: &[&str] = &[
        "mihomo",
        "clash",
        "wintun",
        "sing-box",
        "singbox",
        "flclash",
        "v2ray",
        "nekoray",
        "wireguard",
        "openvpn",
        "nordlynx",
        "mullvad",
        "tailscale",
        "zerotier",
        "radmin",
        "hamachi",
        "vethernet",
        "hyper-v",
        "docker",
        "vmware",
        "virtualbox",
        "vbox",
        "virtual",
        "loopback",
        "bluetooth",
        "蓝牙",
        "npcap",
        "tunnel",
        "tap-windows",
        "km-test",
    ];
    if SUBSTRINGS.iter().any(|kw| combined.contains(kw)) {
        return true;
    }
    has_tun_or_tap_token(&combined)
}

fn score_lan_candidate(c: &LanInterfaceCandidate, udp_probe_ip: Option<Ipv4Addr>) -> i32 {
    let is_virtual = is_virtual_or_tunnel_adapter(&c.friendly_name, &c.description, c.if_type);
    // /30、/31、/32 绝大多数为 TUN/VPN 点对点虚拟接口（如 172.19.0.1/30、198.18.0.1/30）
    let is_point_to_point = c.prefix_len >= 30;
    let is_physical_lan = !is_virtual && !is_point_to_point;

    let mut score = 0i32;

    if is_physical_lan {
        score += 1000;
        if matches!(c.if_type, IF_TYPE_ETHERNET | IF_TYPE_IEEE80211) {
            score += 200;
        }
        if c.has_gateway {
            score += 300;
        }
    } else {
        score -= 500;
        if is_virtual && is_point_to_point {
            score -= 200;
        }
    }

    let octets = c.ip.octets();
    if octets[0] == 192 && octets[1] == 168 {
        score += 150;
    } else if octets[0] == 10 {
        score += 120;
    } else if octets[0] == 172 && (16..=31).contains(&octets[1]) {
        score += 100;
    } else if is_cgnat_ip(c.ip) {
        score += 40;
    } else {
        score += 20;
    }

    // 仅当系统默认路由出口命中真实物理网卡时加分，用来在双物理网卡（有线+无线）间选出主路由出口
    if is_physical_lan && udp_probe_ip == Some(c.ip) {
        score += 80;
    }

    score
}

fn select_lan_ips(
    candidates: &[LanInterfaceCandidate],
    udp_probe_ip: Option<Ipv4Addr>,
) -> Vec<Ipv4Addr> {
    let mut scored: Vec<(i32, bool, u32, Ipv4Addr)> = candidates
        .iter()
        .filter(|c| is_usable_lan_ipv4(c.ip))
        .map(|c| {
            let is_virtual =
                is_virtual_or_tunnel_adapter(&c.friendly_name, &c.description, c.if_type)
                    || c.prefix_len >= 30;
            (score_lan_candidate(c, udp_probe_ip), is_virtual, c.metric, c.ip)
        })
        .collect();

    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    // 若已找到真实物理局域网网卡，优先仅展示物理局域网地址，避免虚拟网卡干扰候选列表
    let has_physical = scored.iter().any(|(_, is_virtual, _, _)| !*is_virtual);
    let mut result = Vec::new();
    for (_, is_virtual, _, ip) in scored {
        if has_physical && is_virtual {
            continue;
        }
        if !result.contains(&ip) {
            result.push(ip);
        }
    }

    if result.is_empty() {
        if let Some(ip) = udp_probe_ip.filter(|ip| is_usable_lan_ipv4(*ip)) {
            result.push(ip);
        }
    }

    result
}

fn probe_udp_local_ip(target: &str) -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect(target).ok()?;
    match socket.local_addr().ok()? {
        SocketAddr::V4(v4) => {
            let ip = *v4.ip();
            is_usable_lan_ipv4(ip).then_some(ip)
        }
        SocketAddr::V6(_) => None,
    }
}

#[cfg(windows)]
fn enumerate_lan_candidates() -> Vec<LanInterfaceCandidate> {
    use std::mem::{align_of, size_of};
    use std::ptr;
    use windows_sys::Win32::{
        Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS},
        NetworkManagement::{
            IpHelper::{
                GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, GAA_FLAG_SKIP_ANYCAST,
                GAA_FLAG_SKIP_DNS_SERVER, GAA_FLAG_SKIP_MULTICAST, IP_ADAPTER_ADDRESSES_LH,
            },
            Ndis::IfOperStatusUp,
        },
        Networking::WinSock::{AF_INET, SOCKADDR_IN},
    };

    unsafe fn pwstr_to_string(ptr: *const u16) -> String {
        if ptr.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while len < 1024 && *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }

    let flags = GAA_FLAG_SKIP_ANYCAST
        | GAA_FLAG_SKIP_MULTICAST
        | GAA_FLAG_SKIP_DNS_SERVER
        | GAA_FLAG_INCLUDE_GATEWAYS;

    let mut buf_len: u32 = 16 * 1024;
    let mut aligned_buf: Vec<u64> = Vec::new();
    debug_assert!(align_of::<u64>() >= align_of::<IP_ADAPTER_ADDRESSES_LH>());

    let mut succeeded = false;
    for _ in 0..3 {
        let words = ((buf_len as usize) + size_of::<u64>() - 1) / size_of::<u64>();
        aligned_buf.resize(words.max(1), 0);
        let ret = unsafe {
            GetAdaptersAddresses(
                AF_INET as u32,
                flags,
                ptr::null(),
                aligned_buf.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH,
                &mut buf_len,
            )
        };
        if ret == ERROR_SUCCESS {
            succeeded = true;
            break;
        }
        if ret != ERROR_BUFFER_OVERFLOW {
            break;
        }
    }

    if !succeeded {
        return Vec::new();
    }

    let mut candidates = Vec::new();
    let mut adapter_ptr = aligned_buf.as_ptr() as *const IP_ADAPTER_ADDRESSES_LH;

    while !adapter_ptr.is_null() {
        let adapter = unsafe { &*adapter_ptr };
        adapter_ptr = adapter.Next;

        if adapter.OperStatus != IfOperStatusUp {
            continue;
        }

        let friendly_name = unsafe { pwstr_to_string(adapter.FriendlyName) };
        let description = unsafe { pwstr_to_string(adapter.Description) };

        let mut has_gateway = false;
        let mut gw_ptr = adapter.FirstGatewayAddress;
        while !gw_ptr.is_null() {
            let gw = unsafe { &*gw_ptr };
            gw_ptr = gw.Next;
            if !gw.Address.lpSockaddr.is_null()
                && (gw.Address.iSockaddrLength as usize) >= size_of::<SOCKADDR_IN>()
            {
                let sa = unsafe { ptr::read_unaligned(gw.Address.lpSockaddr as *const SOCKADDR_IN) };
                if sa.sin_family == AF_INET {
                    let gw_ip = Ipv4Addr::from(u32::from_be(unsafe { sa.sin_addr.S_un.S_addr }));
                    if !gw_ip.is_unspecified() {
                        has_gateway = true;
                        break;
                    }
                }
            }
        }

        let mut ua_ptr = adapter.FirstUnicastAddress;
        while !ua_ptr.is_null() {
            let ua = unsafe { &*ua_ptr };
            ua_ptr = ua.Next;
            if !ua.Address.lpSockaddr.is_null()
                && (ua.Address.iSockaddrLength as usize) >= size_of::<SOCKADDR_IN>()
            {
                let sa = unsafe { ptr::read_unaligned(ua.Address.lpSockaddr as *const SOCKADDR_IN) };
                if sa.sin_family == AF_INET {
                    let ip = Ipv4Addr::from(u32::from_be(unsafe { sa.sin_addr.S_un.S_addr }));
                    if is_usable_lan_ipv4(ip) {
                        candidates.push(LanInterfaceCandidate {
                            ip,
                            prefix_len: ua.OnLinkPrefixLength,
                            friendly_name: friendly_name.clone(),
                            description: description.clone(),
                            if_type: adapter.IfType,
                            has_gateway,
                            metric: adapter.Ipv4Metric,
                        });
                    }
                }
            }
        }
    }

    candidates
}

#[cfg(not(windows))]
fn enumerate_lan_candidates() -> Vec<LanInterfaceCandidate> {
    let mut candidates = Vec::new();
    for target in ["192.168.1.1:80", "192.168.0.1:80", "10.0.0.1:80", "172.16.0.1:80"] {
        if let Some(ip) = probe_udp_local_ip(target) {
            if !candidates.iter().any(|c: &LanInterfaceCandidate| c.ip == ip) {
                candidates.push(LanInterfaceCandidate {
                    ip,
                    prefix_len: 24,
                    friendly_name: String::new(),
                    description: String::new(),
                    if_type: IF_TYPE_ETHERNET,
                    has_gateway: true,
                    metric: 0,
                });
            }
        }
    }
    candidates
}

/// 探测本机所有可用局域网 IPv4 候选地址（按真实物理局域网优先排序，自动排除 Clash/Mihomo 等 TUN 虚拟网卡）。
pub fn detect_lan_ips() -> Vec<String> {
    let udp_probe_ip = probe_udp_local_ip("192.0.2.1:80");
    let candidates = enumerate_lan_candidates();
    select_lan_ips(&candidates, udp_probe_ip)
        .into_iter()
        .map(|ip| ip.to_string())
        .collect()
}

/// 探测本机首选局域网 IPv4 地址（开启 Clash/Mihomo 等全局 TUN 代理时仍能稳定识别真实局域网网卡）。
pub fn detect_primary_lan_ip() -> String {
    detect_lan_ips()
        .into_iter()
        .next()
        .unwrap_or_else(|| "127.0.0.1".to_string())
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
                device_name: "Mienna".to_string(),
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
                    device_name: "Mienna".to_string(),
                },
                false,
                DEFAULT_LAN_PORT,
                None,
            ),
        };

        let detected_ips = detect_lan_ips();
        let primary_ip = detected_ips
            .first()
            .cloned()
            .unwrap_or_else(|| "127.0.0.1".to_string());
        let mut candidate_urls: Vec<String> = detected_ips
            .into_iter()
            .filter(|ip| ip != "127.0.0.1")
            .take(4)
            .map(|ip| format!("http://{ip}:{bound_port}"))
            .collect();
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

    #[test]
    fn prefers_physical_lan_over_clash_tun_and_virtual_adapters() {
        let candidates = vec![
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(198, 18, 0, 1),
                prefix_len: 30,
                friendly_name: "Mihomo".to_string(),
                description: "Wintun Userspace Tunnel".to_string(),
                if_type: IF_TYPE_PROP_VIRTUAL,
                has_gateway: true,
                metric: 0,
            },
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(172, 19, 0, 1),
                prefix_len: 30,
                friendly_name: "Clash".to_string(),
                description: "sing-box tun".to_string(),
                if_type: IF_TYPE_TUNNEL,
                has_gateway: true,
                metric: 1,
            },
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(172, 24, 16, 1),
                prefix_len: 20,
                friendly_name: "vEthernet (WSL)".to_string(),
                description: "Hyper-V Virtual Ethernet Adapter".to_string(),
                if_type: IF_TYPE_ETHERNET,
                has_gateway: false,
                metric: 15,
            },
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(169, 254, 123, 197),
                prefix_len: 16,
                friendly_name: "以太网 3".to_string(),
                description: "Realtek PCIe GbE".to_string(),
                if_type: IF_TYPE_ETHERNET,
                has_gateway: false,
                metric: 25,
            },
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(192, 168, 1, 109),
                prefix_len: 24,
                friendly_name: "WLAN 2".to_string(),
                description: "Intel(R) Wi-Fi 6 AX201".to_string(),
                if_type: IF_TYPE_IEEE80211,
                has_gateway: true,
                metric: 35,
            },
        ];

        // 即使 UDP 探测被 TUN 劫持到 198.18.0.1，也必须选出真实局域网 IP
        let selected = select_lan_ips(&candidates, Some(Ipv4Addr::new(198, 18, 0, 1)));
        assert_eq!(selected, vec![Ipv4Addr::new(192, 168, 1, 109)]);
    }

    #[test]
    fn falls_back_to_tailscale_when_only_overlay_network_exists() {
        let candidates = vec![
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(198, 18, 0, 1),
                prefix_len: 30,
                friendly_name: "Mihomo".to_string(),
                description: "Wintun Userspace Tunnel".to_string(),
                if_type: IF_TYPE_PROP_VIRTUAL,
                has_gateway: true,
                metric: 0,
            },
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(100, 92, 15, 8),
                prefix_len: 32,
                friendly_name: "Tailscale".to_string(),
                description: "Tailscale Tunnel".to_string(),
                if_type: IF_TYPE_PROP_VIRTUAL,
                has_gateway: false,
                metric: 5,
            },
        ];

        let selected = select_lan_ips(&candidates, None);
        assert_eq!(selected, vec![Ipv4Addr::new(100, 92, 15, 8)]);
    }

    #[test]
    fn prefers_udp_default_route_among_multiple_physical_lan_adapters() {
        let candidates = vec![
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(192, 168, 1, 109),
                prefix_len: 24,
                friendly_name: "WLAN 2".to_string(),
                description: "Intel Wi-Fi 6".to_string(),
                if_type: IF_TYPE_IEEE80211,
                has_gateway: true,
                metric: 35,
            },
            LanInterfaceCandidate {
                ip: Ipv4Addr::new(192, 168, 1, 88),
                prefix_len: 24,
                friendly_name: "以太网".to_string(),
                description: "Realtek PCIe 2.5GbE".to_string(),
                if_type: IF_TYPE_ETHERNET,
                has_gateway: true,
                metric: 25,
            },
        ];

        let selected = select_lan_ips(&candidates, Some(Ipv4Addr::new(192, 168, 1, 109)));
        assert_eq!(
            selected,
            vec![Ipv4Addr::new(192, 168, 1, 109), Ipv4Addr::new(192, 168, 1, 88)]
        );
    }

    #[test]
    fn rejects_fake_tun_range_and_detects_live_non_tun_ip() {
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 19, 255, 254)));
        assert!(is_usable_lan_ipv4(Ipv4Addr::new(192, 168, 1, 109)));
        assert!(!is_virtual_or_tunnel_adapter(
            "WLAN 2",
            "Intel(R) Wi-Fi 6 AX201",
            IF_TYPE_IEEE80211
        ));
        assert!(is_virtual_or_tunnel_adapter(
            "Mihomo",
            "Wintun Userspace Tunnel",
            IF_TYPE_ETHERNET
        ));

        // 实时探测绝不应返回 Clash TUN 网段
        let live_ip = detect_primary_lan_ip();
        assert!(!live_ip.starts_with("198.18."), "live_ip 不应为 TUN 地址: {live_ip}");
        assert!(!live_ip.starts_with("198.19."), "live_ip 不应为 TUN 地址: {live_ip}");
    }
}
