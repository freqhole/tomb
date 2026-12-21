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
mod ceremony {
    use super::*;
    use crate::account::Account;
    use crate::webauthn::{
        PasskeyError, PasskeyOrigin, PasskeyService, RegisterStart, RegistrationPolicy,
    };
    use async_trait::async_trait;

    /// why a ceremony step was refused: the caller's fault, a forbidden
    /// origin, or ours.
    #[derive(Debug, thiserror::Error)]
    pub enum CeremonyError {
        #[error("{0}")]
        BadRequest(String),
        #[error("{0}")]
        Forbidden(String),
        #[error("{0}")]
        Internal(String),
    }

    impl From<PasskeyError> for CeremonyError {
        fn from(error: PasskeyError) -> Self {
            if error.is_client_error() {
                Self::BadRequest(error.to_string())
            } else {
                Self::Internal(error.to_string())
            }
        }
    }

    impl CeremonyError {
        /// a refusal with the reason as its message, so a client shows what
        /// went wrong rather than a generic title.
        fn into_response(self) -> JsonResponse {
            let (error_type, title, detail) = match self {
                Self::BadRequest(detail) => ("bad_request", "bad request", detail),
                Self::Forbidden(detail) => ("forbidden", "forbidden", detail),
                Self::Internal(detail) => ("internal_error", "internal error", detail),
            };
            ApiResponse::failure(
                detail.clone(),
                vec![ErrorDetail::new(error_type, title, detail)],
            )
        }
    }

    /// what the app decides about a ceremony: which origins may run one (and
    /// the relying-party id for it), and whether a node is already trusted.
    #[async_trait]
    pub trait CeremonyHost: Send + Sync {
        /// the relying-party id for `origin`, or why the origin may not run a
        /// ceremony.
        fn rp_id(&self, origin: &str) -> Result<String, CeremonyError>;
        /// whether a transport-authenticated node is already a known peer.
        async fn node_is_trusted(&self, node_id: &str) -> bool;
    }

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
        credential: Value,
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
        credential: Value,
        node_id: Option<String>,
    }

    /// a registration or sign-in ceremony. an invite code is always required
    /// to register: there is no open sign-up.
    pub struct Ceremony<'a, H> {
        pub service: &'a PasskeyService,
        pub host: &'a H,
    }

    impl<H: CeremonyHost> Ceremony<'_, H> {
        /// the challenge for `navigator.credentials.create()` and the nonce to
        /// carry to `register_finish`.
        pub async fn register_start(
            &self,
            origin: &str,
            username: &str,
            invite_code: Option<&str>,
            node_id: Option<&str>,
        ) -> Result<(Value, String), CeremonyError> {
            let rp_id = self.host.rp_id(origin)?;
            let node_is_trusted = match node_id {
                Some(node_id) => self.host.node_is_trusted(node_id).await,
                None => false,
            };
            Ok(self
                .service
                .register_start(
                    PasskeyOrigin {
                        origin,
                        rp_id: &rp_id,
                    },
                    RegisterStart {
                        username,
                        invite_code,
                        node_id,
                        policy: RegistrationPolicy::InviteOnly { node_is_trusted },
                    },
                    now(),
                )
                .await?)
        }

        pub async fn register_finish(
            &self,
            origin: &str,
            nonce: &str,
            credential: Value,
            node_id: Option<&str>,
        ) -> Result<Account, CeremonyError> {
            let rp_id = self.host.rp_id(origin)?;
            Ok(self
                .service
                .register_finish(
                    PasskeyOrigin {
                        origin,
                        rp_id: &rp_id,
                    },
                    nonce,
                    credential,
                    node_id,
                    now(),
                )
                .await?)
        }

        /// an omitted username selects the discoverable-credential flow.
        pub async fn login_start(
            &self,
            origin: &str,
            username: Option<&str>,
        ) -> Result<(Value, String), CeremonyError> {
            let rp_id = self.host.rp_id(origin)?;
            Ok(self
                .service
                .login_start(
                    PasskeyOrigin {
                        origin,
                        rp_id: &rp_id,
                    },
                    username,
                    now(),
                )
                .await?)
        }

        /// finish sign-in, linking a transport-authenticated node to the
        /// account so its later requests need no passkey.
        pub async fn login_finish(
            &self,
            origin: &str,
            nonce: &str,
            credential: Value,
            node_id: Option<&str>,
        ) -> Result<Account, CeremonyError> {
            let rp_id = self.host.rp_id(origin)?;
            Ok(self
                .service
                .login_finish(
                    PasskeyOrigin {
                        origin,
                        rp_id: &rp_id,
                    },
                    nonce,
                    credential,
                    node_id,
                    now(),
                )
                .await?)
        }

        pub async fn register_start_json(&self, body: Value) -> JsonResponse {
            let request: StartRegister = match decode(body) {
                Ok(request) => request,
                Err(refused) => return refused,
            };
            match self
                .register_start(
                    &request.origin,
                    &request.username,
                    request.invite_code.as_deref(),
                    request.node_id.as_deref(),
                )
                .await
            {
                Ok((challenge, nonce)) => ApiResponse::success(
                    "registration challenge created",
                    json!({ "nonce": nonce, "challenge": challenge }),
                ),
                Err(error) => error.into_response(),
            }
        }

        pub async fn register_finish_json(&self, body: Value) -> JsonResponse {
            let request: FinishRegister = match decode(body) {
                Ok(request) => request,
                Err(refused) => return refused,
            };
            match self
                .register_finish(
                    &request.origin,
                    &request.nonce,
                    request.credential,
                    request.node_id.as_deref(),
                )
                .await
            {
                Ok(account) => ApiResponse::success(
                    "registration successful",
                    json!({ "user_id": wire_id(account.id), "username": account.username }),
                ),
                Err(error) => error.into_response(),
            }
        }

        pub async fn login_start_json(&self, body: Value) -> JsonResponse {
            let request: StartLogin = match decode(body) {
                Ok(request) => request,
                Err(refused) => return refused,
            };
            match self
                .login_start(&request.origin, request.username.as_deref())
                .await
            {
                Ok((challenge, nonce)) => ApiResponse::success(
                    "authentication challenge created",
                    json!({ "nonce": nonce, "challenge": challenge }),
                ),
                Err(error) => error.into_response(),
            }
        }

        pub async fn login_finish_json(&self, body: Value) -> JsonResponse {
            let request: FinishLogin = match decode(body) {
                Ok(request) => request,
                Err(refused) => return refused,
            };
            match self
                .login_finish(
                    &request.origin,
                    &request.nonce,
                    request.credential,
                    request.node_id.as_deref(),
                )
                .await
            {
                Ok(account) => ApiResponse::success(
                    "authentication successful",
                    json!({ "user_id": wire_id(account.id), "username": account.username }),
                ),
                Err(error) => error.into_response(),
            }
        }
    }
}
