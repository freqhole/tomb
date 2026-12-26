use std::{io, path::PathBuf, time::Duration};

use clap::{Parser, Subcommand};
use haruspex::{
    identity::PeerKey,
    peer::{
        bootstrap::{open_bootstrap, BootstrapOptions, BootstrapState, CreateIdentityInput},
        PeerBridge,
    },
};
use tokio::time::sleep;

#[derive(Parser)]
#[command(
    name = "hello-cli",
    about = "a small terminal peer using haruspex",
    disable_help_subcommand = true
)]
struct Args {
    #[arg(
        long = "instance",
        env = "NAME",
        default_value = "default",
        global = true
    )]
    instance: String,
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Init {
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        bio: Option<String>,
    },
    Link,
    Help,
    Whoami,
    Add {
        key: String,
        message: Option<String>,
    },
    Requests,
    Accept {
        id: String,
    },
    Decline {
        id: String,
    },
    Friends,
    Block {
        key: String,
    },
    Profile {
        #[command(subcommand)]
        command: ProfileCommand,
    },
    Watch,
    Quit,
}

#[derive(Subcommand)]
enum ProfileCommand {
    Show,
    Set { field: String, value: String },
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
    match run().await {
        Ok(true) => {}
        Ok(false) => std::process::exit(1),
        Err(error) => {
            eprintln!("error: {error}");
            std::process::exit(1);
        }
    }
}

async fn run() -> Result<bool, String> {
    let args = Args::parse();
    if !valid_instance_name(&args.instance) {
        return Err(
            "instance name must contain only letters, digits, hyphens, or underscores".into(),
        );
    }
    let data_dir = args.data_dir.unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(".data")
            .join(&args.instance)
    });
    let bootstrap = open_bootstrap(BootstrapOptions::new(data_dir))
        .await
        .map_err(|error| error.to_string())?;
    let result = async {
        match args.command {
            Command::Init { name, bio } => init(&bootstrap, (name, bio)).await.map(|()| true),
            Command::Link => link(&bootstrap).await.map(|()| true),
            command if matches!(bootstrap.state(), BootstrapState::Ready { .. }) => {
                dispatch(PeerBridge::from_bootstrap(bootstrap.clone()), command)
                    .await
                    .map(|()| true)
            }
            _ => {
                println!("no identity here; run `init` to create one or `link` to connect one.");
                Ok(false)
            }
        }
    }
    .await;
    let shutdown = bootstrap
        .shutdown()
        .await
        .map_err(|error| error.to_string());
    match (result, shutdown) {
        (Err(error), Err(shutdown)) => Err(format!("{error}; shutdown failed: {shutdown}")),
        (result, Ok(())) => result,
        (Ok(_), Err(error)) => Err(error),
    }
}

async fn init(
    bootstrap: &haruspex::peer::bootstrap::Bootstrap,
    (name, bio): (Option<String>, Option<String>),
) -> Result<(), String> {
    let name = match name {
        Some(name) => name,
        None => {
            println!("enter your name:");
            let mut name = String::new();
            io::stdin()
                .read_line(&mut name)
                .map_err(|error| error.to_string())?;
            name.trim().to_owned()
        }
    };
    let mut profile = CreateIdentityInput::new(name);
    profile.bio = bio;
    bootstrap
        .create_identity(profile)
        .await
        .map_err(|error| error.to_string())?;
    println!("identity created");
    Ok(())
}

async fn link(bootstrap: &haruspex::peer::bootstrap::Bootstrap) -> Result<(), String> {
    let offer = bootstrap
        .connect_existing()
        .await
        .map_err(|error| error.to_string())?;
    println!("link offer: {offer}");
    let mut confirmed = false;
    loop {
        match bootstrap.state() {
            BootstrapState::Ready { .. } => {
                println!("identity linked");
                return Ok(());
            }
            BootstrapState::Failed { error } => return Err(error.to_string()),
            BootstrapState::Empty => return Err("link cancelled".into()),
            BootstrapState::Linking { offer: Some(offer) } if !confirmed => {
                if let Some(words) = offer.words {
                    println!(
                        "compare these words with the other device: {}",
                        words.join(" ")
                    );
                    println!("enter yes to accept, or anything else to reject:");
                    let mut answer = String::new();
                    io::stdin()
                        .read_line(&mut answer)
                        .map_err(|error| error.to_string())?;
                    bootstrap
                        .confirm_link(answer.trim() == "yes")
                        .map_err(|error| error.to_string())?;
                    confirmed = true;
                }
            }
            _ => {}
        }
        sleep(Duration::from_millis(200)).await;
    }
}

async fn dispatch(bridge: PeerBridge, command: Command) -> Result<(), String> {
    match command {
        Command::Help => println!(
            "whoami | add <key> [message] | requests | accept <id> | decline <id> | friends | block <key> | profile show | profile set <name|bio> <value> | watch | quit"
        ),
        Command::Whoami => {
            let snapshot = bridge.snapshot().await.map_err(|error| error.to_string())?;
            println!(
                "{} ({})",
                snapshot.get("name").and_then(|value| value.as_str()).unwrap_or("unnamed"),
                snapshot.get("key").and_then(|value| value.as_str()).unwrap_or("unknown")
            );
        }
        Command::Add { key, message } => {
            let peer = PeerKey::parse(&key).map_err(|error| error.to_string())?;
            bridge.add_friend(peer, message).await.map_err(|error| error.to_string())?;
            println!("friend request queued");
        }
        Command::Requests => requests(&bridge).await?,
        Command::Accept { id } => {
            bridge.accept_request(&id).await.map_err(|error| error.to_string())?;
            println!("request accepted");
        }
        Command::Decline { id } => {
            bridge.decline_request(&id).await.map_err(|error| error.to_string())?;
            println!("request declined");
        }
        Command::Friends => friends(&bridge).await?,
        Command::Block { key } => {
            let peer = PeerKey::parse(&key).map_err(|error| error.to_string())?;
            bridge.block_peer(peer).await.map_err(|error| error.to_string())?;
            println!("peer blocked");
        }
        Command::Profile { command } => profile(&bridge, command).await?,
        Command::Watch => watch(&bridge).await?,
        Command::Quit => {}
        Command::Init { .. } | Command::Link => unreachable!(),
    }
    Ok(())
}

async fn requests(bridge: &PeerBridge) -> Result<(), String> {
    let snapshot = bridge.snapshot().await.map_err(|error| error.to_string())?;
    let requests = snapshot
        .get("pendingRequests")
        .and_then(|value| value.as_array());
    if requests.is_none_or(Vec::is_empty) {
        println!("no incoming requests");
    } else {
        for request in requests.into_iter().flatten() {
            println!(
                "{} from {}",
                request["envelope"]["id"].as_str().unwrap_or(""),
                request["body"]["from"]["key"].as_str().unwrap_or("unknown")
            );
        }
    }
    Ok(())
}

async fn friends(bridge: &PeerBridge) -> Result<(), String> {
    let snapshot = bridge.snapshot().await.map_err(|error| error.to_string())?;
    let online = snapshot.get("online").and_then(|value| value.as_array());
    let mut found = false;
    for edge in snapshot
        .get("edges")
        .and_then(|value| value.as_array())
        .into_iter()
        .flatten()
    {
        let status = edge["status"].as_str();
        let key = edge["peer_key"].as_str().unwrap_or("");
        if edge["deleted_at"].is_null() && matches!(status, Some("accepted") | Some("allowed")) {
            found = true;
            let name = edge["alias"]
                .as_str()
                .or_else(|| edge["card"]["name"].as_str())
                .unwrap_or("unnamed");
            let presence = if online
                .is_some_and(|peers| peers.iter().any(|peer| peer.as_str() == Some(key)))
            {
                "online"
            } else {
                "offline"
            };
            println!("{name} [{presence}]");
        }
    }
    if !found {
        println!("no friends yet");
    }
    Ok(())
}

async fn profile(bridge: &PeerBridge, command: ProfileCommand) -> Result<(), String> {
    let result = match command {
        ProfileCommand::Show => bridge.profile_get().await,
        ProfileCommand::Set { field, value } => match field.as_str() {
            "name" => bridge.profile_set_name(value).await,
            "bio" => bridge.profile_set_bio(Some(value)).await,
            _ => return Err("usage: profile set <name|bio> <value>".into()),
        },
    };
    println!("{:#}", result.map_err(|error| error.to_string())?);
    Ok(())
}

async fn watch(bridge: &PeerBridge) -> Result<(), String> {
    println!("watching snapshots; press ctrl-c to stop");
    loop {
        println!(
            "{:#}",
            bridge.snapshot().await.map_err(|error| error.to_string())?
        );
        tokio::select! {
            _ = tokio::signal::ctrl_c() => return Ok(()),
            _ = sleep(Duration::from_secs(2)) => {}
        }
    }
}

fn valid_instance_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}
