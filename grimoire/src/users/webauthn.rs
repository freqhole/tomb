//! the app's side of passkey management: the stores, and what happens when a
//! device is linked. haruspex's `PasskeyApi` does the work.

use crate::database;
use crate::error::ErrorDetail;
use crate::response::GrimoireResponse;
use haruspex::api::passkeys::{PasskeyApi, PasskeyEvents};
use haruspex::credential::sqlite::SqliteCredentialStore;
use haruspex::device::sqlite::SqliteDeviceStore;
use serde_json::Value as JsonValue;

struct Events;

impl PasskeyEvents for Events {
    fn device_linked(&self, node_id: &str) {
        notify_device_linked(node_id.to_string());
    }
}

/// fire-and-forget P2P notification to charnel so it can show a
/// "browse remote" toast
fn notify_device_linked(linked_node_id: String) {
    let server_name = crate::config::get_config()
        .server
        .as_ref()
        .map(|s| s.name.clone())
        .unwrap_or_else(|| "freqhole".to_string());
    let peer_addr = crate::federation::get_node_id().unwrap_or_default();
    tokio::spawn(async move {
        let payload = serde_json::json!({ "peer_addr": peer_addr, "server_name": server_name });
        let body_str = serde_json::to_string(&payload).unwrap_or_default();
        if let Err(e) = crate::federation::p2p_client::api_request(
            &linked_node_id,
            "POST",
            "/api/internal/device-linked",
            Some(body_str),
        )
        .await
        {
            tracing::warn!(error = %e, "failed to notify charnel of device link");
        }
    });
}

/// the stores one passkey request works on.
pub(crate) struct PasskeyStores {
    passkeys: SqliteCredentialStore,
    devices: SqliteDeviceStore,
}

impl PasskeyStores {
    pub(crate) async fn open() -> Result<Self, GrimoireResponse<JsonValue>> {
        let pool = database::connect_haruspex().await.map_err(|error| {
            GrimoireResponse::failure(
                "failed to open the passkey store",
                vec![ErrorDetail::new(
                    "database_error",
                    "Database Error",
                    error.to_string(),
                )],
            )
        })?;
        Ok(Self {
            passkeys: SqliteCredentialStore::new(pool.clone()),
            devices: SqliteDeviceStore::new(pool),
        })
    }

    pub(crate) fn api(&self) -> PasskeyApi<'_, SqliteCredentialStore, SqliteDeviceStore> {
        PasskeyApi {
            passkeys: &self.passkeys,
            devices: &self.devices,
            events: &Events,
        }
    }
}
