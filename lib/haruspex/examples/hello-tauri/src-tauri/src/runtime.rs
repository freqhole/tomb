use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use haruspex::{
    identity::Ed25519Signer,
    peer::{
        ChangeHook, IrohTransport, PeerBridge, PeerCore, PeerOptions, RandomIds, Reachability,
        SystemClock,
    },
    social::{SenderProfile, SocialStore, SqliteSocialStore},
};
use iroh::{Endpoint, SecretKey, endpoint::presets};
use sqlx::SqlitePool;

pub(crate) async fn open(
    data_dir: PathBuf,
    name: String,
    on_change: ChangeHook,
) -> Result<PeerBridge, String> {
    if !valid_instance_name(&name) {
        return Err("name must contain only letters, digits, hyphens, or underscores".into());
    }

    // 1. give each named instance its own directory and persistent identity key.
    tracing::info!(path = %data_dir.display(), name = %name, "opening tauri peer");
    let data_dir = data_dir;
    tokio::fs::create_dir_all(&data_dir)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, path = %data_dir.display(), "could not create instance data directory");
            format!("could not create instance data directory: {error}")
        })?;
    let seed = load_or_create_key(&data_dir).await.map_err(|error| {
        tracing::error!(error = %error, "could not load or create key");
        error
    })?;
    tracing::info!(path = %data_dir.display(), "instance key loaded or created");
    let secret_key = SecretKey::from_bytes(&seed);
    let signer = Arc::new(Ed25519Signer::from_seed(&seed));
    let peer_key = signer.key().clone();

    // 2. use the same sqlite database for the peer's social records.
    let pool: SqlitePool = haruspex::sqlite::open(&data_dir).await.map_err(|error| {
        tracing::error!(error = %error, "could not open social store");
        format!("could not open social store: {error}")
    })?;
    tracing::info!(path = %data_dir.display(), "store opened");
    let store = Arc::new(
        SqliteSocialStore::new(pool, peer_key.clone()).map_err(|error| {
            tracing::error!(error = %error, "could not initialize social store");
            format!("could not initialize social store: {error}")
        })?,
    );
    let store: Arc<dyn SocialStore> = store;

    // 3. bind one iroh endpoint for this instance.
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(secret_key)
        .address_lookup(haruspex::augur::builder())
        .bind()
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "could not start iroh endpoint");
            format!("could not start iroh endpoint: {error}")
        })?;
    tracing::info!(node_id = %endpoint.id(), "endpoint bound");

    // 4. register the peer protocol on that endpoint.
    let transport = Arc::new(
        IrohTransport::new(endpoint, peer_key, None).map_err(|error| {
            tracing::error!(error = %error, "could not start peer transport");
            format!("could not start peer transport: {error}")
        })?,
    );
    tracing::info!("transport registered");

    // 5. open the peer core and expose only its generic bridge to the shell.
    let identity = SenderProfile {
        name: name.clone(),
        bio: None,
        avatar: None,
        accent: None,
    };
    let mut options = PeerOptions::new(
        identity,
        store,
        transport,
        signer,
        Arc::new(SystemClock::new()),
        Arc::new(RandomIds),
    );
    options.on_change = Some(on_change);

    // 6. policy: friend-only reachability; no relay is configured by this example.
    options.reachability = Reachability::Friends;
    options.relay = None;
    let core = PeerCore::open(options).map_err(|error| {
        tracing::error!(error = %error, "could not open peer core");
        format!("could not open peer core: {error}")
    })?;
    tracing::info!(name = %name, "peer core opened");
    Ok(PeerBridge::new(core))
}

fn valid_instance_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

async fn load_or_create_key(data_dir: &Path) -> Result<[u8; 32], String> {
    let path = data_dir.join("iroh-secret-key");
    if let Some(seed) = read_key(&path).await? {
        return Ok(seed);
    }

    let mut seed = [0; 32];
    getrandom::fill(&mut seed)
        .map_err(|error| format!("could not generate instance key: {error}"))?;
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        options.mode(0o600);
    }
    let mut file = match options.open(&path).await {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            return read_key(&path)
                .await?
                .ok_or_else(|| "instance key disappeared during startup".to_owned());
        }
        Err(error) => return Err(format!("could not create instance key: {error}")),
    };

    use tokio::io::AsyncWriteExt;
    file.write_all(&seed)
        .await
        .map_err(|error| format!("could not persist instance key: {error}"))?;
    file.sync_all()
        .await
        .map_err(|error| format!("could not sync instance key: {error}"))?;
    Ok(seed)
}

async fn read_key(path: &Path) -> Result<Option<[u8; 32]>, String> {
    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("could not inspect instance key: {error}")),
    };
    if !metadata.file_type().is_file() {
        return Err("instance key path is not a regular file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .await
            .map_err(|error| format!("could not protect instance key: {error}"))?;
    }

    let bytes = tokio::fs::read(path)
        .await
        .map_err(|error| format!("could not read instance key: {error}"))?;
    let seed = bytes
        .try_into()
        .map_err(|_| "stored iroh secret key has an invalid length".to_owned())?;
    Ok(Some(seed))
}
