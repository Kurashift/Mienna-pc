use axum::extract::Request;
use hyper::body::Incoming;
use hyper_util::{
    rt::{TokioExecutor, TokioIo},
    server::conn::auto::Builder as AutoBuilder,
};
use mienna_relay::{build_router, tls::load_or_generate_tls, RelayServerConfig};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;
use tower::Service;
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

    if std::env::args().any(|a| a == "--print-pin") {
        let loaded = load_or_generate_tls(&cfg.data_dir, cfg.public_host.as_deref())?;
        println!("{}", loaded.cert_sha256_hex);
        return Ok(());
    }

    let bind = cfg.bind_addr.clone();
    let tls_enabled = cfg.tls_enabled;
    let public_host = cfg.public_host.clone();
    let data_dir = cfg.data_dir.clone();

    let router = build_router(cfg.clone());
    let listener = TcpListener::bind(&bind).await?;
    let port = listener.local_addr()?.port();

    if !tls_enabled {
        tracing::info!(
            bind = %bind,
            data_dir = %data_dir.display(),
            tls = false,
            "mienna-relay starting (plain HTTP for reverse proxy)"
        );
        axum::serve(listener, router)
            .with_graceful_shutdown(shutdown_signal())
            .await?;
        return Ok(());
    }

    let loaded_tls = load_or_generate_tls(&data_dir, public_host.as_deref())?;
    let host_display = public_host.as_deref().unwrap_or("<YOUR_SERVER_IP>");
    let pin_url = format!(
        "https://{host_display}:{port}#pin={}",
        loaded_tls.cert_sha256_hex
    );

    tracing::info!(
        bind = %bind,
        data_dir = %data_dir.display(),
        tls = true,
        cert_sha256 = %loaded_tls.cert_sha256_hex,
        url = %pin_url,
        "mienna-relay starting (self-signed TLS + pinned fingerprint)"
    );

    let acceptor = TlsAcceptor::from(loaded_tls.server_config);
    let shutdown = shutdown_signal();
    tokio::pin!(shutdown);

    loop {
        tokio::select! {
            _ = &mut shutdown => {
                break;
            }
            accepted = listener.accept() => {
                let (tcp_stream, remote_addr) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        tracing::warn!(error = %err, "accept failed");
                        continue;
                    }
                };
                let acceptor = acceptor.clone();
                let app = router.clone();

                tokio::spawn(async move {
                    let tls_stream = match acceptor.accept(tcp_stream).await {
                        Ok(s) => s,
                        Err(err) => {
                            tracing::debug!(peer = %remote_addr, error = %err, "TLS handshake failed");
                            return;
                        }
                    };
                    let io = TokioIo::new(tls_stream);
                    let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                        let mut app = app.clone();
                        async move { app.call(req).await }
                    });
                    if let Err(err) = AutoBuilder::new(TokioExecutor::new())
                        .serve_connection_with_upgrades(io, service)
                        .await
                    {
                        tracing::debug!(peer = %remote_addr, error = %err, "HTTPS connection closed");
                    }
                });
            }
        }
    }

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
