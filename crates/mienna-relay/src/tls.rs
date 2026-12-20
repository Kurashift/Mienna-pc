use std::{
    fs,
    io::Cursor,
    net::IpAddr,
    path::Path,
    sync::Arc,
};

use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, SanType};
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use sha2::{Digest, Sha256};

pub struct LoadedTls {
    pub server_config: Arc<rustls::ServerConfig>,
    pub cert_sha256_hex: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// 加载或首次自动生成自签 ECDSA P-256 TLS 证书，并把 64 位 SHA-256 指纹写入 `tls/pin.txt`。
pub fn load_or_generate_tls(
    data_dir: &Path,
    public_host: Option<&str>,
) -> Result<LoadedTls, Box<dyn std::error::Error>> {
    let tls_dir = data_dir.join("tls");
    fs::create_dir_all(&tls_dir)?;

    let cert_path = tls_dir.join("cert.pem");
    let key_path = tls_dir.join("key.pem");
    let pin_path = tls_dir.join("pin.txt");

    if !cert_path.exists() || !key_path.exists() {
        let mut params = CertificateParams::default();
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, "mienna-relay");
        params.distinguished_name = dn;
        params.subject_alt_names.push(SanType::DnsName("localhost".try_into()?));
        params.subject_alt_names.push(SanType::IpAddress("127.0.0.1".parse()?));
        params.subject_alt_names.push(SanType::IpAddress("::1".parse()?));

        if let Some(host) = public_host.map(str::trim).filter(|s| !s.is_empty()) {
            if let Ok(ip) = host.parse::<IpAddr>() {
                params.subject_alt_names.push(SanType::IpAddress(ip));
            } else if let Ok(dns) = host.try_into() {
                params.subject_alt_names.push(SanType::DnsName(dns));
            }
        }

        let key_pair = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
        let cert = params.self_signed(&key_pair)?;
        let cert_pem = cert.pem();
        let key_pem = key_pair.serialize_pem();

        fs::write(&cert_path, cert_pem)?;
        fs::write(&key_path, key_pem)?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
        }
    }

    let cert_pem_bytes = fs::read(&cert_path)?;
    let key_pem_bytes = fs::read(&key_path)?;

    let certs: Vec<CertificateDer<'static>> =
        rustls_pemfile::certs(&mut Cursor::new(&cert_pem_bytes))
            .collect::<Result<Vec<_>, _>>()?;
    let leaf = certs
        .first()
        .ok_or("tls/cert.pem does not contain a valid certificate")?;
    let pin = sha256_hex(leaf.as_ref());
    fs::write(&pin_path, format!("{pin}\n"))?;

    let key: PrivateKeyDer<'static> =
        rustls_pemfile::private_key(&mut Cursor::new(&key_pem_bytes))?
            .ok_or("tls/key.pem does not contain a valid private key")?;

    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut server_config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    server_config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

    Ok(LoadedTls {
        server_config: Arc::new(server_config),
        cert_sha256_hex: pin,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn generates_and_reloads_stable_self_signed_tls_pin() {
        let dir = tempdir().unwrap();
        let first = load_or_generate_tls(dir.path(), Some("69.12.91.97")).unwrap();
        let second = load_or_generate_tls(dir.path(), Some("69.12.91.97")).unwrap();
        assert_eq!(first.cert_sha256_hex, second.cert_sha256_hex);
        assert_eq!(first.cert_sha256_hex.len(), 64);
        assert!(first
            .cert_sha256_hex
            .chars()
            .all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        let saved_pin = fs::read_to_string(dir.path().join("tls/pin.txt")).unwrap();
        assert_eq!(saved_pin.trim(), first.cert_sha256_hex);
    }
}
