//! local reference composition, not a production server or another package.
#[path = "account_lychgate/http.rs"]
mod http;

use clap::Parser;
use i18n_embed::fluent::{fluent_language_loader, FluentLanguageLoader};
use i18n_embed_fl::fl;
use std::path::PathBuf;
use tower_http::{cors::CorsLayer, services::ServeDir};
use tower_sessions::{cookie::SameSite, Expiry, SessionManagerLayer};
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
    let rp_id = origin
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("origin needs a hostname"))?
        .to_string();
    let pool = haruspex::sqlite::open(&args.data_dir).await?;
    let sessions = SqliteStore::new(pool.clone());
    sessions.migrate().await?;
    let session_layer = SessionManagerLayer::new(sessions)
        .with_name(format!("haruspex.example.{}", args.port))
        .with_secure(false)
        .with_same_site(SameSite::Strict)
        .with_expiry(Expiry::OnInactivity(time::Duration::hours(12)));
    let cors = CorsLayer::new()
        .allow_origin(args.origin.parse::<axum::http::HeaderValue>()?)
        .allow_credentials(true)
        .allow_methods([axum::http::Method::GET, axum::http::Method::POST])
        .allow_headers([axum::http::header::CONTENT_TYPE]);
    let mut app = http::router(pool, args.origin, rp_id, args.port);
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
    axum::serve(listener, app.layer(session_layer).layer(cors))
        .with_graceful_shutdown(async {
            if let Err(error) = tokio::signal::ctrl_c().await {
                tracing::error!(%error, "failed to listen for shutdown");
            }
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod localization_tests {
    use super::*;

    #[test]
    fn embedded_catalog_formats_shared_messages() {
        let asset = Translations::get("en-US/haruspex.ftl").expect("embedded catalog");
        assert!(matches!(asset.data, std::borrow::Cow::Borrowed(_)));
        let loader = language_loader("en-US").unwrap();
        assert_eq!(fl!(&loader, "auth-sign-in"), "sign in");
        assert!(fl!(&loader, "example-lychgate-ready", port = "4177").contains("4177"));
        let count = fl!(&loader, "group-member-count", count = 2);
        assert!(count.contains('2') && count.contains("members"));
    }

    #[test]
    fn invalid_locale_is_an_explicit_error() {
        assert!(language_loader("not a locale").is_err());
    }
}
