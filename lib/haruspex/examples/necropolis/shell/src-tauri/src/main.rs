use std::sync::Arc;

use haruspex::peer::{
    bootstrap::BootstrapOptions, changed_event, ChangeHook, DeviceApp, PeerBridge,
};
use haruspex::testing::world::cast_seed;
use serde_json::{json, Value};
use tauri::{Emitter, Manager, RunEvent, State};

#[allow(dead_code, unused_imports)]
#[path = "../../../wall/haruspex.rs"]
mod wall;

#[tauri::command]
async fn haruspex_call(
    bridge: State<'_, Arc<PeerBridge>>,
    request: Value,
) -> Result<Value, String> {
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        return Ok(json!({
            "ok": false,
            "error": { "code": "bad_request", "message": "request method must be a string" }
        }));
    };
    Ok(
        match bridge
            .call(
                method,
                request.get("params").cloned().unwrap_or_else(|| json!({})),
            )
            .await
        {
            Ok(value) => json!({ "ok": true, "value": value }),
            Err(error) => json!({ "ok": false, "error": error }),
        },
    )
}

fn arg_value(name: &str) -> Option<String> {
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        if arg == name {
            return args.next().and_then(|value| value.into_string().ok());
        }
        if let Some(value) = arg.to_string_lossy().strip_prefix(&format!("{name}=")) {
            return Some(value.to_owned());
        }
    }
    None
}

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn,haruspex=info")),
        )
        .with_file(true)
        .with_line_number(true)
        .init();

    // without --name the shell runs as the user's own persisted identity; with it, as that cast member.
    let name = arg_value("--name").filter(|name| !name.is_empty());
    let data_dir = arg_value("--data-dir").map(std::path::PathBuf::from);
    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            let on_change: ChangeHook = Arc::new(move || {
                if let Err(error) = handle.emit("haruspex_event", changed_event()) {
                    tracing::debug!(%error, "could not emit peer change");
                }
            });
            let mut dir = match &data_dir {
                Some(dir) => dir.clone(),
                None => app.path().app_data_dir()?.join("necropolis"),
            };
            let seed = if let Some(name) = &name {
                let seed = cast_seed(name.clone())?;
                dir = dir.join("cast-seeds").join(name);
                Some(seed)
            } else {
                None
            };
            let mut options = BootstrapOptions::new(&dir);
            options.app = Some(DeviceApp::new("net.freqhole.necropolis", None));
            options.memory = seed.is_some();
            options.seed = seed;
            options.on_change = Some(on_change);
            let (bridge, forward) = tauri::async_runtime::block_on(async {
                let bridge = wall::open_own_bridge(options, &dir.join("wall")).await?;
                let handle = app.handle().clone();
                let forward = bridge
                    .subscribe_events(move |event| {
                        if let Err(error) = handle.emit("haruspex_event", event) {
                            tracing::debug!(%error, "could not emit peer event");
                        }
                    })?
                    .on_drop();
                Ok::<_, Box<dyn std::error::Error + Send + Sync>>((bridge, forward))
            })
            .map_err(std::io::Error::other)?;
            app.manage(bridge);
            app.manage(forward);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![haruspex_call])
        .build(tauri::generate_context!())
        .expect("failed to start necropolis")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                if let Some(bridge) = app.try_state::<Arc<PeerBridge>>() {
                    if let Err(error) = tauri::async_runtime::block_on(bridge.shutdown()) {
                        tracing::warn!(%error, "could not close the necropolis peer");
                    }
                }
            }
        });
}
