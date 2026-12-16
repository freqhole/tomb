//! passkey ceremonies for transports that carry the ceremony nonce in a
//! cookie session (http), over haruspex's `PasskeyService`.
//!
//! the service owns the ceremony and the account rules; this adds the two
//! things that are grimoire's: the relying-party id from the config'd origin
//! rules and the challenge ttl from config, and the `User` the callers expect.
//! callers own the http concerns: the session, request and response json, and
//! validating the origin against `allowed_origins`.

use crate::users::models::User;
use haruspex::webauthn::{
    PasskeyError, PasskeyOrigin, PasskeyService, RegisterStart, RegistrationPolicy,
};
use serde_json::Value as JsonValue;
use thiserror::Error;

/// errors from the passkey ceremonies. a bad request is the caller's fault;
/// failed lookups and expired nonces read the same on purpose, so a client
/// can't probe usernames or server state.
#[derive(Debug, Error)]
pub enum WebauthnCeremonyError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Internal(String),
}

impl From<PasskeyError> for WebauthnCeremonyError {
    fn from(error: PasskeyError) -> Self {
        let message = error.to_string();
        if error.is_client_error() {
            Self::BadRequest(message)
        } else {
            Self::Internal(message)
        }
    }
}

/// the registration challenge (for `navigator.credentials.create()`) plus the
/// nonce the caller must carry to `register_finish`.
pub struct RegisterStartResult {
    pub challenge: JsonValue,
    pub nonce: String,
}

/// the authentication challenge (for `navigator.credentials.get()`) plus the
/// nonce the caller must carry to `login_finish`.
pub struct LoginStartResult {
    pub challenge: JsonValue,
    pub nonce: String,
}

#[cfg(feature = "webauthn")]
pub(crate) fn rp_id_for(origin: &str) -> Result<String, WebauthnCeremonyError> {
    crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))
}

/// the challenge ttl, in seconds, from config (default 15 minutes).
#[cfg(feature = "webauthn")]
fn challenge_ttl_secs() -> i64 {
    crate::config::get_config()
        .server
        .as_ref()
        .map(|s| s.auth.webauthn_challenge_ttl_minutes)
        .unwrap_or(15) as i64
        * 60
}

#[cfg(feature = "webauthn")]
pub(crate) async fn passkey_service() -> Result<PasskeyService, WebauthnCeremonyError> {
    let pool = crate::database::connect_haruspex().await.map_err(|error| {
        WebauthnCeremonyError::Internal(format!("failed to open auth store: {error}"))
    })?;
    Ok(PasskeyService::new(pool, "freqhole", challenge_ttl_secs()))
}

#[cfg(feature = "webauthn")]
fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

#[cfg(feature = "webauthn")]
fn user_from(account: haruspex::account::Account) -> User {
    crate::users::accounts::user_from_account(account)
}

/// start passkey registration. a passkey needs an invite code: either a
/// regular invite for a new account, or an account-link code for an existing
/// one. there is no open sign-up.
#[cfg(feature = "webauthn")]
pub async fn register_start(
    origin: &str,
    username: &str,
    invite_code: Option<&str>,
) -> Result<RegisterStartResult, WebauthnCeremonyError> {
    let rp_id = rp_id_for(origin)?;
    let (challenge, nonce) = passkey_service()
        .await?
        .register_start(
            PasskeyOrigin {
                origin,
                rp_id: &rp_id,
            },
            RegisterStart {
                username,
                invite_code,
                node_id: None,
                policy: RegistrationPolicy::InviteOnly {
                    node_is_trusted: false,
                },
            },
            now(),
        )
        .await?;
    Ok(RegisterStartResult { challenge, nonce })
}

/// finish passkey registration and return the user the passkey belongs to.
#[cfg(feature = "webauthn")]
pub async fn register_finish(
    origin: &str,
    nonce: &str,
    credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    let rp_id = rp_id_for(origin)?;
    let account = passkey_service()
        .await?
        .register_finish(
            PasskeyOrigin {
                origin,
                rp_id: &rp_id,
            },
            nonce,
            credential,
            None,
            now(),
        )
        .await?;
    Ok(user_from(account))
}

/// start passkey authentication. `username` selects the targeted flow;
/// `None` (or empty) selects the discoverable flow.
#[cfg(feature = "webauthn")]
pub async fn login_start(
    origin: &str,
    username: Option<&str>,
) -> Result<LoginStartResult, WebauthnCeremonyError> {
    let rp_id = rp_id_for(origin)?;
    let (challenge, nonce) = passkey_service()
        .await?
        .login_start(
            PasskeyOrigin {
                origin,
                rp_id: &rp_id,
            },
            username,
            now(),
        )
        .await?;
    Ok(LoginStartResult { challenge, nonce })
}

/// finish passkey authentication, for either flow, and return the user.
#[cfg(feature = "webauthn")]
pub async fn login_finish(
    origin: &str,
    nonce: &str,
    credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    let rp_id = rp_id_for(origin)?;
    let account = passkey_service()
        .await?
        .login_finish(
            PasskeyOrigin {
                origin,
                rp_id: &rp_id,
            },
            nonce,
            credential,
            None,
            now(),
        )
        .await?;
    Ok(user_from(account))
}

#[cfg(not(feature = "webauthn"))]
fn unsupported() -> WebauthnCeremonyError {
    WebauthnCeremonyError::Internal("server was built without webauthn support".to_string())
}

#[cfg(not(feature = "webauthn"))]
pub async fn register_start(
    _origin: &str,
    _username: &str,
    _invite_code: Option<&str>,
) -> Result<RegisterStartResult, WebauthnCeremonyError> {
    Err(unsupported())
}

#[cfg(not(feature = "webauthn"))]
pub async fn register_finish(
    _origin: &str,
    _nonce: &str,
    _credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    Err(unsupported())
}

#[cfg(not(feature = "webauthn"))]
pub async fn login_start(
    _origin: &str,
    _username: Option<&str>,
) -> Result<LoginStartResult, WebauthnCeremonyError> {
    Err(unsupported())
}

#[cfg(not(feature = "webauthn"))]
pub async fn login_finish(
    _origin: &str,
    _nonce: &str,
    _credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    Err(unsupported())
}
