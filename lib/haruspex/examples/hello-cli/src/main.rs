use std::{
    fs::OpenOptions,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

use clap::Parser;
use haruspex::{
    friend::FriendStatus,
    identity::{Ed25519Signer, PeerKey},
    peer::{
        IrohTransport, PeerCore, PeerOptions, PeerRelayOptions, PeerSnapshot, RandomIds,
        SystemClock, PEER_CORE_APP,
    },
    record::{Envelope, Enveloped},
    relay::{sqlite::SqliteRelayStore, RelayStore},
    social::{
        AppGrantBody, DeltaOperation, FriendRequestStatus, PresenceAudience, Reachability,
        RequestId, Scope, ScopedVerb, SenderProfile, SocialDelta, SocialRecord, SocialStore,
        SqliteSocialStore, Verb,
    },
};
use iroh::{endpoint::presets, Endpoint, SecretKey};
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines, Stdin},
    sync::Notify,
};

#[derive(Parser)]
#[command(name = "hello-cli", about = "a small terminal peer using haruspex")]
struct Args {
    /// labels this instance and its default data directory
    #[arg(long, env = "NAME", default_value = "hello")]
    name: String,
    /// the display name other peers see; choose your own
    #[arg(long)]
    display_name: String,
    /// use this directory instead of the default instance directory
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

struct App {
    key: PeerKey,
    core: PeerCore,
    changes: Arc<Notify>,
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args = Args::parse();
    if args.name.is_empty()
        || !args
            .name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("name must contain only letters, digits, hyphens, or underscores".into());
    }
    if args.display_name.trim().is_empty() {
        return Err("display name cannot be empty".into());
    }

    // 1. choose a data directory and load or create the device key.
    let app_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let data_dir = args
        .data_dir
        .unwrap_or_else(|| app_dir.join(".data").join(&args.name));
    tokio::fs::create_dir_all(&data_dir)
        .await
        .map_err(|e| format!("could not create data directory: {e}"))?;
    let secret = load_key(&data_dir)?;
    let signer = Arc::new(Ed25519Signer::from_seed(&secret));
    let key = signer.key().clone();

    // 2. use one sqlite pool for social records and the relay queue; peer requests live in social records.
    let pool = haruspex::sqlite::open(&data_dir)
        .await
        .map_err(|e| format!("could not open sqlite stores: {e}"))?;
    let social = Arc::new(
        SqliteSocialStore::new(pool.clone(), key.clone())
            .map_err(|e| format!("could not initialize social store: {e}"))?,
    );
    grant_peer_core(social.as_ref()).await?;
    let social: Arc<dyn SocialStore> = social;
    let relay: Arc<dyn RelayStore> = Arc::new(SqliteRelayStore::new(pool));

    // 3. the iroh secret key is the device key; there is no second key or derivation.
    let endpoint = Endpoint::builder(presets::Minimal)
        .secret_key(SecretKey::from_bytes(&secret))
        .bind()
        .await
        .map_err(|e| format!("could not start iroh endpoint: {e}"))?;

    // 4. iroh authenticates streams using the same key as the peer signer.
    let transport = Arc::new(
        IrohTransport::new(endpoint, key.clone(), None)
            .map_err(|e| format!("could not start iroh transport: {e}"))?,
    );

    // 5. inject stores, transport, signer, wall clock, and random ids into PeerCore.
    let changes = Arc::new(Notify::new());
    let changed = Arc::clone(&changes);
    let mut options = PeerOptions::new(
        SenderProfile {
            name: args.display_name,
            bio: None,
            avatar: None,
            accent: None,
        },
        social,
        transport,
        signer,
        Arc::new(SystemClock::new()),
        Arc::new(RandomIds),
    );

    // 6. reachability defaults to friends; Nobody is stricter and refuses all peers.
    options.reachability = Reachability::Friends;
    options.relay = Some(PeerRelayOptions::new(relay));
    options.on_change = Some(Arc::new(move || changed.notify_one()));
    let core = PeerCore::open(options).map_err(|e| format!("could not open peer core: {e}"))?;
    // Presence also defaults to friends; Nobody shares presence with no one.
    core.set_presence_audience(PresenceAudience::Friends)
        .await
        .map_err(|e| format!("could not set presence audience: {e}"))?;

    // 7. keep the peer alive while commands are entered and incoming requests arrive.
    println!("hello-cli ready; type `help` for commands.");
    println!("peer key: {}", key_text(&key)?);
    command_loop(App { key, core, changes }).await
}

fn load_key(dir: &Path) -> Result<[u8; 32], String> {
    let path = dir.join("iroh-secret-key");
    if let Ok(metadata) = std::fs::symlink_metadata(&path) {
        if !metadata.file_type().is_file() {
            return Err("device key path is not a regular file".into());
        }
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        return std::fs::read(path)
            .map_err(|e| e.to_string())?
            .try_into()
            .map_err(|_| "stored device key has an invalid length".into());
    }

    let mut key = [0; 32];
    getrandom::fill(&mut key).map_err(|e| e.to_string())?;
    let mut file = OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    file.mode(0o600);
    let mut file = match file.open(&path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            return std::fs::read(path)
                .map_err(|e| e.to_string())?
                .try_into()
                .map_err(|_| "stored device key has an invalid length".into());
        }
        Err(e) => return Err(e.to_string()),
    };
    file.write_all(&key)
        .and_then(|()| file.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(key)
}

async fn grant_peer_core(store: &dyn SocialStore) -> Result<(), String> {
    let grant = Enveloped::new(
        Envelope::new("hello-cli-peer-core-grant", 1).map_err(|e| e.to_string())?,
        AppGrantBody::new(
            PEER_CORE_APP,
            [Verb::Read, Verb::Write]
                .into_iter()
                .map(|verb| {
                    ScopedVerb::new(
                        Scope::Dataset {
                            name: "friends".into(),
                        },
                        verb,
                    )
                })
                .collect(),
            1,
            None,
        ),
    )
    .map_err(|e| e.to_string())?;
    let mut tx = store.begin().await.map_err(|e| e.to_string())?;
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::AppGrant(grant),
        }],
        ..SocialDelta::default()
    })
    .await
    .map_err(|e| e.to_string())?;
    tx.commit().await.map_err(|e| e.to_string())
}

async fn command_loop(app: App) -> Result<(), String> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        print!("hello> ");
        io::stdout().flush().map_err(|e| e.to_string())?;
        let line = match lines.next_line().await.map_err(|e| e.to_string())? {
            Some(line) => line,
            None => return Ok(()),
        };
        let mut parts = line.trim().splitn(2, char::is_whitespace);
        let command = parts.next().unwrap_or("");
        let args = parts.next().unwrap_or("").trim();
        match command {
            "help" => println!("whoami | add <key> [message] | requests | accept <id> | decline <id> | friends | block <key> | watch | quit"),
            "whoami" => println!("peer key: {}\nshare this key so others can add you.", key_text(&app.key)?),
            "add" => add_friend(&app.core, args).await,
            "requests" => requests(&app.core).await,
            "accept" => respond(&app.core, args, true).await,
            "decline" => respond(&app.core, args, false).await,
            "friends" => friends(&app.core).await,
            "block" => match PeerKey::parse(args) {
                Ok(peer) => result(app.core.block(&peer).await, "peer blocked"),
                Err(e) => println!("invalid peer key: {e}"),
            },
            "watch" => watch(&app.core, &app.changes, &mut lines).await,
            "quit" | "exit" => return Ok(()),
            "" => {}
            _ => println!("unknown command; type `help`."),
        }
    }
}

async fn add_friend(core: &PeerCore, args: &str) {
    let (text, message) = args
        .split_once(char::is_whitespace)
        .map_or((args, ""), |(key, rest)| (key, rest.trim()));
    if text.is_empty() {
        println!("usage: add <peer key> [message]");
        return;
    }
    match PeerKey::parse(text) {
        Ok(peer) => result(
            core.add_friend(peer, (!message.is_empty()).then(|| message.to_owned()))
                .await,
            "friend request queued",
        ),
        Err(e) => println!("invalid peer key: {e}"),
    }
}

async fn snapshot(core: &PeerCore) -> Option<PeerSnapshot> {
    match core.snapshot().await {
        Ok(snapshot) => Some(snapshot),
        Err(e) => {
            println!("could not read snapshot: {e}");
            None
        }
    }
}

async fn requests(core: &PeerCore) {
    let Some(snapshot) = snapshot(core).await else {
        return;
    };
    let requests: Vec<_> = snapshot
        .social
        .pending_requests
        .iter()
        .filter(|r| r.body.status == FriendRequestStatus::Pending)
        .collect();
    if requests.is_empty() {
        println!("no incoming requests");
    }
    for r in requests {
        println!(
            "{} from {}",
            r.envelope.id,
            key_text(&r.body.from.key).unwrap_or_default()
        );
    }
}

async fn respond(core: &PeerCore, id: &str, accept: bool) {
    let Some(snapshot) = snapshot(core).await else {
        return;
    };
    let Some(request) = snapshot
        .social
        .pending_requests
        .iter()
        .find(|r| r.envelope.id == id.trim() && r.body.status == FriendRequestStatus::Pending)
    else {
        println!("pending request not found");
        return;
    };
    let Ok(id) = RequestId::new(id.trim()) else {
        println!("invalid request id");
        return;
    };
    let outcome = if accept {
        core.accept_request(&request.body.from.key, &id).await
    } else {
        core.decline_request(&request.body.from.key, &id).await
    };
    result(
        outcome,
        if accept {
            "request accepted"
        } else {
            "request declined"
        },
    );
}

async fn friends(core: &PeerCore) {
    let Some(snapshot) = snapshot(core).await else {
        return;
    };
    let friends: Vec<_> = snapshot
        .social
        .edges
        .iter()
        .filter(|e| {
            e.deleted_at.is_none()
                && matches!(e.status, FriendStatus::Accepted | FriendStatus::Allowed)
                && e.peer_key.is_some()
        })
        .collect();
    if friends.is_empty() {
        println!("no friends yet");
    }
    for edge in friends {
        let key = edge.peer_key.as_ref().unwrap();
        let name = edge
            .alias
            .as_deref()
            .or_else(|| edge.card.as_ref().map(|c| c.name.as_str()))
            .unwrap_or("unnamed");
        println!(
            "{name} [{}]",
            if snapshot.online.contains(key) {
                "online"
            } else {
                "offline"
            }
        );
    }
}

async fn watch(core: &PeerCore, changes: &Notify, lines: &mut Lines<BufReader<Stdin>>) {
    let mut previous = String::new();
    println!("watching snapshots; type `stop` to return");
    loop {
        tokio::select! {
            _ = changes.notified() => if let Ok(snapshot) = core.snapshot().await {
                let current = snapshot_text(&snapshot);
                if current != previous { println!("snapshot:\n{current}"); previous = current; }
            },
            line = lines.next_line() => match line {
                Ok(Some(line)) if line.trim() == "stop" => return,
                Ok(Some(_)) => println!("type `stop` to leave watch mode"),
                Ok(None) => return,
                Err(e) => { println!("could not read command: {e}"); return; }
            }
        }
    }
}

fn snapshot_text(snapshot: &PeerSnapshot) -> String {
    format!(
        "reachability={:?}, audience={:?}, online={:?}\nedges={:#?}\nrequests={:#?}",
        snapshot.reachability,
        snapshot.audience,
        snapshot.online,
        snapshot.social.edges,
        snapshot.social.pending_requests
    )
}

fn key_text(key: &PeerKey) -> Result<String, String> {
    key.canonical_text().map_err(|e| e.to_string())
}

fn result<T, E: std::fmt::Display>(result: Result<T, E>, success: &str) {
    match result {
        Ok(_) => println!("{success}"),
        Err(e) => println!("operation failed: {e}"),
    }
}
