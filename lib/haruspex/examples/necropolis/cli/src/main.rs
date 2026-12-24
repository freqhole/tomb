use std::{collections::HashSet, time::Duration};

use haruspex::peer::{
    bootstrap::{open_bootstrap, BootstrapOptions},
    PeerBridge,
};
use serde_json::Value;
use tokio::time::sleep;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,haruspex=debug")),
        )
        .init();

    let Some(name) = std::env::args().nth(1) else {
        eprintln!("usage: necropolis-cli <cast-name>");
        std::process::exit(2);
    };
    let mut options = BootstrapOptions::new(".");
    options.memory = true;
    options.seed = Some(name);
    let bootstrap = match open_bootstrap(options).await {
        Ok(bootstrap) => bootstrap,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    };
    let bridge = PeerBridge::from_bootstrap(bootstrap);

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
