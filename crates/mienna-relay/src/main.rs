use mienna_relay::{build_router, RelayServerConfig};
use tracing_subscriber::EnvFilter;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cfg = RelayServerConfig::from_env();
    std::fs::create_dir_all(&cfg.data_dir)?;

    let bind = cfg.bind_addr.clone();
    tracing::info!(
        bind = %bind,
        data_dir = %cfg.data_dir.display(),
        max_room_mb = cfg.max_room_bytes / (1024 * 1024),
        max_total_mb = cfg.max_total_bytes / (1024 * 1024),
        max_rooms = cfg.max_rooms,
        "mienna-relay starting"
    );

    let router = build_router(cfg);
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("mienna-relay shutting down");
}
