//! local reference composition, not a production server or another package.
use clap::Parser;
use haruspex::{
    challenge::sqlite::SqliteChallengeStore,
    credential::sqlite::SqliteCredentialStore,
    group::sqlite::SqliteGroupStore,
    identity::sqlite::SqliteIdentityStore,
    invite::sqlite::SqliteInviteStore,
    lychgate_host::{router, LychgateHostConfig, LychgateHostStores},
    registration::sqlite::SqliteRegistrationStore,
};
use i18n_embed::fluent::{fluent_language_loader, FluentLanguageLoader};
use i18n_embed_fl::fl;
use std::path::PathBuf;
use tower_http::services::ServeDir;
use tower_sessions_sqlx_store::SqliteStore;

#[derive(rust_embed::RustEmbed)]
#[folder = "i18n/"]
struct Translations;

fn language_loader(locale: &str) -> anyhow::Result<FluentLanguageLoader> {
    let loader = fluent_language_loader!();
    i18n_embed::select(&loader, &Translations, &[locale.parse()?])?;
    Ok(loader)
}

#[derive(Parser)]
struct Args {
    #[arg(long, default_value = "data/haruspex-example")]
    data_dir: PathBuf,
    #[arg(long)]
    web_dir: Option<PathBuf>,
    #[arg(long, default_value_t = 4177)]
    port: u16,
    #[arg(long, default_value = "http://localhost:4176")]
    origin: String,
    #[arg(long, default_value = "en-US")]
    locale: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let args = Args::parse();
    let language = language_loader(&args.locale)?;
    let origin = url::Url::parse(&args.origin)?;
    anyhow::ensure!(
        origin.origin().ascii_serialization() == args.origin
            && matches!(origin.scheme(), "http" | "https")
            && origin.host_str() == Some("localhost"),
        "the reference example needs a localhost website origin; use a host adapter for deployment"
    );
    let mut config = LychgateHostConfig::new(
        vec![
            format!("localhost:{}", args.port).parse()?,
            format!("127.0.0.1:{}", args.port).parse()?,
        ],
        origin,
        "localhost",
        "haruspex",
        format!("haruspex.example.{}", args.port),
    )?;
    config.session_cookie_secure = false;
    config.allowed_origins.push(
        args.origin
            .replacen("://localhost", "://127.0.0.1", 1)
            .parse()?,
    );
    let pool = haruspex::sqlite::open(&args.data_dir).await?;
    let sessions = SqliteStore::new(pool.clone());
    sessions.migrate().await?;
    let stores = LychgateHostStores::new(
        SqliteIdentityStore::new(pool.clone()),
        SqliteCredentialStore::new(pool.clone()),
        SqliteChallengeStore::new(pool.clone()),
        SqliteInviteStore::new(pool.clone()),
        SqliteRegistrationStore::new(pool.clone()),
        SqliteGroupStore::new(pool),
        async |identities, username| identities.find_by_username(&username).await,
    );
    let mut app = router((stores, sessions), config);
    if let Some(web_dir) = args.web_dir {
        anyhow::ensure!(
            web_dir.join("index.html").is_file(),
            "web directory needs a built index.html"
        );
        app = app.fallback_service(ServeDir::new(web_dir));
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", args.port)).await?;
    let port = args.port.to_string();
    tracing::info!(
        port = args.port,
        "{}",
        fl!(&language, "example-lychgate-ready", port = port)
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            if let Err(error) = tokio::signal::ctrl_c().await {
                tracing::error!(%error, "failed to listen for shutdown");
            }
        })
        .await?;
    Ok(())
}

#[cfg(test)]
#[path = "account_lychgate/localization_tests.rs"]
mod localization_tests;
