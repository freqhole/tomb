use std::{collections::HashSet, io, sync::Arc, time::Duration};

use haruspex::{
    peer::{
        bootstrap::{open_bootstrap, BootstrapOptions, BootstrapState},
        changed_event, PeerBridge, PeerCore,
    },
    social::OrderedPage,
    testing::{
        peer::{cast_key, CastName},
        serve_bridge,
        world::cast_seed,
    },
};
use serde_json::Value;
use tokio::{
    sync::broadcast,
    time::{sleep, timeout},
};

#[allow(dead_code)]
#[path = "../../wall/haruspex.rs"]
mod wall;

mod cast;

type Error = Box<dyn std::error::Error + Send + Sync>;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,haruspex=info")),
        )
        .with_file(true)
        .with_line_number(true)
        .with_writer(io::stderr)
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    const USAGE: &str = "usage: necropolis [cast-links] [--cast nancy,sluggo] [--owner <key[,key...]|any>]\n       necropolis <cast-name> --serve-bridge <port> --token <token>\n       necropolis --chat-scenario";
    let result = match args.as_slice() {
        [help] if help == "--help" || help == "-h" => {
            println!("{USAGE}");
            Ok(())
        }
        [scenario] if scenario == "--chat-scenario" => chat_scenario().await,
        [name, flags @ ..] if flags.iter().any(|flag| flag == "--serve-bridge") => {
            serve_seeded(name, flags).await
        }
        _ => cast::run(&args).await,
    };
    if let Err(error) = result {
        eprintln!("necropolis: {error}");
        std::process::exit(1);
    }
}

async fn serve_seeded(name: &str, flags: &[String]) -> Result<(), Error> {
    let flag = |name: &str| {
        let at = flags.iter().position(|arg| arg == name)?;
        flags.get(at + 1).cloned()
    };
    let port = flag("--serve-bridge")
        .ok_or("--serve-bridge needs a port number")?
        .parse()
        .map_err(|_| "--serve-bridge needs a port number")?;
    let token = flag("--token")
        .filter(|token| !token.is_empty())
        .ok_or("--serve-bridge needs --token <token>")?;
    let (events, _) = broadcast::channel(64);
    let mut options = BootstrapOptions::new(".");
    options.memory = true;
    options.seed = Some(cast_seed(name)?);
    let sender = events.clone();
    options.on_change = Some(Arc::new(move || {
        let _ = sender.send(changed_event());
    }));
    let bootstrap = match open_bootstrap(options).await {
        Ok(bootstrap) => bootstrap,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    let BootstrapState::Ready { peer } = bootstrap.state() else {
        eprintln!("seeded peer is not ready");
        std::process::exit(1);
    };
    let _wall = match wall::open(&peer).await {
        Ok(wall) => wall,
        Err(error) => {
            eprintln!("could not initialize wall: {error}");
            std::process::exit(1);
        }
    };
    let bridge = Arc::new(PeerBridge::from_bootstrap(bootstrap));
    let result = tokio::select! {
        result = serve_bridge(bridge.clone(), events, ([127, 0, 0, 1], port).into(), token) => result,
        result = tokio::signal::ctrl_c() => result,
        _ = async {
            loop {
                match bridge.snapshot().await {
                    Ok(snapshot) => print_friends(&snapshot),
                    Err(error) => eprintln!("could not read peer snapshot: {error}"),
                }
                sleep(Duration::from_secs(3)).await;
            }
        } => unreachable!(),
    };
    bridge.shutdown().await?;
    result?;
    Ok(())
}

async fn chat_scenario() -> Result<(), Error> {
    let mut nancy_options = BootstrapOptions::new(".");
    nancy_options.memory = true;
    nancy_options.seed = Some(cast_seed("nancy")?);
    let mut sluggo_options = BootstrapOptions::new(".");
    sluggo_options.memory = true;
    sluggo_options.seed = Some(cast_seed("sluggo")?);
    let nancy = open_bootstrap(nancy_options).await?;
    let sluggo = open_bootstrap(sluggo_options).await?;
    let result = async {
        let BootstrapState::Ready { peer: nancy } = nancy.state() else {
            return Err("nancy was not ready".into());
        };
        let BootstrapState::Ready { peer: sluggo } = sluggo.state() else {
            return Err("sluggo was not ready".into());
        };
        timeout(Duration::from_secs(90), async {
            loop {
                let nancy_snapshot = nancy.snapshot().await?;
                let sluggo_snapshot = sluggo.snapshot().await?;
                if nancy_snapshot.online.contains(cast_key(CastName::Sluggo))
                    && sluggo_snapshot.online.contains(cast_key(CastName::Nancy))
                {
                    break;
                }
                sleep(Duration::from_millis(250)).await;
            }
            Ok::<_, Error>(())
        })
        .await
        .map_err(|_| "timed out waiting for both peers to come online")??;
        println!("nancy and sluggo are online over iroh");
        exchange(
            &nancy,
            &sluggo,
            CastName::Nancy,
            CastName::Sluggo,
            "hello from nancy",
        )
        .await?;
        exchange(
            &sluggo,
            &nancy,
            CastName::Sluggo,
            CastName::Nancy,
            "hello from sluggo",
        )
        .await?;
        println!("sealed chat scenario passed in both directions");
        Ok::<_, Error>(())
    }
    .await;
    nancy.shutdown().await?;
    sluggo.shutdown().await?;
    result
}

async fn exchange(
    sender: &PeerCore,
    receiver: &PeerCore,
    from: CastName,
    to: CastName,
    text: &str,
) -> Result<(), Error> {
    let outgoing = sender.chat().open(cast_key(to)).await?;
    let incoming = receiver.chat().open(cast_key(from)).await?;
    let id = sender.chat().send(&outgoing, text).await?;
    timeout(Duration::from_secs(60), async {
        loop {
            let page = receiver
                .chat()
                .messages(
                    &incoming,
                    OrderedPage::Before {
                        cursor: None,
                        limit: 50,
                    },
                )
                .await?;
            if page.items.iter().any(|message| {
                message.id == id && message.author == *cast_key(from) && message.text == text
            }) {
                return Ok::<_, Error>(());
            }
            sleep(Duration::from_millis(250)).await;
        }
    })
    .await
    .map_err(|_| format!("timed out waiting for {text:?}"))??;
    println!("{text}: received");
    Ok(())
}

fn print_friends(snapshot: &Value) {
    let online: HashSet<_> = snapshot
        .get("online")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let edges = snapshot.get("edges").and_then(Value::as_array);
    let mut found = false;
    for edge in edges.into_iter().flatten() {
        let status = edge.get("status").and_then(Value::as_str);
        if edge.get("deleted_at").is_some_and(|value| !value.is_null())
            || !matches!(status, Some("accepted" | "allowed"))
        {
            continue;
        }
        found = true;
        let key = edge.get("peer_key").and_then(Value::as_str).unwrap_or("");
        let name = edge
            .get("alias")
            .and_then(Value::as_str)
            .or_else(|| edge.get("card")?.get("name")?.as_str())
            .unwrap_or("unnamed");
        let presence = if online.contains(key) {
            "online"
        } else {
            "offline"
        };
        println!("friend {name} [{presence}]");
    }
    if !found {
        println!("no friends yet");
    }
}
