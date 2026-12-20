use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

use clap::Parser;
use dialoguer::Select;
use haruspex::{
    friend::{sqlite::SqliteFriendStore, FriendStore},
    identity::{foundation::KeyScheme, PeerKey},
    inbox::{AppEntry, InboxQuery, InboxState, InboxStore, SocialInboxStore},
    record::{ExtRegistry, RecordLimits},
    social::{SocialStore, SqliteSocialStore},
};
use iroh::{endpoint::presets, Endpoint, SecretKey};

static KEY_TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Parser)]
#[command(name = "hello-cli")]
struct Args {
    #[arg(long, env = "NAME", default_value = "hello")]
    name: String,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    hub_port: Option<u16>,
}

struct AppState {
    name: String,
    node_id: String,
    _endpoint: Endpoint,
    friend_store: SqliteFriendStore,
    inbox_store: SocialInboxStore,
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
            let _ = tokio::fs::remove_file(&temp_path).await;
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

async fn build_state(args: Args) -> Result<AppState, String> {
    if !valid_instance_name(&args.name) {
        return Err("name must contain only letters, digits, hyphens, or underscores".into());
    }
    if args.hub_port.is_some() {
        return Err("embedded hub is unavailable; --hub-port cannot be used".into());
    }
    let app_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let data_dir = args
        .data_dir
        .unwrap_or_else(|| app_dir.join(".data").join(&args.name));
    let secret_key = load_or_create_secret(&data_dir).await?;
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(secret_key)
        .bind()
        .await
        .map_err(|error| format!("could not start iroh endpoint: {error}"))?;
    let node_id = endpoint.id().to_string();
    let owner_key = PeerKey {
        scheme: KeyScheme::Ed25519V1,
        public_key: endpoint.id().as_bytes().to_vec(),
    };
    let pool = haruspex::sqlite::open(&data_dir)
        .await
        .map_err(|error| format!("could not open haruspex sqlite stores: {error}"))?;
    let social_store = Arc::new(
        SqliteSocialStore::new(pool.clone(), owner_key)
            .map_err(|error| format!("could not initialize social store: {error}"))?,
    );
    let social_port: Arc<dyn SocialStore> = social_store;
    let inbox_store = SocialInboxStore::new(
        social_port,
        RecordLimits::default(),
        ExtRegistry::standard(),
        RecordLimits::default(),
    );
    inbox_store
        .register_app(&AppEntry::new("hello-cli", "hello cli", 1))
        .await
        .map_err(|error| format!("could not register inbox app: {error:?}"))?;

    Ok(AppState {
        name: args.name,
        node_id,
        _endpoint: endpoint,
        friend_store: SqliteFriendStore::new(pool),
        inbox_store,
    })
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let state = build_state(Args::parse()).await?;
    let options = [
        "show local identity",
        "list friends",
        "list inbox",
        "send chat (unavailable)",
        "send file (unavailable)",
        "quit",
    ];

    loop {
        let Some(selection) = Select::new()
            .with_prompt("hello haruspex")
            .items(&options)
            .default(0)
            .interact_opt()
            .map_err(|error| format!("could not read menu selection: {error}"))?
        else {
            return Ok(());
        };
        match selection {
            0 => {
                println!("name: {}", state.name);
                println!("node id: {}", state.node_id);
            }
            1 => {
                let edges = state
                    .friend_store
                    .list_edges(None)
                    .await
                    .map_err(|error| format!("could not list friends: {error}"))?;
                let mut count = 0;
                for edge in edges.into_iter().filter(|edge| !edge.is_deleted()) {
                    if let Some(node_id) = edge.iroh_node_id {
                        println!("{} [{}]", node_id.node_id, edge.status.as_str());
                        count += 1;
                    }
                }
                if count == 0 {
                    println!("no saved friends");
                }
            }
            2 => {
                let items = state
                    .inbox_store
                    .list(&InboxQuery {
                        app: Some("hello-cli".into()),
                        states: Some(vec![InboxState::New, InboxState::Seen]),
                        limit: 100,
                    })
                    .await
                    .map_err(|error| format!("could not list inbox: {error:?}"))?;
                if items.is_empty() {
                    println!("inbox is empty");
                }
                for item in items {
                    println!(
                        "{} [{}] {}",
                        item.envelope.id, item.body.kind, item.body.summary.title
                    );
                    if let Some(message) = item.body.summary.message {
                        println!("  {message}");
                    }
                }
            }
            3 => println!(
                "chat delivery is unavailable: no verified inbox delivery transport is configured"
            ),
            4 => println!(
                "file delivery is unavailable: no verified blob delivery transport is configured"
            ),
            _ => return Ok(()),
        }
    }
}
