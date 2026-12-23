use std::{
    io::{self, Write},
    path::PathBuf,
    sync::Arc,
};

use clap::Parser;
use haruspex::{
    identity::PeerKey,
    peer::{open_iroh_peer, open_iroh_transport, IrohPeer, PeerBridge},
    relay::{sqlite::SqliteRelayStore, RelayStore},
    social::{SenderProfile, SocialStore, SqliteSocialStore},
};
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
    peer: IrohPeer,
    changes: Arc<Notify>,
}
#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                tracing_subscriber::EnvFilter::new(
                    "warn,haruspex=debug,hello_cli=debug,hello_tauri=debug",
                )
            }),
        )
        .init();
    if let Err(error) = run().await {
        eprintln!("error: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args = Args::parse();
    tracing::info!(name = %args.name, display_name = %args.display_name, "cli startup");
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
    // 1. choose an instance directory.
    let app_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let data_dir = args
        .data_dir
        .unwrap_or_else(|| app_dir.join(".data").join(&args.name));
    tracing::info!(path = %data_dir.display(), "cli data directory selected");
    // 2. open the persistent iroh transport and sqlite stores.
    let runtime = open_iroh_transport(&data_dir).await.map_err(|error| {
        tracing::error!(error = %error, "could not open iroh transport");
        error
    })?;
    tracing::info!(node_id = %runtime.key.canonical_text().unwrap_or_else(|_| "<unknown>".to_owned()), "cli transport registered");
    let pool = haruspex::sqlite::open(&data_dir)
        .await
        .map_err(|error| format!("could not open sqlite stores: {error}"))?;
    tracing::info!(path = %data_dir.display(), "cli stores opened");
    let social = Arc::new(
        SqliteSocialStore::new(pool.clone(), runtime.key.clone())
            .map_err(|error| format!("could not initialize social store: {error}"))?,
    );
    let social: Arc<dyn SocialStore> = social;
    let relay: Arc<dyn RelayStore> = Arc::new(SqliteRelayStore::new(pool));
    let changes = Arc::new(Notify::new());
    let changed = Arc::clone(&changes);
    let peer = open_iroh_peer(
        runtime,
        SenderProfile {
            name: args.display_name,
            bio: None,
            avatar: None,
            accent: None,
        },
        social,
        relay,
        Some(Arc::new(move || changed.notify_one())),
    )
    .await?;
    tracing::info!(peer_key = %key_text(&peer.key).unwrap_or_else(|_| "<unknown>".to_owned()), "cli peer core opened");

    // 3. keep the peer alive while commands are entered and incoming requests arrive.
    println!("hello-cli ready; type `help` for commands.");
    println!("peer key: {}", key_text(&peer.key)?);
    command_loop(App { peer, changes }).await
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
        tracing::debug!(command, params_size = args.len(), "cli command");
        match command {
            "help" => println!(
                "whoami | add <key> [message] | requests | accept <id> | decline <id> | friends | block <key> | profile show | profile set <name|bio> <value> | watch | quit"
            ),
            "whoami" => println!(
                "peer key: {}\nshare this key so others can add you.",
                key_text(&app.peer.key)?
            ),
            "add" => add_friend(&app.peer.bridge, args).await,
            "requests" => requests(&app.peer.bridge).await,
            "accept" => respond(&app.peer.bridge, args, true).await,
            "decline" => respond(&app.peer.bridge, args, false).await,
            "friends" => friends(&app.peer.bridge).await,
            "block" => block(&app.peer.bridge, args).await,
            "profile" => profile(&app.peer.bridge, args).await,
            "watch" => watch(&app.peer.bridge, &app.changes, &mut lines).await,
            "quit" | "exit" => return Ok(()),
            "" => {}
            _ => println!("unknown command; type `help`."),
        }
    }
}

async fn add_friend(bridge: &PeerBridge, args: &str) {
    let (text, message) = args
        .split_once(char::is_whitespace)
        .map_or((args, ""), |(key, rest)| (key, rest.trim()));
    if text.is_empty() {
        println!("usage: add <peer key> [message]");
        return;
    }
    match PeerKey::parse(text) {
        Ok(peer) => result(
            bridge
                .add_friend(peer, (!message.is_empty()).then(|| message.to_owned()))
                .await,
            "friend request queued",
        ),
        Err(e) => println!("invalid peer key: {e}"),
    }
}

async fn requests(bridge: &PeerBridge) {
    let Ok(snapshot) = bridge.snapshot().await else {
        println!("could not read snapshot");
        return;
    };
    let requests = snapshot["pendingRequests"].as_array();
    if requests.is_none_or(|items| items.is_empty()) {
        println!("no incoming requests");
        return;
    }
    for request in requests.unwrap_or(&Vec::new()) {
        println!(
            "{} from {}",
            request["envelope"]["id"].as_str().unwrap_or(""),
            request["body"]["from"]["key"].as_str().unwrap_or("unknown")
        );
    }
}

async fn respond(bridge: &PeerBridge, id: &str, accept: bool) {
    if id.trim().is_empty() {
        println!("usage: {} <id>", if accept { "accept" } else { "decline" });
        return;
    }
    let outcome = if accept {
        bridge.accept_request(id.trim()).await
    } else {
        bridge.decline_request(id.trim()).await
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

async fn block(bridge: &PeerBridge, args: &str) {
    match PeerKey::parse(args) {
        Ok(peer) => result(bridge.block_peer(peer).await, "peer blocked"),
        Err(error) => println!("invalid peer key: {error}"),
    }
}
async fn profile(bridge: &PeerBridge, args: &str) {
    match args.split_once(char::is_whitespace).unwrap_or((args, "")) {
        ("show", _) => match bridge.profile_get().await {
            Ok(profile) => println!("{profile:#}"),
            Err(error) => println!("could not read profile: {error}"),
        },
        ("set", rest) => {
            let (field, value) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            match field {
                "name" if !value.is_empty() => result(
                    bridge.profile_set_name(value.to_owned()).await,
                    "profile updated",
                ),
                "bio" => result(
                    bridge
                        .profile_set_bio((!value.is_empty()).then(|| value.to_owned()))
                        .await,
                    "profile updated",
                ),
                _ => println!("usage: profile set <name|bio> <value>"),
            }
        }
        _ => println!("usage: profile show | profile set <name|bio> <value>"),
    }
}

async fn friends(bridge: &PeerBridge) {
    let Ok(snapshot) = bridge.snapshot().await else {
        println!("could not read snapshot");
        return;
    };
    let edges = snapshot["edges"].as_array();
    let friends: Vec<_> = edges
        .into_iter()
        .flatten()
        .filter(|edge| {
            edge["deleted_at"].is_null()
                && matches!(edge["status"].as_str(), Some("accepted") | Some("allowed"))
                && edge["peer_key"].is_string()
        })
        .collect();
    if friends.is_empty() {
        println!("no friends yet");
        return;
    }
    let online = snapshot["online"].as_array();
    for edge in friends {
        let key = edge["peer_key"].as_str().unwrap_or("");
        let name = edge["alias"]
            .as_str()
            .or_else(|| edge["card"]["name"].as_str())
            .unwrap_or("unnamed");
        println!(
            "{name} [{}]",
            if online.is_some_and(|items| items.iter().any(|item| item.as_str() == Some(key))) {
                "online"
            } else {
                "offline"
            }
        );
    }
}

async fn watch(bridge: &PeerBridge, changes: &Notify, lines: &mut Lines<BufReader<Stdin>>) {
    let mut previous = String::new();
    println!("watching snapshots; type `stop` to return");
    loop {
        tokio::select! {
            _ = changes.notified() => if let Ok(snapshot) = bridge.snapshot().await {
                let current = format!("{snapshot:#}");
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

fn key_text(key: &PeerKey) -> Result<String, String> {
    key.canonical_text().map_err(|e| e.to_string())
}

fn result<T, E: std::fmt::Display>(result: Result<T, E>, success: &str) {
    match result {
        Ok(_) => println!("{success}"),
        Err(e) => println!("operation failed: {e}"),
    }
}
