use std::sync::Arc;

use crate::runtime;
use haruspex::peer::{changed_event, ChangeHook, PeerBridge};
use serde_json::{json, Value};
use tauri::{Emitter, Manager, State};

#[derive(Default)]
struct StartupError(std::sync::RwLock<Option<String>>);

#[tauri::command]
async fn haruspex_call(bridge: State<'_, PeerBridge>, request: Value) -> Result<Value, String> {
    let Some(method) = request.get("method").and_then(Value::as_str) else {
        tracing::debug!("tauri bridge call rejected: missing method");
        return Ok(json!({
            "ok": false,
            "error": { "code": "bad_request", "message": "request method must be a string" }
        }));
    };
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    tracing::debug!(method = %method, params_size = params.to_string().len(), "tauri bridge call");
    let reply = match bridge.call(method, params).await {
        Ok(value) => {
            tracing::debug!(method = %method, "tauri bridge call ok");
            json!({ "ok": true, "value": value })
        }
        Err(error) => {
            tracing::debug!(method = %method, code = error.code, "tauri bridge call error");
            json!({ "ok": false, "error": error })
        }
    };
    Ok(reply)
}

#[tauri::command]
fn startup_error(error: State<'_, StartupError>) -> Option<String> {
    error.0.read().ok().and_then(|error| error.clone())
}

#[tauri::command]
fn log_from_webview(level: String, message: String) {
    match level.as_str() {
        "error" => tracing::error!(source = "webview", message),
        "warn" => tracing::warn!(source = "webview", message),
        "info" => tracing::info!(source = "webview", message),
        _ => tracing::debug!(source = "webview", message),
    }
}

fn shutdown_peer(bridge: &PeerBridge) {
    if let Err(error) = tauri::async_runtime::block_on(bridge.shutdown()) {
        tracing::error!(code = "hello_tauri.peer_shutdown_failed", %error, "could not shut down peer");
    }
}

// electron equivalent: ipcMain.handle forwards a request to PeerBridge::call and
// PeerCore's change hook sends changed_event() to the renderer.
pub fn run() {
    fn arg_value(name: &str) -> Option<String> {
        let mut args = std::env::args_os().skip(1);
        while let Some(arg) = args.next() {
            if arg == name {
                return args.next().and_then(|value| value.into_string().ok());
            }
            let prefix = format!("{name}=");
            if let Some(arg) = arg.to_string_lossy().strip_prefix(&prefix) {
                return Some(arg.to_owned());
            }
        }
        None
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let on_change: ChangeHook =
                Arc::new(
                    move || match handle.emit("haruspex_event", changed_event()) {
                        Ok(_) => tracing::debug!("emitted change event"),
                        Err(error) => {
                            tracing::error!(error = %error, "failed to emit change event")
                        }
                    },
                );
            let name = arg_value("--name").unwrap_or_else(|| "nancy".to_owned());
            let data_dir = arg_value("--data-dir")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| {
                    app.path()
                        .app_data_dir()
                        .map(|path| path.join("hello-tauri").join(&name))
                        .unwrap_or_else(|_| std::path::PathBuf::from(".data").join(&name))
                });
            tracing::info!(name = %name, path = %data_dir.display(), "starting tauri peer");
            app.manage(StartupError::default());
            match tauri::async_runtime::block_on(runtime::open(data_dir, on_change)) {
                Ok(bridge) => {
                    let handle = app.handle().clone();
                    let subscription = tauri::async_runtime::block_on(async {
                        bridge.subscribe_events(move |event| {
                            if let Err(error) = handle.emit("haruspex_event", event) {
                                tracing::error!(%error, "failed to emit peer event");
                            }
                        })
                    })?;
                    app.manage(subscription);
                    app.manage(bridge);
                }
                Err(error) => {
                    tracing::error!(error = %error, "tauri peer startup failed");
                    app.manage(StartupError(std::sync::RwLock::new(Some(error))));
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            haruspex_call,
            startup_error,
            log_from_webview
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                if let Some(bridge) = window.try_state::<PeerBridge>() {
                    shutdown_peer(&bridge);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to start hello-tauri")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                if let Some(bridge) = app.try_state::<PeerBridge>() {
                    shutdown_peer(&bridge);
                }
            }
        });
}
