//! per-instance sqlite, iroh endpoint, social ports, and augur setup.

use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

use clap::Parser;
use haruspex::{
    friend::sqlite::SqliteFriendStore,
    identity::{foundation::KeyScheme, PeerKey},
    inbox::{AppEntry, InboxStore, SocialInboxStore},
    protocol::{
        iroh_transport::FriendzProtocolHandler,
        messages::{BrowseCapability, Capabilities, FRIENDZ_ALPN},
        service::{FriendzEvent, FriendzService, LocalProfile},
    },
    record::{ExtRegistry, RecordLimits},
    social::{SocialServiceImpl, SocialStore, SqliteSocialStore},
};
use iroh::{endpoint::presets, protocol::Router, Endpoint, SecretKey};
use sqlx::SqlitePool;

static KEY_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Parser)]
#[command(name = "hello-tauri")]
pub(crate) struct Args {
    #[arg(long, env = "NAME", default_value = "hello")]
    pub(crate) name: String,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    hub_port: Option<u16>,
}

impl Args {
    pub(crate) fn validate_hub_request(&self) -> Result<(), String> {
        if self.hub_port.is_some() {
            return Err("embedded hub is unavailable; --hub-port cannot be used".into());
        }
        Ok(())
    }
}

pub(crate) struct AppState {
    pub(crate) name: String,
    pub(crate) peer_key: String,
    pub(crate) node_id: String,
    pub(crate) endpoint: Endpoint,
    pub(crate) handler: FriendzProtocolHandler,
    _router: Router,
    pub(crate) friend_store: Arc<SqliteFriendStore>,
    pub(crate) friend_ids: Arc<std::sync::RwLock<Vec<String>>>,
    pub(crate) inbox_store: SocialInboxStore,
    pub(crate) service: Arc<FriendzService>,
    _social_service: SocialServiceImpl,
    _pool: SqlitePool,
}

pub(crate) fn app_entry(app: &str, name: &str) -> AppEntry {
    AppEntry::new(app, name, 1)
}

fn valid_instance_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

async fn load_or_create_secret(data_dir: &Path) -> Result<SecretKey, String> {
    #[cfg(not(unix))]
    tracing::warn!(
        "instance key files inherit data directory permissions on this platform; use a private data directory"
    );
    tokio::fs::create_dir_all(data_dir)
        .await
        .map_err(|error| format!("could not create instance data directory: {error}"))?;
    let path = data_dir.join("iroh-secret-key");
    if let Some(secret) = read_secret(&path).await? {
        return Ok(secret);
    }

    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|error| format!("could not generate instance key: {error}"))?;
    let (temp_path, mut file) = loop {
        let sequence = KEY_TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temp_path = data_dir.join(format!(
            ".iroh-secret-key.{}.{}.tmp",
            std::process::id(),
            sequence
        ));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        match options.open(&temp_path).await {
            Ok(file) => break (temp_path, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("could not create instance key: {error}")),
        }
    };

    use tokio::io::AsyncWriteExt;
    if let Err(error) = file.write_all(&bytes).await {
        drop(file);
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!("could not persist instance key: {error}"));
    }
    if let Err(error) = file.sync_all().await {
        drop(file);
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!("could not sync instance key: {error}"));
    }
    drop(file);

    match tokio::fs::hard_link(&temp_path, &path).await {
        Ok(()) => {
            if let Err(error) = tokio::fs::remove_file(&temp_path).await {
                tracing::warn!(%error, "could not remove temporary key file");
            }
            Ok(SecretKey::from_bytes(&bytes))
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = tokio::fs::remove_file(&temp_path).await;
            read_secret(&path)
                .await?
                .ok_or_else(|| "instance key disappeared during concurrent startup".to_owned())
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&temp_path).await;
            Err(format!(
                "could not publish instance key atomically: {error}"
            ))
        }
    }
}

async fn read_secret(path: &Path) -> Result<Option<SecretKey>, String> {
    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("could not inspect instance key: {error}")),
    };
    if !metadata.file_type().is_file() {
        return Err("instance key path is not a regular file".into());
    }
    #[cfg(unix)]
    tokio::fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
        .await
        .map_err(|error| format!("could not protect instance key: {error}"))?;

    let bytes = tokio::fs::read(path)
        .await
        .map_err(|error| format!("could not read instance key: {error}"))?;
    let bytes: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "stored iroh secret key has an invalid length".to_owned())?;
    Ok(Some(SecretKey::from_bytes(&bytes)))
}

pub(crate) async fn build_state(
    args: Args,
    app_entry: AppEntry,
) -> Result<(AppState, tokio::sync::mpsc::UnboundedReceiver<FriendzEvent>), String> {
    if !valid_instance_name(&args.name) {
        return Err("name must contain only letters, digits, hyphens, or underscores".into());
    }
    args.validate_hub_request()?;
    let app_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or_else(|| "could not determine the hello-tauri directory".to_owned())?;
    let data_dir = args
        .data_dir
        .unwrap_or_else(|| app_dir.join(".data").join(&args.name));
    let secret_key = load_or_create_secret(&data_dir).await?;
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(secret_key)
        .address_lookup(haruspex::augur::builder())
        .bind()
        .await
        .map_err(|error| format!("could not start iroh endpoint: {error}"))?;
    let node_id = endpoint.id().to_string();
    let peer_key = PeerKey {
        scheme: KeyScheme::Ed25519V1,
        public_key: endpoint.id().as_bytes().to_vec(),
    }
    .canonical_text()
    .map_err(|error| format!("could not encode local peer key: {error}"))?;

    let pool = haruspex::sqlite::open(&data_dir)
        .await
        .map_err(|error| format!("could not open haruspex sqlite stores: {error}"))?;
    let owner_key = PeerKey::parse(&peer_key)
        .map_err(|error| format!("could not parse local peer key: {error}"))?;
    let social_store = Arc::new(
        SqliteSocialStore::new(pool.clone(), owner_key)
            .map_err(|error| format!("could not initialize social store: {error}"))?,
    );
    let social_port: Arc<dyn SocialStore> = social_store.clone();
    let inbox_store = SocialInboxStore::new(
        social_port,
        RecordLimits::default(),
        ExtRegistry::standard(),
        RecordLimits::default(),
    );
    inbox_store
        .register_app(&app_entry)
        .await
        .map_err(|error| format!("could not register inbox app: {error:?}"))?;
    let friend_store = Arc::new(SqliteFriendStore::new(pool.clone()));

    let (service, events) = FriendzService::new(node_id.clone(), &args.name);
    service
        .set_local_profile(LocalProfile::new(&args.name, "", ""))
        .await;
    service
        .set_local_capabilities(Capabilities::new(BrowseCapability::Knock))
        .await;
    let service = Arc::new(service);
    let handler = FriendzProtocolHandler::new(service.clone());
    let router = Router::builder(endpoint.clone())
        .accept(FRIENDZ_ALPN, handler.clone())
        .spawn();

    tracing::info!("embedded account hub is unavailable; hubUrl remains null");
    tracing::warn!(
        "chat send and receive are disabled until authorized inbox delivery is available"
    );

    Ok((
        AppState {
            name: args.name,
            peer_key,
            node_id,
            endpoint,
            handler,
            _router: router,
            friend_store,
            friend_ids: Arc::new(std::sync::RwLock::new(Vec::new())),
            inbox_store,
            service,
            _social_service: SocialServiceImpl::default(),
            _pool: pool,
        },
        events,
    ))
}
