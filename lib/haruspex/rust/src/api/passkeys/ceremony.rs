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
