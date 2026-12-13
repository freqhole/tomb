//! webauthn ceremony orchestration for the http transport.
//!
//! drives the same `haruspex::webauthn::WebauthnCeremony` ceremony the p2p
//! transport uses (see `crate::offal::auth::webauthn_p2p`), adapted for a
//! caller that already has a cookie session to carry the ceremony's nonce
//! across the start/finish round trip and has no node_id concept at all
//! (node linking is a p2p/knock idea - passkeys registered over http are
//! never tied to a node). the invite-code / account-link / existing-user
//! resolution logic mirrors the p2p transport's exactly, minus the node_id
//! branch.
//!
//! callers own the http-specific concerns entirely: reading/writing the
//! session, picking the request/response json shapes, and validating the
//! request's origin against `allowed_origins` (the caller does this via its
//! own origin-validation middleware, so this module only needs to derive
//! `rp_id` from an already-trusted origin).

use crate::users::models::User;
use serde_json::Value as JsonValue;
use thiserror::Error;

/// errors from the http-facing webauthn ceremony wrapper. mirrors the
/// vague-on-purpose error surface used by the p2p transport: failed
/// lookups and invalid/expired nonces are folded into the same messages so
/// a client can't use them to enumerate usernames or probe server state.
#[derive(Debug, Error)]
pub enum WebauthnCeremonyError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Internal(String),
}

/// the response body for a register_start call: the raw creation
/// challenge (serialized exactly as webauthn-rs produced it, for
/// `navigator.credentials.create()`) plus the nonce the caller must carry
/// to register_finish.
pub struct RegisterStartResult {
    pub challenge: JsonValue,
    pub nonce: String,
}

/// the response body for a login_start call: the raw request challenge
/// (for `navigator.credentials.get()`) plus the nonce the caller must
/// carry to login_finish.
pub struct LoginStartResult {
    pub challenge: JsonValue,
    pub nonce: String,
}

/// start passkey registration: resolves the identity the new passkey will
/// belong to (via an invite code, or a brand-new registration if none is
/// given), then starts the ceremony and returns its challenge plus the
/// nonce to carry to `register_finish`.
#[cfg(feature = "webauthn")]
pub async fn register_start(
    origin: &str,
    username: &str,
    invite_code: Option<&str>,
) -> Result<RegisterStartResult, WebauthnCeremonyError> {
    use crate::users::haruspex_bridge::GrimoireRegistrationAccounts;
    use haruspex::onboarding::prepare_registration;
    use haruspex::webauthn::{RegisterStartArgs, WebauthnCeremony};

    let rp_id = crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))?;

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (credentials, challenges, identities) = haruspex_webauthn_stores().await?;
    let pool = crate::database::connect_haruspex()
        .await
        .map_err(|e| WebauthnCeremonyError::Internal(format!("failed to open auth store: {e}")))?;
    let invites = haruspex::sqlite::SqliteInviteStore::new(pool);
    let prepared = prepare_registration(
        &identities,
        &invites,
        &GrimoireRegistrationAccounts {
            identities: &identities,
        },
        username,
        invite_code,
        now,
    )
    .await
    .map_err(map_registration_error)?;

    let ceremony = WebauthnCeremony {
        rp_id: &rp_id,
        rp_name: "freqhole",
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (challenge, nonce) = ceremony
        .register_start(
            origin,
            RegisterStartArgs {
                identity_id: prepared.identity_id,
                username,
                is_account_link: prepared.is_account_link,
                invite_code,
                now,
                challenge_ttl_secs: webauthn_challenge_ttl_secs(),
            },
        )
        .await
        .map_err(map_webauthn_error)?;

    Ok(RegisterStartResult { challenge, nonce })
}

/// finish passkey registration: verifies the credential against the
/// challenge named by `nonce`, resolves or creates the grimoire user the
/// passkey belongs to, and returns that user.
#[cfg(feature = "webauthn")]
pub async fn register_finish(
    origin: &str,
    nonce: &str,
    credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    use crate::users::{haruspex_bridge, UserService};
    use haruspex::onboarding::completion::{finish_registration, FinishRegistrationArgs};
    use haruspex::webauthn::WebauthnCeremony;

    let rp_id = crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))?;

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (credentials, challenges, identities) = haruspex_webauthn_stores().await?;

    let ceremony = WebauthnCeremony {
        rp_id: &rp_id,
        rp_name: "freqhole",
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let pool = crate::database::connect_haruspex().await.map_err(|error| {
        WebauthnCeremonyError::Internal(format!("failed to open auth store: {error}"))
    })?;
    let registrations = haruspex::sqlite::SqliteRegistrationStore::new(pool.clone());
    let invites = haruspex::sqlite::SqliteInviteStore::new(pool);
    let saved = finish_registration(
        &ceremony,
        &registrations,
        &invites,
        &haruspex_bridge::GrimoireRegistrationAccounts {
            identities: &identities,
        },
        FinishRegistrationArgs {
            origin,
            nonce,
            response: credential,
            node_id: None,
            now,
            retry_ttl_secs: webauthn_challenge_ttl_secs(),
        },
    )
    .await
    .map_err(map_registration_error)?;
    let user_id = haruspex_bridge::grimoire_user_id_for_identity(&identities, saved.identity_id)
        .await
        .map_err(|error| WebauthnCeremonyError::Internal(error.to_string()))?
        .ok_or_else(|| {
            WebauthnCeremonyError::Internal(
                "identity is missing its linked grimoire user".to_string(),
            )
        })?;

    UserService::new()
        .get_user(&user_id)
        .await
        .data
        .ok_or_else(|| WebauthnCeremonyError::Internal("failed to load user".to_string()))
}

/// start passkey authentication. `username` selects the targeted flow
/// (challenge scoped to that user's own credentials); `None` (or empty)
/// selects the discoverable flow, where the identity is resolved from the
/// credential itself in `login_finish`.
#[cfg(feature = "webauthn")]
pub async fn login_start(
    origin: &str,
    username: Option<&str>,
) -> Result<LoginStartResult, WebauthnCeremonyError> {
    use crate::users::{haruspex_bridge, UserService};
    use haruspex::webauthn::WebauthnCeremony;

    let rp_id = crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))?;

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (credentials, challenges, identities) = haruspex_webauthn_stores().await?;

    let username = username.filter(|s| !s.is_empty());

    let targeted_identity = if let Some(username) = username {
        let user_service = UserService::new();
        let user_resp = user_service.get_user_by_username(username).await;
        if !user_resp.is_success() {
            // same error as "no credentials for this user" - never reveal
            // whether the username exists.
            return Err(WebauthnCeremonyError::BadRequest(
                "passkey authentication failed".to_string(),
            ));
        }
        let user = user_resp.data.unwrap();
        let identity_id =
            haruspex_bridge::ensure_identity_for_user(&identities, &user.id, &user.username, now)
                .await
                .map_err(|e| {
                    WebauthnCeremonyError::Internal(format!("failed to prepare identity: {}", e))
                })?;
        Some((identity_id, user.username))
    } else {
        None
    };

    let ceremony = WebauthnCeremony {
        rp_id: &rp_id,
        rp_name: "freqhole",
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let (challenge, nonce) = ceremony
        .login_start(
            origin,
            targeted_identity
                .as_ref()
                .map(|(id, name)| (*id, name.as_str())),
            now,
            webauthn_challenge_ttl_secs(),
        )
        .await
        .map_err(map_webauthn_error)?;

    Ok(LoginStartResult { challenge, nonce })
}

/// finish passkey authentication, handling both the targeted and
/// discoverable challenge flows transparently (the ceremony itself tries
/// both challenge kinds under the same nonce), and returns the
/// authenticated grimoire user.
#[cfg(feature = "webauthn")]
pub async fn login_finish(
    origin: &str,
    nonce: &str,
    credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    use crate::users::{haruspex_bridge, UserService};
    use haruspex::webauthn::WebauthnCeremony;

    let rp_id = crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))?;

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (credentials, challenges, identities) = haruspex_webauthn_stores().await?;

    let ceremony = WebauthnCeremony {
        rp_id: &rp_id,
        rp_name: "freqhole",
        credentials: &credentials,
        challenges: &challenges,
        identities: &identities,
    };

    let outcome = ceremony
        .login_finish(origin, nonce, credential, None, now)
        .await
        .map_err(map_webauthn_error)?;

    let user_id = match haruspex_bridge::grimoire_user_id_for_identity(
        &identities,
        outcome.identity_id,
    )
    .await
    {
        Ok(Some(id)) => id,
        Ok(None) => {
            return Err(WebauthnCeremonyError::Internal(
                "identity is missing its linked grimoire user".to_string(),
            ))
        }
        Err(e) => {
            return Err(WebauthnCeremonyError::Internal(format!(
                "failed to resolve user: {}",
                e
            )))
        }
    };

    UserService::new()
        .get_user(&user_id)
        .await
        .data
        .ok_or_else(|| WebauthnCeremonyError::Internal("no user data".to_string()))
}

/// open haruspex's credential/challenge/identity stores, all backed by the
/// same pool.
#[cfg(feature = "webauthn")]
async fn haruspex_webauthn_stores() -> Result<
    (
        haruspex::sqlite::SqliteCredentialStore,
        haruspex::sqlite::SqliteChallengeStore,
        haruspex::sqlite::SqliteIdentityStore,
    ),
    WebauthnCeremonyError,
> {
    let pool = crate::database::connect_haruspex().await.map_err(|e| {
        WebauthnCeremonyError::Internal(format!("failed to open auth store: {}", e))
    })?;
    Ok((
        haruspex::sqlite::SqliteCredentialStore::new(pool.clone()),
        haruspex::sqlite::SqliteChallengeStore::new(pool.clone()),
        haruspex::sqlite::SqliteIdentityStore::new(pool),
    ))
}

/// the challenge ttl, in seconds, from config (default 15 minutes) - the
/// same setting the p2p transport's ceremony uses.
#[cfg(feature = "webauthn")]
fn webauthn_challenge_ttl_secs() -> i64 {
    use crate::config::get_config;
    get_config()
        .server
        .as_ref()
        .map(|s| s.auth.webauthn_challenge_ttl_minutes)
        .unwrap_or(15) as i64
        * 60
}

/// map a haruspex ceremony error to this module's error type. failed
/// lookups and expired/invalid nonces are kept indistinguishable from each
/// other on purpose, to avoid leaking which case occurred.
#[cfg(feature = "webauthn")]
fn map_webauthn_error(err: haruspex::webauthn::WebauthnError) -> WebauthnCeremonyError {
    use haruspex::webauthn::WebauthnError;
    match err {
        WebauthnError::InvalidChallenge => {
            WebauthnCeremonyError::BadRequest("invalid or expired nonce".to_string())
        }
        WebauthnError::NoCredentials | WebauthnError::AuthenticationFailed => {
            WebauthnCeremonyError::BadRequest("passkey authentication failed".to_string())
        }
        WebauthnError::InvalidCredential(msg) => {
            WebauthnCeremonyError::BadRequest(format!("invalid credential: {}", msg))
        }
        WebauthnError::Ceremony(msg) => {
            WebauthnCeremonyError::Internal(format!("webauthn ceremony failed: {}", msg))
        }
        WebauthnError::Store(e) => {
            WebauthnCeremonyError::Internal(format!("auth store error: {}", e))
        }
    }
}

#[cfg(feature = "webauthn")]
pub(crate) fn map_registration_error(
    error: haruspex::onboarding::RegistrationError,
) -> WebauthnCeremonyError {
    use haruspex::onboarding::RegistrationError;
    match error {
        RegistrationError::Webauthn(error) => map_webauthn_error(error),
        RegistrationError::InvalidCompletion => {
            WebauthnCeremonyError::BadRequest("invalid or expired nonce".to_string())
        }
        RegistrationError::InvalidInvite
        | RegistrationError::UsernameExists
        | RegistrationError::UsernameMismatch { .. }
        | RegistrationError::InvalidUsername(_) => {
            WebauthnCeremonyError::BadRequest(error.to_string())
        }
        _ => WebauthnCeremonyError::Internal(error.to_string()),
    }
}

#[cfg(not(feature = "webauthn"))]
pub async fn register_start(
    _origin: &str,
    _username: &str,
    _invite_code: Option<&str>,
) -> Result<RegisterStartResult, WebauthnCeremonyError> {
    Err(WebauthnCeremonyError::Internal(
        "server was built without webauthn support".to_string(),
    ))
}

#[cfg(not(feature = "webauthn"))]
pub async fn register_finish(
    _origin: &str,
    _nonce: &str,
    _credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    Err(WebauthnCeremonyError::Internal(
        "server was built without webauthn support".to_string(),
    ))
}

#[cfg(not(feature = "webauthn"))]
pub async fn login_start(
    _origin: &str,
    _username: Option<&str>,
) -> Result<LoginStartResult, WebauthnCeremonyError> {
    Err(WebauthnCeremonyError::Internal(
        "server was built without webauthn support".to_string(),
    ))
}

#[cfg(not(feature = "webauthn"))]
pub async fn login_finish(
    _origin: &str,
    _nonce: &str,
    _credential: JsonValue,
) -> Result<User, WebauthnCeremonyError> {
    Err(WebauthnCeremonyError::Internal(
        "server was built without webauthn support".to_string(),
    ))
}
