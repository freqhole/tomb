//! tauri composition root for hello: mount commands and local runtime services.

mod commands;
mod runtime;

use clap::Parser;
use futures_util::StreamExt;
use haruspex::friend::{FriendStatus, FriendStore};
use tauri::{Emitter, Manager};

fn main() {
    tracing_subscriber::fmt().with_env_filter("info").init();
    let args = runtime::Args::parse();
    if let Err(error) = args.validate_hub_request() {
        eprintln!("error: {error}");
        std::process::exit(2);
    }
    tauri::Builder::default()
        .setup(move |app| {
            let (state, mut events) = tauri::async_runtime::block_on(runtime::build_state(
                args,
                runtime::app_entry("hello-tauri", "hello tauri"),
            ))
            .map_err(std::io::Error::other)?;
            let friend_store = state.friend_store.clone();
            let friend_ids = state.friend_ids.clone();
            let refresh_ids = friend_ids.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match friend_store.list_edges(None).await {
                        Ok(edges) => {
                            let node_ids = edges
                                .into_iter()
                                .filter(|edge| {
                                    !edge.is_deleted()
                                        && matches!(
                                            edge.status,
                                            FriendStatus::Accepted | FriendStatus::Allowed
                                        )
                                })
                                .filter_map(|edge| edge.iroh_node_id.map(|node_id| node_id.node_id))
                                .collect();
                            if let Ok(mut current) = refresh_ids.write() {
                                *current = node_ids;
                            } else {
                                tracing::warn!("friend id cache lock was poisoned");
                            }
                        }
                        Err(error) => tracing::warn!(%error, "could not refresh friend ids"),
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                }
            });
            let heartbeat_handler = state.handler.clone();
            let heartbeat_endpoint = state.endpoint.clone();
            tauri::async_runtime::spawn(async move {
                heartbeat_handler
                    .run_heartbeat_loop(heartbeat_endpoint, move || {
                        friend_ids
                            .read()
                            .map(|current| current.clone())
                            .unwrap_or_default()
                    })
                    .await;
            });
            app.manage(state);
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = events.recv().await {
                    if let Some(event) = commands::event_to_hello(event) {
                        let _ = app_handle.emit("hello-event", event);
                    }
                }
            });
            let local_node_id = app.state::<runtime::AppState>().endpoint.id();
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut nearby = haruspex::augur::subscribe(local_node_id).await;
                while let Some(peer) = nearby.next().await {
                    let is_found = matches!(peer, haruspex::augur::DiscoveredPeer::Found { .. });
                    let _ = app_handle.emit(
                        "hello-event",
                        commands::HelloEvent {
                            kind: "nearby".into(),
                            peer: peer.endpoint_id().to_string(),
                            online: Some(is_found),
                            text: None,
                            file_name: None,
                            mime_type: None,
                            hash: None,
                            size: None,
                        },
                    );
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::whoami,
            commands::friend_link,
            commands::add_friend,
            commands::send_message,
            commands::send_file,
            commands::list_friends,
            commands::list_inbox
        ])
        .run(tauri::generate_context!())
        .expect("failed to run haruspex hello");
}
