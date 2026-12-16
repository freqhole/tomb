//! webauthn handlers for p2p transport
//!
//! the same register/login flow as the http handlers in
//! server/src/auth/freq_webauthn.rs, served over p2p (no cookie support): both
//! drive haruspex's `PasskeyService`, so the ceremony and the account rules
//! exist once. here the nonce returned by the start handlers is echoed back in
//! the finish body, the origin is checked against `allowed_origins`, and a
//! `node_id` injected by the p2p handler (from the authenticated connection)
//! is linked to the account. challenges expire after
//! `server.auth.webauthn_challenge_ttl_minutes`.
//!
//! the ceremony handlers are only compiled with the `webauthn` feature; without
//! it they return a "not enabled" error.

use crate::error::ErrorDetail;
use crate::offal::caller::Caller;
use crate::response::GrimoireResponse;
use serde::Deserialize;
use serde_json::{json, Value as JsonValue};

fn failure(error_type: &str, title: &str, detail: &str) -> GrimoireResponse<JsonValue> {
    GrimoireResponse::failure(
        detail,
        vec![ErrorDetail {
            error_type: error_type.to_string(),
            title: title.to_string(),
            detail: detail.to_string(),
        }],
    )
}

fn bad_request(detail: &str) -> GrimoireResponse<JsonValue> {
    failure("bad_request", "bad request", detail)
}

fn unauthorized(detail: &str) -> GrimoireResponse<JsonValue> {
    failure("unauthorized", "unauthorized", detail)
}

fn parse<T: serde::de::DeserializeOwned>(
    body: JsonValue,
) -> Result<T, GrimoireResponse<JsonValue>> {
    serde_json::from_value(body)
        .map_err(|error| bad_request(&format!("invalid request body: {error}")))
}

// ============================================================================
// ceremony handlers (feature-gated)
// ============================================================================

#[cfg(feature = "webauthn")]
mod ceremony {
    use super::*;
    use crate::users::accounts::user_from_account;
    use crate::users::webauthn_ceremony::{passkey_service, rp_id_for, WebauthnCeremonyError};
    use haruspex::webauthn::{PasskeyError, PasskeyOrigin, RegisterStart, RegistrationPolicy};

    #[derive(Debug, Deserialize)]
    struct StartRegister {
        username: String,
        /// browser origin (window.location.origin) - used to derive rp_id
        origin: String,
        /// invite code, required unless the node is already trusted and linked
        invite_code: Option<String>,
        /// injected by the p2p handler
        node_id: Option<String>,
    }

    #[derive(Debug, Deserialize)]
    struct FinishRegister {
        nonce: String,
        /// must match what was sent to start
        origin: String,
        /// the RegisterPublicKeyCredential json from navigator.credentials.create()
        credential: JsonValue,
        node_id: Option<String>,
    }

    #[derive(Debug, Deserialize)]
    struct StartLogin {
        /// optional: omitted selects discoverable credentials
        username: Option<String>,
        origin: String,
    }

    #[derive(Debug, Deserialize)]
    struct FinishLogin {
        nonce: String,
        origin: String,
        /// the PublicKeyCredential json from navigator.credentials.get()
        credential: JsonValue,
        node_id: Option<String>,
    }

    /// the rp id for an origin the config allows
    fn rp_id(origin: &str) -> Result<String, GrimoireResponse<JsonValue>> {
        let config = crate::config::get_config();
        let allowed = config
            .server
            .as_ref()
            .map(|s| s.auth.allowed_origins.as_slice())
            .unwrap_or(&[]);
        if !allowed.iter().any(|o| o == "any" || o == origin) {
            return Err(failure(
                "forbidden",
                "forbidden",
                &format!("origin '{origin}' is not in allowed_origins"),
            ));
        }
        rp_id_for(origin).map_err(|_| bad_request("could not extract rp_id from origin url"))
    }

    fn passkey_failure(error: PasskeyError) -> GrimoireResponse<JsonValue> {
        if error.is_client_error() {
            bad_request(&error.to_string())
        } else {
            failure("internal_error", "internal error", &error.to_string())
        }
    }

    async fn service() -> Result<haruspex::webauthn::PasskeyService, GrimoireResponse<JsonValue>> {
        passkey_service().await.map_err(|error| match error {
            WebauthnCeremonyError::BadRequest(m) | WebauthnCeremonyError::Internal(m) => {
                failure("internal_error", "internal error", &m)
            }
        })
    }

    fn now() -> i64 {
        time::OffsetDateTime::now_utc().unix_timestamp()
    }

    fn origin_of<'a>(origin: &'a str, rp_id: &'a str) -> PasskeyOrigin<'a> {
        PasskeyOrigin { origin, rp_id }
    }

    pub async fn register_start(body: JsonValue) -> GrimoireResponse<JsonValue> {
        let req: StartRegister = match parse(body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let rp_id = match rp_id(&req.origin) {
            Ok(id) => id,
            Err(response) => return response,
        };
        let service = match service().await {
            Ok(service) => service,
            Err(response) => return response,
        };
        let node_is_trusted = match &req.node_id {
            Some(node_id) => crate::federation::is_known_peer(node_id).await,
            None => false,
        };
        match service
            .register_start(
                origin_of(&req.origin, &rp_id),
                RegisterStart {
                    username: &req.username,
                    invite_code: req.invite_code.as_deref(),
                    node_id: req.node_id.as_deref(),
                    policy: RegistrationPolicy::InviteOnly { node_is_trusted },
                },
                now(),
            )
            .await
        {
            Ok((challenge, nonce)) => GrimoireResponse::success(
                "registration challenge created",
                json!({ "nonce": nonce, "challenge": challenge }),
            ),
            Err(error) => passkey_failure(error),
        }
    }

    pub async fn register_finish(body: JsonValue) -> GrimoireResponse<JsonValue> {
        let req: FinishRegister = match parse(body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let rp_id = match rp_id(&req.origin) {
            Ok(id) => id,
            Err(response) => return response,
        };
        let service = match service().await {
            Ok(service) => service,
            Err(response) => return response,
        };
        match service
            .register_finish(
                origin_of(&req.origin, &rp_id),
                &req.nonce,
                req.credential,
                req.node_id.as_deref(),
                now(),
            )
            .await
        {
            Ok(account) => {
                let user = user_from_account(account);
                GrimoireResponse::success(
                    "registration successful",
                    json!({ "user_id": user.id, "username": user.username }),
                )
            }
            Err(error) => passkey_failure(error),
        }
    }

    pub async fn login_start(body: JsonValue) -> GrimoireResponse<JsonValue> {
        let req: StartLogin = match parse(body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let rp_id = match rp_id(&req.origin) {
            Ok(id) => id,
            Err(response) => return response,
        };
        let service = match service().await {
            Ok(service) => service,
            Err(response) => return response,
        };
        match service
            .login_start(
                origin_of(&req.origin, &rp_id),
                req.username.as_deref(),
                now(),
            )
            .await
        {
            Ok((challenge, nonce)) => GrimoireResponse::success(
                "authentication challenge created",
                json!({ "nonce": nonce, "challenge": challenge }),
            ),
            Err(error) => passkey_failure(error),
        }
    }

    pub async fn login_finish(body: JsonValue) -> GrimoireResponse<JsonValue> {
        let req: FinishLogin = match parse(body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let rp_id = match rp_id(&req.origin) {
            Ok(id) => id,
            Err(response) => return response,
        };
        let service = match service().await {
            Ok(service) => service,
            Err(response) => return response,
        };
        match service
            .login_finish(
                origin_of(&req.origin, &rp_id),
                &req.nonce,
                req.credential,
                req.node_id.as_deref(),
                now(),
            )
            .await
        {
            Ok(account) => {
                let user = user_from_account(account);
                GrimoireResponse::success(
                    "authentication successful",
                    json!({ "user_id": user.id, "username": user.username }),
                )
            }
            Err(error) => passkey_failure(error),
        }
    }
}

#[cfg(not(feature = "webauthn"))]
mod ceremony {
    use super::*;

    fn not_enabled() -> GrimoireResponse<JsonValue> {
        failure(
            "not_enabled",
            "not enabled",
            "server was built without webauthn support",
        )
    }

    pub async fn register_start(_body: JsonValue) -> GrimoireResponse<JsonValue> {
        not_enabled()
    }
    pub async fn register_finish(_body: JsonValue) -> GrimoireResponse<JsonValue> {
        not_enabled()
    }
    pub async fn login_start(_body: JsonValue) -> GrimoireResponse<JsonValue> {
        not_enabled()
    }
    pub async fn login_finish(_body: JsonValue) -> GrimoireResponse<JsonValue> {
        not_enabled()
    }
}

/// path: POST /api/auth/webauthn/register/start
pub async fn register_start(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony::register_start(body).await
}

/// path: POST /api/auth/webauthn/register/finish
pub async fn register_finish(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony::register_finish(body).await
}

/// start passkey authentication. an omitted username selects the
/// discoverable-credential flow.
///
/// path: POST /api/auth/webauthn/login/start
pub async fn login_start(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony::login_start(body).await
}

/// finish passkey authentication, linking the connecting node to the account
/// so its later requests need no passkey.
///
/// path: POST /api/auth/webauthn/login/finish
pub async fn login_finish(_caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    ceremony::login_finish(body).await
}

// ============================================================================
// passkey management handlers (authenticated: caller must be a known peer)
// ============================================================================

/// list the caller's passkeys
///
/// path: GET /api/auth/webauthn/passkeys
/// owner-only: the query is scoped to caller.user_id, with no admin override.
pub async fn list_passkeys(caller: &Caller, _body: JsonValue) -> GrimoireResponse<JsonValue> {
    use crate::users::WebAuthnService;

    if !caller.is_member() {
        return unauthorized("must be authenticated to list passkeys");
    }
    let creds = WebAuthnService::new()
        .list_credentials_meta(&caller.user_id)
        .await;
    if !creds.is_success() {
        return GrimoireResponse::failure("failed to list passkeys", creds.errors);
    }
    let summaries: Vec<JsonValue> = creds
        .data
        .unwrap_or_default()
        .into_iter()
        .map(|c| {
            json!({
                "id": c.id,
                "created_at": c.created_at,
                "last_used_at": c.last_used_at,
                "name": c.name,
            })
        })
        .collect();
    GrimoireResponse::success("ok", json!(summaries))
}

/// path: POST /api/auth/webauthn/passkeys/delete
/// owner-only: the delete is scoped to (credential_id, caller.user_id), so
/// another user's credential cannot be deleted even with a valid row id.
#[derive(Debug, Deserialize)]
struct DeletePasskeyBody {
    credential_id: String,
}

pub async fn delete_passkey(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    use crate::users::WebAuthnService;

    if !caller.is_member() {
        return unauthorized("must be authenticated to delete a passkey");
    }
    let req: DeletePasskeyBody = match parse(body) {
        Ok(req) => req,
        Err(response) => return response,
    };
    let result = WebAuthnService::new()
        .delete_credential(&req.credential_id, &caller.user_id)
        .await;
    if !result.is_success() {
        return GrimoireResponse::failure("failed to delete passkey", result.errors);
    }
    GrimoireResponse::success("passkey deleted", json!({}))
}

/// link an external node_id (e.g. a tauri/charnel app) to the caller's
/// account. the calling browser node must already be authenticated.
///
/// path: POST /api/auth/webauthn/link-node
/// owner-only: always links to caller.user_id.
#[derive(Debug, Deserialize)]
struct LinkNodeBody {
    /// node_id of the device to add as an allowed peer
    node_id: String,
}

pub async fn link_node(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    use crate::users::UserService;

    if !caller.is_member() {
        return unauthorized("must be authenticated to link a device");
    }
    let req: LinkNodeBody = match parse(body) {
        Ok(req) => req,
        Err(response) => return response,
    };
    if req.node_id.len() != 64 || !req.node_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return bad_request("node_id must be a 64-character hex string");
    }
    let result = UserService::new()
        .add_peer_node(&caller.user_id, &req.node_id, Some("passkey link"))
        .await;
    if !result.is_success() {
        return GrimoireResponse::failure("failed to link node", result.errors);
    }
    notify_device_linked(req.node_id.clone());
    GrimoireResponse::success(
        "node linked",
        json!({ "user_id": caller.user_id, "node_id": req.node_id }),
    )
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
        let payload = json!({ "peer_addr": peer_addr, "server_name": server_name });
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
