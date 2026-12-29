use std::sync::Arc;

use haruspex::peer::{
    bootstrap::{open_bootstrap, BootstrapOptions},
    changed_event, ChangeHook, PeerBridge,
};
use haruspex::testing::world::cast_seed;
use serde_json::{json, Value};
use tauri::{Emitter, Manager, State};

#[tauri::command]
async fn haruspex_call(bridge: State<'_, PeerBridge>, request: Value) -> Result<Value, String> {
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
            let mut options = match &name {
                Some(name) => {
                    let mut options = BootstrapOptions::new(".");
                    options.memory = true;
                    options.seed = Some(cast_seed(name.clone())?);
                    options
                }
                None => BootstrapOptions::new(match &data_dir {
                    Some(dir) => dir.clone(),
                    None => app.path().app_data_dir()?.join("necropolis"),
                }),
            };
            options.on_change = Some(on_change);
            let bootstrap = tauri::async_runtime::block_on(open_bootstrap(options))?;
            app.manage(PeerBridge::from_bootstrap(bootstrap));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![haruspex_call])
        .run(tauri::generate_context!())
        .expect("failed to start necropolis");
}
