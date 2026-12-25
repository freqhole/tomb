use std::{collections::HashSet, sync::Arc, time::Duration};

use haruspex::{
    peer::{
        bootstrap::{open_bootstrap, BootstrapOptions},
        changed_event, PeerBridge,
    },
    testing::serve_bridge,
};
use serde_json::Value;
use tokio::{sync::broadcast, time::sleep};

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,haruspex=debug")),
        )
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| {
        let at = args.iter().position(|arg| arg == name)?;
        args.get(at + 1).cloned()
    };
    let Some(name) = args.first().cloned() else {
        eprintln!("usage: necropolis-cli <cast-name> [--serve-bridge <port> --token <token>]");
        std::process::exit(2);
    };
    let (events, _) = broadcast::channel(64);
    let mut options = BootstrapOptions::new(".");
    options.memory = true;
    options.seed = Some(name);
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
    let bridge = Arc::new(PeerBridge::from_bootstrap(bootstrap));
    if let Some(port) = flag("--serve-bridge") {
        let port: u16 = port.parse().expect("--serve-bridge needs a port number");
        let token = flag("--token").unwrap_or_default();
        let served = serve_bridge(bridge.clone(), events, ([127, 0, 0, 1], port).into(), token);
        tokio::spawn(async move {
            if let Err(error) = served.await {
                eprintln!("dev bridge stopped: {error}");
                std::process::exit(1);
            }
        });
    }

    loop {
        match bridge.snapshot().await {
            Ok(snapshot) => print_friends(&snapshot),
            Err(error) => eprintln!("could not read peer snapshot: {error}"),
        }
        tokio::select! {
            _ = tokio::signal::ctrl_c() => break,
            _ = sleep(Duration::from_secs(3)) => {}
        }
    }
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
