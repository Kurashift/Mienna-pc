use serde::{Deserialize, Serialize};

#[cfg(target_os = "windows")]
const MIENNA_FIREWALL_RULE_NAME: &str = "Mienna LAN Sync";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FirewallHealthStatus {
    /// 当前网络环境下防火墙已放行或未开启拦截，无需用户操作。
    Allowed,
    /// 当前网络配置档（如专用/公用网络）缺少针对 Mienna 的入站放行规则。
    MissingAllowRule,
    /// 存在显式阻止 Mienna 入站的 Block 规则（优先级高于 Allow）。
    BlockedByRule,
    /// 无法确定（如服务未运行、无有效局域网网卡、精简系统等），前端保持静默不误报。
    Unknown,
    /// 非 Windows 平台，不适用。
    NotApplicable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LanFirewallStatus {
    pub status: FirewallHealthStatus,
    pub needs_action: bool,
    /// 对应主局域网网卡的网络类别："private" | "public" | "domain" | None
    pub network_profile: Option<String>,
    pub interface_alias: Option<String>,
    pub exe_path: Option<String>,
    pub port: u16,
    /// 仅在 `needs_action == true` 时提供面向用户的一句话简明提示。
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LanFirewallAllowResult {
    /// 用户是否在系统 UAC 确认框点了「取消」。
    pub cancelled: bool,
    pub status: LanFirewallStatus,
}

/// 纯数据快照，用于将 Windows 防火墙判定逻辑与系统调用解耦，确保所有边界条件可单测覆盖。
#[derive(Debug, Clone, Default, Deserialize)]
pub(crate) struct FirewallProbeSnapshot {
    pub ok: bool,
    pub interface_alias: Option<String>,
    pub network_profile: Option<String>,
    pub firewall_enabled: Option<bool>,
    pub default_inbound_action: Option<String>,
    pub has_allow_rule: bool,
    pub has_block_rule: bool,
}

pub(crate) fn profile_label_zh(profile: Option<&str>) -> &'static str {
    match profile.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("private") => "专用网络",
        Some("public") => "公用网络",
        Some("domain") => "域网络",
        _ => "当前网络",
    }
}

/// 严格按 Windows 防火墙生效优先级评估是否拦截入站：
/// 1. 查询失败或未定位到局域网网卡 -> Unknown（宁静默不误报）
/// 2. 对应 Profile 防火墙未启用 -> Allowed
/// 3. 存在显式入站 Block 规则 -> BlockedByRule（Windows 中 Block 优先于 Allow）
/// 4. 存在匹配 Allow 规则，或默认入站明确为 Allow -> Allowed
/// 5. 否则（默认入站为 Block / NotConfigured 且缺少 Allow 规则）-> MissingAllowRule
pub(crate) fn evaluate_firewall_snapshot(
    snap: &FirewallProbeSnapshot,
    exe_path: Option<String>,
    port: u16,
) -> LanFirewallStatus {
    let profile_norm = snap
        .network_profile
        .as_deref()
        .and_then(normalize_profile_name)
        .map(str::to_string);

    if !snap.ok || profile_norm.is_none() {
        return LanFirewallStatus {
            status: FirewallHealthStatus::Unknown,
            needs_action: false,
            network_profile: profile_norm,
            interface_alias: snap.interface_alias.clone(),
            exe_path,
            port,
            summary: None,
        };
    }

    if snap.firewall_enabled == Some(false) {
        return LanFirewallStatus {
            status: FirewallHealthStatus::Allowed,
            needs_action: false,
            network_profile: profile_norm,
            interface_alias: snap.interface_alias.clone(),
            exe_path,
            port,
            summary: None,
        };
    }

    if snap.has_block_rule {
        return LanFirewallStatus {
            status: FirewallHealthStatus::BlockedByRule,
            needs_action: true,
            network_profile: profile_norm,
            interface_alias: snap.interface_alias.clone(),
            exe_path,
            port,
            summary: Some(
                "Windows 防火墙存在针对 Mienna 的拦截规则，手机无法连接".to_string(),
            ),
        };
    }

    let default_is_allow = snap
        .default_inbound_action
        .as_deref()
        .map(|s| s.eq_ignore_ascii_case("allow"))
        .unwrap_or(false);

    if snap.has_allow_rule || default_is_allow {
        return LanFirewallStatus {
            status: FirewallHealthStatus::Allowed,
            needs_action: false,
            network_profile: profile_norm,
            interface_alias: snap.interface_alias.clone(),
            exe_path,
            port,
            summary: None,
        };
    }

    let label = profile_label_zh(profile_norm.as_deref());
    LanFirewallStatus {
        status: FirewallHealthStatus::MissingAllowRule,
        needs_action: true,
        network_profile: profile_norm,
        interface_alias: snap.interface_alias.clone(),
        exe_path,
        port,
        summary: Some(format!(
            "当前网络为{label}，Windows 防火墙尚未放行 Mienna，手机可能无法连接"
        )),
    }
}

fn normalize_profile_name(raw: &str) -> Option<&'static str> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.starts_with("private") {
        Some("private")
    } else if lower.starts_with("public") {
        Some("public")
    } else if lower.starts_with("domain") {
        Some("domain")
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn current_exe_clean_path() -> Option<String> {
    let raw = std::env::current_exe().ok()?;
    let s = raw.to_string_lossy().to_string();
    Some(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string())
}

#[cfg(target_os = "windows")]
fn is_loopback_or_empty(ip: &str) -> bool {
    let trimmed = ip.trim();
    trimmed.is_empty() || trimmed == "127.0.0.1" || trimmed == "0.0.0.0"
}

/// 只读检查当前主局域网网卡配置档下的 Windows 防火墙状态（无需管理员权限，无弹窗）。
#[cfg(target_os = "windows")]
pub fn inspect_lan_firewall(primary_ip: &str, port: u16) -> LanFirewallStatus {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let exe_path = current_exe_clean_path();

    if is_loopback_or_empty(primary_ip) || exe_path.is_none() {
        return LanFirewallStatus {
            status: FirewallHealthStatus::Unknown,
            needs_action: false,
            network_profile: None,
            interface_alias: None,
            exe_path,
            port,
            summary: None,
        };
    }

    let exe_str = exe_path.clone().unwrap_or_default();

    const INSPECT_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $ip = $env:MIENNA_FW_IP
    $portNum = [int]$env:MIENNA_FW_PORT
    $exeRaw = $env:MIENNA_FW_EXE
    $exeNorm = [System.IO.Path]::GetFullPath($exeRaw).ToLowerInvariant()

    $ipObj = Get-NetIPAddress -IPAddress $ip -AddressFamily IPv4 -ErrorAction Stop | Select-Object -First 1
    if (-not $ipObj) {
        @{ ok = $false } | ConvertTo-Json -Compress
        exit 0
    }
    $ifaceAlias = $ipObj.InterfaceAlias
    $conn = Get-NetConnectionProfile -InterfaceIndex $ipObj.InterfaceIndex -ErrorAction Stop | Select-Object -First 1
    if (-not $conn) {
        @{ ok = $false; interface_alias = $ifaceAlias } | ConvertTo-Json -Compress
        exit 0
    }

    $catRaw = [string]$conn.NetworkCategory
    $profileName = if ($catRaw -like 'Private*') { 'Private' } elseif ($catRaw -like 'Domain*') { 'Domain' } else { 'Public' }
    $fwProfile = Get-NetFirewallProfile -Name $profileName -ErrorAction Stop

    function Test-RuleMatchesProfile($ruleProfile, $targetProfile) {
        $s = [string]$ruleProfile
        if ([string]::IsNullOrWhiteSpace($s)) { return $false }
        return ($s -match '\bAny\b') -or ($s -match ("\b" + [regex]::Escape($targetProfile) + "\b"))
    }

    function Test-PortMatches($localPorts, $targetPort) {
        if ($null -eq $localPorts) { return $true }
        foreach ($p in @($localPorts)) {
            $ps = ([string]$p).Trim()
            if ($ps -eq '' -or $ps -eq 'Any') { return $true }
            if ($ps -eq ([string]$targetPort)) { return $true }
            if ($ps -match '^(\d+)-(\d+)$') {
                $lo = [int]$Matches[1]; $hi = [int]$Matches[2]
                if ($targetPort -ge $lo -and $targetPort -le $hi) { return $true }
            }
        }
        return $false
    }

    function Test-ProtoMatchesTcp($proto) {
        $p = ([string]$proto).Trim()
        return ($p -eq '' -or $p -eq 'Any' -or $p -eq 'TCP' -or $p -eq '6')
    }

    $hasAllow = $false
    $hasBlock = $false

    # 1. 按程序路径匹配规则（快速过滤）
    $appFilters = Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object {
        $prog = $_.Program
        if ([string]::IsNullOrWhiteSpace($prog) -or $prog -eq 'Any') { return $false }
        $expanded = [Environment]::ExpandEnvironmentVariables($prog).Trim()
        try {
            $full = [System.IO.Path]::GetFullPath($expanded).ToLowerInvariant()
            return $full -eq $exeNorm
        } catch {
            return $expanded.ToLowerInvariant() -eq $exeNorm
        }
    }

    foreach ($af in @($appFilters)) {
        $rule = Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $af -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $rule) { continue }
        if ($rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound') { continue }
        if (-not (Test-RuleMatchesProfile $rule.Profile $profileName)) { continue }
        $pf = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($pf -and (-not (Test-ProtoMatchesTcp $pf.Protocol) -or -not (Test-PortMatches $pf.LocalPort $portNum))) {
            continue
        }
        if ($rule.Action -eq 'Block') { $hasBlock = $true }
        elseif ($rule.Action -eq 'Allow') { $hasAllow = $true }
    }

    # 2. 按端口匹配通用规则（针对用户手动添加的端口放行/拦截规则）
    $portFilters = Get-NetFirewallPortFilter -ErrorAction SilentlyContinue | Where-Object {
        (Test-ProtoMatchesTcp $_.Protocol) -and
        ($_.LocalPort -ne $null) -and
        ((@($_.LocalPort) -notcontains 'Any') -and (Test-PortMatches $_.LocalPort $portNum))
    }

    foreach ($pf in @($portFilters)) {
        $rule = Get-NetFirewallRule -AssociatedNetFirewallPortFilter $pf -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $rule) { continue }
        if ($rule.Enabled -ne 'True' -or $rule.Direction -ne 'Inbound') { continue }
        if (-not (Test-RuleMatchesProfile $rule.Profile $profileName)) { continue }
        $af = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($af -and -not [string]::IsNullOrWhiteSpace($af.Program) -and $af.Program -ne 'Any') {
            $expanded = [Environment]::ExpandEnvironmentVariables($af.Program).Trim()
            $matchesExe = $false
            try {
                $matchesExe = ([System.IO.Path]::GetFullPath($expanded).ToLowerInvariant() -eq $exeNorm)
            } catch {
                $matchesExe = ($expanded.ToLowerInvariant() -eq $exeNorm)
            }
            if (-not $matchesExe) { continue }
        }
        if ($rule.Action -eq 'Block') { $hasBlock = $true }
        elseif ($rule.Action -eq 'Allow') { $hasAllow = $true }
    }

    @{
        ok = $true
        interface_alias = $ifaceAlias
        network_profile = $profileName.ToLowerInvariant()
        firewall_enabled = ([string]$fwProfile.Enabled -eq 'True')
        default_inbound_action = [string]$fwProfile.DefaultInboundAction
        has_allow_rule = $hasAllow
        has_block_rule = $hasBlock
    } | ConvertTo-Json -Compress
} catch {
    @{ ok = $false } | ConvertTo-Json -Compress
}
"#;

    let encoded = encode_powershell_utf16_base64(INSPECT_SCRIPT);
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded,
        ])
        .env("MIENNA_FW_IP", primary_ip)
        .env("MIENNA_FW_PORT", port.to_string())
        .env("MIENNA_FW_EXE", &exe_str)
        .creation_flags(CREATE_NO_WINDOW)
        .output();

    let Ok(out) = output else {
        return LanFirewallStatus {
            status: FirewallHealthStatus::Unknown,
            needs_action: false,
            network_profile: None,
            interface_alias: None,
            exe_path,
            port,
            summary: None,
        };
    };

    let stdout = String::from_utf8_lossy(&out.stdout);
    let json_line = stdout
        .lines()
        .rev()
        .find(|line| line.trim().starts_with('{'))
        .unwrap_or("");

    let snap: FirewallProbeSnapshot = serde_json::from_str(json_line).unwrap_or_default();
    evaluate_firewall_snapshot(&snap, exe_path, port)
}

#[cfg(not(target_os = "windows"))]
pub fn inspect_lan_firewall(_primary_ip: &str, port: u16) -> LanFirewallStatus {
    LanFirewallStatus {
        status: FirewallHealthStatus::NotApplicable,
        needs_action: false,
        network_profile: None,
        interface_alias: None,
        exe_path: None,
        port,
        summary: None,
    }
}

#[cfg(target_os = "windows")]
fn encode_powershell_utf16_base64(script: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < bytes.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

#[cfg(target_os = "windows")]
fn escape_ps_single_quoted(s: &str) -> String {
    s.replace('\'', "''")
}

/// 发起标准 Windows UAC 提权，为当前 `mienna.exe` 幂等补齐专用+公用网络 TCP 入站放行规则，
/// 并移除针对同一程序的冲突 Block 规则；完成后立即复检并返回最新防火墙状态。
#[cfg(target_os = "windows")]
pub fn allow_lan_firewall_elevated(primary_ip: &str, port: u16) -> Result<LanFirewallAllowResult, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let exe_path = current_exe_clean_path()
        .ok_or_else(|| "无法获取当前 Mienna 可执行文件路径".to_string())?;
    let exe_ps = escape_ps_single_quoted(&exe_path);
    let rule_name_ps = escape_ps_single_quoted(MIENNA_FIREWALL_RULE_NAME);

    let elevated_script = format!(
        r#"
$ErrorActionPreference = 'Stop'
$exe = '{exe_ps}'
$exeNorm = [System.IO.Path]::GetFullPath($exe).ToLowerInvariant()
$ruleName = '{rule_name_ps}'

# 1. 移除同路径下可能覆盖 Allow 的入站 Block 规则
$appFilters = Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object {{
    $prog = $_.Program
    if ([string]::IsNullOrWhiteSpace($prog) -or $prog -eq 'Any') {{ return $false }}
    $expanded = [Environment]::ExpandEnvironmentVariables($prog).Trim()
    try {{ [System.IO.Path]::GetFullPath($expanded).ToLowerInvariant() -eq $exeNorm }} catch {{ $expanded.ToLowerInvariant() -eq $exeNorm }}
}}
foreach ($af in @($appFilters)) {{
    $r = Get-NetFirewallRule -AssociatedNetFirewallApplicationFilter $af -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($r -and $r.Direction -eq 'Inbound' -and $r.Action -eq 'Block') {{
        Remove-NetFirewallRule -Name $r.Name -ErrorAction SilentlyContinue
    }}
}}

# 2. 幂等重建 Mienna 专用+公用网络 TCP 入站放行规则
Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -Program $exe -Profile Private,Public -Enabled True | Out-Null
"#
    );

    let encoded = encode_powershell_utf16_base64(&elevated_script);
    let launcher = format!(
        r#"
try {{
    $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', '{encoded}')
    if ($p.ExitCode -eq 0) {{
        Write-Output 'OK'
    }} else {{
        Write-Output ('FAIL:' + $p.ExitCode)
    }}
}} catch {{
    $msg = $_.Exception.Message
    if ($msg -match 'canceled|cancelled|1223|取消') {{
        Write-Output 'CANCELLED'
    }} else {{
        Write-Output ('ERROR:' + $msg)
    }}
}}
"#
    );

    let encoded_launcher = encode_powershell_utf16_base64(&launcher);
    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded_launcher,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("启动防火墙放行命令失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let cancelled = stdout.contains("CANCELLED");

    if !cancelled && !stdout.contains("OK") {
        return Err("未能完成防火墙放行，请确认已允许系统管理员权限".to_string());
    }

    let status = inspect_lan_firewall(primary_ip, port);
    Ok(LanFirewallAllowResult { cancelled, status })
}

#[cfg(not(target_os = "windows"))]
pub fn allow_lan_firewall_elevated(_primary_ip: &str, port: u16) -> Result<LanFirewallAllowResult, String> {
    Ok(LanFirewallAllowResult {
        cancelled: false,
        status: inspect_lan_firewall("", port),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_allow_rule_on_private_wifi_with_not_configured_default_requires_action() {
        let snap = FirewallProbeSnapshot {
            ok: true,
            interface_alias: Some("WLAN 2".to_string()),
            network_profile: Some("private".to_string()),
            firewall_enabled: Some(true),
            default_inbound_action: Some("NotConfigured".to_string()),
            has_allow_rule: false,
            has_block_rule: false,
        };
        let res = evaluate_firewall_snapshot(&snap, Some("C:\\Mienna\\mienna.exe".to_string()), 14280);
        assert_eq!(res.status, FirewallHealthStatus::MissingAllowRule);
        assert!(res.needs_action);
        assert!(res.summary.as_deref().unwrap_or("").contains("专用网络"));
    }

    #[test]
    fn block_rule_overrides_allow_rule() {
        let snap = FirewallProbeSnapshot {
            ok: true,
            interface_alias: Some("WLAN 2".to_string()),
            network_profile: Some("private".to_string()),
            firewall_enabled: Some(true),
            default_inbound_action: Some("Block".to_string()),
            has_allow_rule: true,
            has_block_rule: true,
        };
        let res = evaluate_firewall_snapshot(&snap, None, 14280);
        assert_eq!(res.status, FirewallHealthStatus::BlockedByRule);
        assert!(res.needs_action);
        assert!(res.summary.as_deref().unwrap_or("").contains("拦截规则"));
    }

    #[test]
    fn disabled_firewall_does_not_false_positive() {
        let snap = FirewallProbeSnapshot {
            ok: true,
            interface_alias: Some("WLAN 2".to_string()),
            network_profile: Some("private".to_string()),
            firewall_enabled: Some(false),
            default_inbound_action: Some("Block".to_string()),
            has_allow_rule: false,
            has_block_rule: true,
        };
        let res = evaluate_firewall_snapshot(&snap, None, 14280);
        assert_eq!(res.status, FirewallHealthStatus::Allowed);
        assert!(!res.needs_action);
        assert!(res.summary.is_none());
    }

    #[test]
    fn allow_rule_present_without_block_is_allowed() {
        let snap = FirewallProbeSnapshot {
            ok: true,
            interface_alias: Some("WLAN 2".to_string()),
            network_profile: Some("public".to_string()),
            firewall_enabled: Some(true),
            default_inbound_action: Some("NotConfigured".to_string()),
            has_allow_rule: true,
            has_block_rule: false,
        };
        let res = evaluate_firewall_snapshot(&snap, None, 14280);
        assert_eq!(res.status, FirewallHealthStatus::Allowed);
        assert!(!res.needs_action);
    }

    #[test]
    fn default_inbound_allow_without_block_is_allowed() {
        let snap = FirewallProbeSnapshot {
            ok: true,
            interface_alias: Some("Ethernet".to_string()),
            network_profile: Some("private".to_string()),
            firewall_enabled: Some(true),
            default_inbound_action: Some("Allow".to_string()),
            has_allow_rule: false,
            has_block_rule: false,
        };
        let res = evaluate_firewall_snapshot(&snap, None, 14280);
        assert_eq!(res.status, FirewallHealthStatus::Allowed);
        assert!(!res.needs_action);
    }

    #[test]
    fn failed_probe_stays_unknown_and_silent() {
        let snap = FirewallProbeSnapshot {
            ok: false,
            ..Default::default()
        };
        let res = evaluate_firewall_snapshot(&snap, None, 14280);
        assert_eq!(res.status, FirewallHealthStatus::Unknown);
        assert!(!res.needs_action);
        assert!(res.summary.is_none());
    }
}
