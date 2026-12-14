use std::{
    net::{IpAddr, Ipv4Addr},
    path::PathBuf,
};

use mienna_core::{
    db::Database,
    logging::init_logging,
    server::{start_server, ServerConfig},
};
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = std::env::var("MIENNA_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("_tmp/dev-data"));
    let port: u16 = std::env::var("MIENNA_API_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(14210);

    let _log_guard = init_logging(data_dir.join("logs"))?;
    let db = Database::open(data_dir.join("mienna.db"))?;

    let mut handle = start_server(
        db,
        ServerConfig {
            host: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port,
            cache_dir: Some(data_dir.join("cache")),
        },
    )
    .await?;

    info!(
        api_base_url = %handle.base_url(),
        data_dir = %data_dir.display(),
        "Mienna 独立本地服务运行中，按 Ctrl+C 退出"
    );

    tokio::signal::ctrl_c().await?;
    handle.shutdown();
    info!("Mienna 独立本地服务已停止");
    Ok(())
}
