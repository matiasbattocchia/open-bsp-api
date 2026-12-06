use auth_server::{build_app, config::Config};
use std::{env, sync::Arc};
use tracing::info;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "auth_server=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let config = Arc::new(Config::from_env());
    let port = config.port;

    info!(
        port = port,
        app_url = %config.app_url,
        database = %config.database_path,
        "Initializing LootOps Auth Server"
    );

    let app = build_app(config)?;
    let host = env::var("BACKEND_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let listener = tokio::net::TcpListener::bind((host.as_str(), port)).await?;
    info!(addr = %listener.local_addr()?, "LootOps Auth listening");
    axum::serve(listener, app).await?;

    Ok(())
}
