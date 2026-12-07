#![forbid(unsafe_code)]

mod archive;
mod auth;
mod basics;
mod bot_api;
mod bot_webhook;
mod bots;
mod calls;
mod config;
mod core;
mod crypto_store;
mod db;
mod files;
mod gifs;
mod identity;
mod link_previews;
mod oauth;
mod passkeys;
mod password;
mod polls;
mod push;
mod rate_limit;
mod reactions;
mod realtime;
#[cfg(feature = "redis")]
mod redis_support;
mod routes;
mod schema;
mod security;
mod service;
mod stickers;

use sqlx::PgPool;
use std::sync::Arc;
use tokio::sync::{OnceCell, broadcast};

struct App {
    config: config::Config,
    db: PgPool,
    storage: files::Storage,
    limits: rate_limit::Limits,
    #[cfg(feature = "redis")]
    redis: redis_support::Redis,
    events: broadcast::Sender<realtime::Event>,
    jwks: tokio::sync::Mutex<Option<oauth::Jwks>>,
    gif_cache: gifs::Cache,
    online: std::sync::Mutex<std::collections::HashMap<String, usize>>,
    dummy_password_hash: OnceCell<String>,
}
type State = Arc<App>;

#[tokio::main(worker_threads = 2)]
async fn main() {
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(std::io::stderr)
        .init();
    if let Err(error) = run().await {
        tracing::error!(error, "server startup failed");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), &'static str> {
    let config = config::Config::load()?;
    let pool = db::connect(&config.database)
        .await
        .map_err(|_| "database unavailable")?;
    schema::initialize(&pool).await.map_err(|error| {
        tracing::error!(
            sqlstate = error.as_database_error().and_then(|e| e.code()).as_deref(),
            "schema initialization failed"
        );
        "schema initialization failed"
    })?;
    #[cfg(not(feature = "redis"))]
    if !config.redis_url.is_empty() {
        return Err("Redis support is disabled");
    }
    let storage =
        files::Storage::new(config.storage.clone()).map_err(|_| "storage configuration invalid")?;
    let mut uploads = tokio::fs::DirBuilder::new();
    uploads.recursive(true);
    #[cfg(unix)]
    uploads.mode(0o700);
    uploads
        .create(&config.temporary)
        .await
        .map_err(|_| "upload directory unavailable")?;
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", config.port))
        .await
        .map_err(|_| "listen failed")?;
    tracing::info!(
        port = config.port,
        redis = !config.redis_url.is_empty(),
        "HLchat listening"
    );
    #[cfg(feature = "redis")]
    let redis = redis_support::Redis::new(&config.redis_url);
    let state = Arc::new(App {
        #[cfg(feature = "redis")]
        redis,
        config,
        db: pool,
        storage,
        limits: Default::default(),
        events: broadcast::channel(256).0,
        dummy_password_hash: OnceCell::new(),
        jwks: Default::default(),
        gif_cache: Default::default(),
        online: Default::default(),
    });
    schema::start_encryption_backfill(&state);
    archive::start(&state);
    realtime::start(&state);
    calls::jobs(&state);
    bot_webhook::jobs(&state);
    files::start_maintenance(&state);
    axum::serve(
        listener,
        routes::router(state).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
    .map_err(|_| "HTTP server failed")
}
