#[cfg(windows)]
fn main() {
    use base64::Engine as _;
    use sha2::{Digest, Sha256};
    use std::env;
    use std::fs;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    println!("cargo:rerun-if-env-changed=MIENNA_PAYLOAD_EXE");
    println!("cargo:rerun-if-env-changed=MIENNA_REQUIRE_PAYLOAD");
    println!("cargo:rerun-if-changed=build.rs");

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let workspace_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .to_path_buf();
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    // 1. 嵌入高分辨率 PNG 图标供安装界面使用（零运行期解码）
    let icon_png_path = workspace_root.join("src-tauri/icons/128x128@2x.png");
    println!("cargo:rerun-if-changed={}", icon_png_path.display());
    let icon_png = fs::read(&icon_png_path).expect("读取 src-tauri/icons/128x128@2x.png 失败");
    let icon_data_uri = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&icon_png)
    );
    fs::write(out_dir.join("icon_data_uri.txt"), icon_data_uri).unwrap();

    // 2. 压缩内嵌 mienna.exe 载荷（Zstd 级别 19，高压缩率 + 毫秒级解压）
    let payload_path = env::var("MIENNA_PAYLOAD_EXE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| workspace_root.join("target/release/mienna.exe"));
    let require_payload = env::var("MIENNA_REQUIRE_PAYLOAD")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let zst_out = out_dir.join("mienna.exe.zst");
    let meta_out = out_dir.join("payload_meta.rs");

    if payload_path.is_file() {
        println!("cargo:rerun-if-changed={}", payload_path.display());
        let raw = fs::read(&payload_path).expect("读取 mienna.exe 失败");
        let raw_len = raw.len() as u64;
        let sha256_hex = format!("{:x}", Sha256::digest(&raw));

        // 若上次构建已针对同一份 SHA-256 压过，跳过耗时重复压缩
        let cache_marker = out_dir.join("payload.sha256");
        let need_compress = !zst_out.is_file()
            || fs::read_to_string(&cache_marker).ok().as_deref() != Some(sha256_hex.as_str());
        if need_compress {
            let compressed = zstd::encode_all(raw.as_slice(), 19).expect("Zstd 压缩 mienna.exe 失败");
            fs::write(&zst_out, compressed).unwrap();
            fs::write(&cache_marker, &sha256_hex).unwrap();
        }

        let meta = format!(
            "pub const HAS_PAYLOAD: bool = true;\npub const PAYLOAD_RAW_SIZE: u64 = {raw_len};\npub const PAYLOAD_SHA256: &str = \"{sha256_hex}\";\n"
        );
        fs::write(&meta_out, meta).unwrap();
    } else if require_payload {
        panic!(
            "MIENNA_REQUIRE_PAYLOAD=1 已启用，但未找到主程序可执行文件：{}。请先执行 pnpm tauri build --no-bundle。",
            payload_path.display()
        );
    } else {
        fs::write(&zst_out, []).unwrap();
        fs::write(
            &meta_out,
            "pub const HAS_PAYLOAD: bool = false;\npub const PAYLOAD_RAW_SIZE: u64 = 0;\npub const PAYLOAD_SHA256: &str = \"\";\n",
        )
        .unwrap();
    }

    // 3. 嵌入 Windows 图标、PerMonitorV2 高 DPI 清单与版本信息
    let icon_ico = workspace_root.join("src-tauri/icons/icon.ico");
    println!("cargo:rerun-if-changed={}", icon_ico.display());

    let pkg_version = env::var("CARGO_PKG_VERSION").unwrap_or_else(|_| "0.1.3".to_string());
    let ver_nums: Vec<u16> = pkg_version
        .split('.')
        .filter_map(|s| s.parse::<u16>().ok())
        .collect();
    let v1 = ver_nums.first().copied().unwrap_or(0);
    let v2 = ver_nums.get(1).copied().unwrap_or(1);
    let v3 = ver_nums.get(2).copied().unwrap_or(0);
    let v4 = ver_nums.get(3).copied().unwrap_or(0);

    let app_manifest = out_dir.join("mienna-setup.manifest");
    fs::write(
        &app_manifest,
        format!(
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="{v1}.{v2}.{v3}.{v4}" processorArchitecture="amd64" name="Kurashift.Mienna.Setup" type="win32"/>
  <description>Mienna Installer</description>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
    </windowsSettings>
  </application>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
</assembly>
"#
        ),
    )
    .unwrap();

    let rc_path = out_dir.join("mienna-setup.rc");
    let mut rc = fs::File::create(&rc_path).unwrap();
    let ico_esc = icon_ico.to_string_lossy().replace('\\', "\\\\");
    let manifest_esc = app_manifest.to_string_lossy().replace('\\', "\\\\");
    writeln!(
        rc,
        r#"#pragma code_page(65001)
1 ICON "{ico_esc}"
1 24 "{manifest_esc}"

1 VERSIONINFO
FILEVERSION {v1},{v2},{v3},{v4}
PRODUCTVERSION {v1},{v2},{v3},{v4}
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "080404B0"
    BEGIN
      VALUE "CompanyName", "Kurashift"
      VALUE "FileDescription", "Mienna 安装程序"
      VALUE "FileVersion", "{pkg_version}"
      VALUE "InternalName", "mienna-setup"
      VALUE "LegalCopyright", "Copyright (C) 2026 Kurashift"
      VALUE "OriginalFilename", "Mienna-{pkg_version}-windows-x64-setup.exe"
      VALUE "ProductName", "Mienna"
      VALUE "ProductVersion", "{pkg_version}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0804, 1200
  END
END
"#
    )
    .unwrap();

    embed_resource::compile(&rc_path, embed_resource::NONE)
        .manifest_optional()
        .unwrap();
}

#[cfg(not(windows))]
fn main() {}
