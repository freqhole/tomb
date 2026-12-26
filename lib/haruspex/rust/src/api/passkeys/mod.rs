//! passkeys: the ceremonies that register and sign in with one, and the
//! signed-in account's own management of them.
//!
//! wire types and handlers over haruspex's `PasskeyService` (ceremonies,
//! `webauthn` feature) and `PasskeyManagement` (list, rename, delete). every
//! transport drives the same code: http carries the ceremony nonce in a
//! session, p2p echoes it in the finish body.

use super::support::caller::{wire_id, Caller};
use super::support::helpers::{bad_request, decode, to_value, JsonResponse};
use super::support::response::{ApiResponse, ErrorDetail};
use crate::credential::PasskeyManagement;
use crate::device::ManagedDeviceStore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use time::OffsetDateTime;
use zod_gen_derive::ZodSchema;

/// Request to start webauthn registration
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RegisterStartRequest {
    /// Username for the new account
    pub username: String,
    /// Optional invite code for registration
    pub invite_code: Option<String>,
    /// Browser origin (window.location.origin) - required for p2p transport
    /// so the server can derive rp_id without a validated http header.
    /// ignored by http handlers (they read origin from the request header).
    pub origin: Option<String>,
}

/// Request to start webauthn login
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct StartLoginRequest {
    /// username to authenticate - optional.
    /// if omitted, the server issues a discoverable-credential challenge
    /// (empty allowCredentials) so the platform authenticator can select
    /// the passkey itself without the user typing a username.
    pub username: Option<String>,
    /// Browser origin (window.location.origin) - required for p2p transport.
    /// ignored by http handlers.
    pub origin: Option<String>,
}

/// Summary of a single passkey credential, safe to return to the owning user.
/// does not include the raw credential blob.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct PasskeyCredentialSummary {
    /// row id (used for deletion)
    pub id: String,
    /// unix timestamp when the credential was registered
    pub created_at: i64,
    /// unix timestamp of last successful authentication, if any
    pub last_used_at: Option<i64>,
    /// optional user-supplied label for this passkey
    pub name: Option<String>,
}

/// Request to set or clear the name on a passkey
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct UpdatePasskeyNameRequest {
    /// row id of the passkey to update
    pub credential_id: String,
    /// new name, or null/empty to clear it
    pub name: Option<String>,
}

/// Request to delete a passkey by row id
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct DeletePasskeyRequest {
    /// the credential row id to delete (from PasskeyCredentialSummary.id)
    pub credential_id: String,
}

/// Request to link a new node_id to the authenticated account. the calling
/// node must already be a trusted peer (authenticated via passkey or invite).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct LinkNodeRequest {
    /// iroh node_id of the device to add as an allowed peer
    pub node_id: String,
}

/// what an app does when a device is linked through a passkey session.
pub trait PasskeyEvents: Send + Sync {
    fn device_linked(&self, node_id: &str);
}

/// the signed-in account managing its own passkeys and linked devices.
pub struct PasskeyApi<'a, P, D> {
    pub passkeys: &'a P,
    pub devices: &'a D,
    pub events: &'a dyn PasskeyEvents,
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn unauthorized(detail: &str) -> JsonResponse {
    ApiResponse::failure(
        detail,
        vec![ErrorDetail::new("unauthorized", "unauthorized", detail)],
    )
}

impl<P: PasskeyManagement, D: ManagedDeviceStore> PasskeyApi<'_, P, D> {
    /// the caller's account, when it is a signed-in member.
    fn member(caller: &Caller, doing: &str) -> Result<uuid::Uuid, JsonResponse> {
        match caller.account_id().filter(|_| caller.is_member()) {
            Some(account) => Ok(account),
            None => Err(unauthorized(&format!("must be authenticated to {doing}"))),
        }
    }

    pub async fn list(&self, caller: &Caller) -> JsonResponse {
        let account = match Self::member(caller, "list passkeys") {
            Ok(account) => account,
            Err(refused) => return refused,
        };
        match self.passkeys.list_passkeys(account).await {
            Ok(passkeys) => to_value(ApiResponse::success(
                "ok",
                passkeys
                    .into_iter()
                    .map(|passkey| PasskeyCredentialSummary {
                        id: passkey.id,
                        created_at: passkey.created_at,
                        last_used_at: passkey.last_used_at,
                        name: passkey.name,
                    })
                    .collect::<Vec<_>>(),
            )),
            Err(error) => ApiResponse::failure("failed to list passkeys", vec![error.into()]),
        }
    }

    /// delete one of the caller's passkeys; a row id that is not theirs
    /// changes nothing.
    pub async fn delete(&self, caller: &Caller, body: Value) -> JsonResponse {
        let account = match Self::member(caller, "delete a passkey") {
            Ok(account) => account,
            Err(refused) => return refused,
        };
        let request: DeletePasskeyRequest = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        match self
            .passkeys
            .delete_passkey(account, &request.credential_id)
            .await
        {
            Ok(()) => ApiResponse::success("passkey deleted", json!({})),
            Err(error) => ApiResponse::failure("failed to delete passkey", vec![error.into()]),
        }
    }

    pub async fn rename(&self, caller: &Caller, body: Value) -> JsonResponse {
        let account = match Self::member(caller, "rename a passkey") {
            Ok(account) => account,
            Err(refused) => return refused,
        };
        let request: UpdatePasskeyNameRequest = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let name = request.name.as_deref().filter(|name| !name.is_empty());
        match self
            .passkeys
            .rename_passkey(account, &request.credential_id, name)
            .await
        {
            Ok(()) => ApiResponse::success("passkey name updated", Value::Null),
            Err(error) => ApiResponse::failure("failed to update passkey name", vec![error.into()]),
        }
    }

    /// link another device (a tauri app, say) to the caller's account.
    pub async fn link_node(&self, caller: &Caller, body: Value) -> JsonResponse {
        let account = match Self::member(caller, "link a device") {
            Ok(account) => account,
            Err(refused) => return refused,
        };
        let request: LinkNodeRequest = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        if request.node_id.len() != 64 || !request.node_id.chars().all(|c| c.is_ascii_hexdigit()) {
            return bad_request("node_id must be a 64-character hex string");
        }
        match self
            .devices
            .link_device(account, &request.node_id, Some("passkey link"), now())
            .await
        {
            Ok(_) => {
                self.events.device_linked(&request.node_id);
                ApiResponse::success(
                    "node linked",
                    json!({ "user_id": wire_id(account), "node_id": request.node_id }),
                )
            }
            Err(error) => {
                let refusal = ErrorDetail::from_refusal(&error);
                ApiResponse::failure("failed to link node", vec![refusal])
            }
        }
    }
}

#[cfg(feature = "webauthn")]
pub use ceremony::{Ceremony, CeremonyError, CeremonyHost};

#[cfg(feature = "webauthn")]
mod ceremony;
