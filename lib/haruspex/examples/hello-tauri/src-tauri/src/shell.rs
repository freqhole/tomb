use std::sync::Arc;

use crate::runtime;
use haruspex::peer::{changed_event, ChangeHook, PeerBridge};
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
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    let reply = match bridge.call(method, params).await {
        Ok(value) => json!({ "ok": true, "value": value }),
        Err(error) => json!({ "ok": false, "error": error }),
    };
    Ok(reply)
}

// electron equivalent: ipcMain.handle forwards a request to PeerBridge::call and
// PeerCore's change hook sends changed_event() to the renderer.
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let on_change: ChangeHook = Arc::new(move || {
                let _ = handle.emit("haruspex_event", changed_event());
            });
            let data_dir = app.path().app_data_dir()?.join("hello-tauri");
            let name = std::env::var("NAME").unwrap_or_else(|_| "nancy".to_owned());
            let bridge = tauri::async_runtime::block_on(runtime::open(data_dir, name, on_change))
                .map_err(std::io::Error::other)?;
            app.manage(bridge);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![haruspex_call])
        .run(tauri::generate_context!())
        .expect("failed to start hello-tauri");
}
