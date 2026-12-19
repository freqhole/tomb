//! webauthn handlers for p2p transport: haruspex's `Ceremony` and `PasskeyApi`.
//!
//! the same register/login flow as the http handlers in
//! server/src/auth/freq_webauthn.rs, served over p2p (no cookie support): the
//! nonce returned by a start handler is echoed back in the finish body, the
//! origin is checked against `allowed_origins`, and a `node_id` injected by
//! the p2p handler (from the authenticated connection) is linked to the
//! account. the ceremony handlers are only compiled with the `webauthn`
//! feature; without it they return a "not enabled" error.

use crate::offal::caller::Caller;
use crate::response::GrimoireResponse;
use crate::users::webauthn::PasskeyStores;
use serde_json::Value as JsonValue;

#[cfg(feature = "webauthn")]
macro_rules! ceremony {
    ($method:ident, $body:expr) => {{
        match crate::users::webauthn_ceremony::open(true).await {
            Ok(ceremonies) => ceremonies.api().$method($body).await,
            Err(error) => haruspex::api::internal(error.to_string()),
        }
    }};
}

#[cfg(not(feature = "webauthn"))]
macro_rules! ceremony {
    ($method:ident, $body:expr) => {{
        let _ = &$body;
        GrimoireResponse::failure(
            "server was built without webauthn support",
            vec![crate::error::ErrorDetail::new(
                "not_enabled",
                "not enabled",
                "server was built without webauthn support",
            )],
        )
    }};
}

/// path: POST /api/auth/webauthn/register/start
pub async fn register_start(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony!(register_start_json, body)
}

/// path: POST /api/auth/webauthn/register/finish
pub async fn register_finish(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony!(register_finish_json, body)
}

/// start passkey authentication. an omitted username selects the
/// discoverable-credential flow.
///
/// path: POST /api/auth/webauthn/login/start
pub async fn login_start(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony!(login_start_json, body)
}

/// finish passkey authentication, linking the connecting node to the account
/// so its later requests need no passkey.
///
/// path: POST /api/auth/webauthn/login/finish
pub async fn login_finish(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony!(login_finish_json, body)
}

/// path: GET /api/auth/webauthn/passkeys
/// owner-only: the query is scoped to the caller, with no admin override.
pub async fn list_passkeys(caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    match PasskeyStores::open().await {
        Ok(stores) => stores.api().list(caller).await,
        Err(failed) => failed,
    }
}

/// path: POST /api/auth/webauthn/passkeys/delete
/// owner-only: the delete is scoped to (credential_id, caller), so another
/// user's credential cannot be deleted even with a valid row id.
pub async fn delete_passkey(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match PasskeyStores::open().await {
        Ok(stores) => stores.api().delete(caller, body).await,
        Err(failed) => failed,
    }
}

/// link an external node_id (e.g. a tauri/charnel app) to the caller's
/// account. the calling browser node must already be authenticated.
///
/// path: POST /api/auth/webauthn/link-node
/// owner-only: always links to the caller's account.
pub async fn link_node(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match PasskeyStores::open().await {
        Ok(stores) => stores.api().link_node(caller, body).await,
        Err(failed) => failed,
    }
}

/// path: POST /api/auth/profile/passkey-name
pub async fn update_passkey_name(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match PasskeyStores::open().await {
        Ok(stores) => stores.api().rename(caller, body).await,
        Err(failed) => failed,
    }
}
