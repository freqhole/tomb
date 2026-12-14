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
    use crate::cutover::haruspex::haruspex_bridge::GrimoireRegistrationAccounts;
    use haruspex::registration::prepare_registration;
    use haruspex::webauthn::{RegisterStartArgs, WebauthnCeremony};

    let rp_id = crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))?;

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (credentials, challenges, identities) = haruspex_webauthn_stores().await?;
    let pool = crate::database::connect_haruspex()
        .await
        .map_err(|e| WebauthnCeremonyError::Internal(format!("failed to open auth store: {e}")))?;
    let invites = haruspex::invite::sqlite::SqliteInviteStore::new(pool);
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
    use crate::cutover::haruspex::haruspex_bridge;
    use crate::users::UserService;
    use haruspex::registration::completion::{finish_registration, FinishRegistrationArgs};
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
    let registrations = haruspex::registration::sqlite::SqliteRegistrationStore::new(pool.clone());
    let invites = haruspex::invite::sqlite::SqliteInviteStore::new(pool);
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
    use crate::cutover::haruspex::haruspex_bridge;
    use haruspex::webauthn::WebauthnCeremony;

    let rp_id = crate::config::extract_rp_id(origin)
        .ok_or_else(|| WebauthnCeremonyError::Internal("invalid origin url".to_string()))?;

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let (credentials, challenges, identities) = haruspex_webauthn_stores().await?;

    let username = username.filter(|s| !s.is_empty());

    let targeted_identity = if let Some(username) = username {
        Some(
            haruspex_bridge::active_login_identity(&identities, username, now)
                .await
                .map_err(|e| {
                    WebauthnCeremonyError::Internal(format!("failed to prepare identity: {e}"))
                })?
                .ok_or_else(|| {
                    WebauthnCeremonyError::BadRequest("passkey authentication failed".to_string())
                })?,
        )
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

    complete_verified_login(&identities, outcome.identity_id, None, now).await
}

#[cfg(feature = "webauthn")]
/// `node_id` must come from the authenticated transport, not the request body.
pub(crate) async fn complete_verified_login(
    identities: &dyn haruspex::identity::IdentityStore,
    identity_id: uuid::Uuid,
    node_id: Option<&str>,
    now: i64,
) -> Result<User, WebauthnCeremonyError> {
    use crate::cutover::haruspex::haruspex_bridge;
    use crate::users::UserService;

    let user_id = haruspex_bridge::grimoire_user_id_for_identity(identities, identity_id)
        .await
        .map_err(|error| {
            WebauthnCeremonyError::Internal(format!("failed to resolve user: {error}"))
        })?
        .ok_or_else(|| {
            WebauthnCeremonyError::Internal("identity is missing its linked grimoire user".into())
        })?;
    let response = UserService::new().get_user(&user_id).await;
    let user = response.data.ok_or_else(|| {
        WebauthnCeremonyError::Internal(format!("failed to load user: {}", response.message))
    })?;
    admit_verified_login(identities, identity_id, user, node_id, now).await
}

#[cfg(feature = "webauthn")]
async fn admit_verified_login(
    identities: &dyn haruspex::identity::IdentityStore,
    identity_id: uuid::Uuid,
    user: User,
    node_id: Option<&str>,
    now: i64,
) -> Result<User, WebauthnCeremonyError> {
    if user.deleted_at.is_some() {
        return Err(WebauthnCeremonyError::BadRequest(
            "passkey authentication failed".into(),
        ));
    }
    if crate::cutover::haruspex::haruspex_bridge::identity_id_for_existing_user(&user.id)
        != identity_id
    {
        return Err(WebauthnCeremonyError::Internal(
            "account identity does not match the current ID mapping".into(),
        ));
    }
    if let Some(node_id) = node_id {
        identities
            .add_device(haruspex::identity::DeviceNode {
                identity_id,
                node_id: node_id.to_string(),
                instance_name: Some("passkey login".to_string()),
                created_at: now,
                last_seen_at: now,
                deleted_at: None,
            })
            .await
            .map_err(|error| {
                WebauthnCeremonyError::Internal(format!("failed to link device: {error}"))
            })?;
    }
    Ok(user)
}

/// open haruspex's credential/challenge/identity stores, all backed by the
/// same pool.
#[cfg(feature = "webauthn")]
async fn haruspex_webauthn_stores() -> Result<
    (
        haruspex::credential::sqlite::SqliteCredentialStore,
        haruspex::challenge::sqlite::SqliteChallengeStore,
        haruspex::identity::sqlite::SqliteIdentityStore,
    ),
    WebauthnCeremonyError,
> {
    let pool = crate::database::connect_haruspex().await.map_err(|e| {
        WebauthnCeremonyError::Internal(format!("failed to open auth store: {}", e))
    })?;
    Ok((
        haruspex::credential::sqlite::SqliteCredentialStore::new(pool.clone()),
        haruspex::challenge::sqlite::SqliteChallengeStore::new(pool.clone()),
        haruspex::identity::sqlite::SqliteIdentityStore::new(pool),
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
    error: haruspex::registration::RegistrationError,
) -> WebauthnCeremonyError {
    use haruspex::registration::RegistrationError;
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

#[cfg(all(test, feature = "webauthn"))]
mod tests {
    use super::*;
    use haruspex::identity::IdentityStore;
    use haruspex::identity::{DeviceNode, Identity};

    #[tokio::test]
    async fn verified_login_checks_account_before_linking_and_reports_conflicts() {
        let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool);
        let user = User {
            id: "app-user".into(),
            username: "alice".into(),
            role: crate::users::UserRole::Member,
            api_key: None,
            created_at: 100,
            updated_at: 100,
            deleted_at: None,
            haruspex_user_id: None,
            metadata: None,
        };
        let identity_id =
            crate::cutover::haruspex::haruspex_bridge::identity_id_for_existing_user(&user.id);
        let other_id = uuid::Uuid::new_v4();
        for id in [identity_id, other_id] {
            identities
                .upsert_identity(Identity {
                    id,
                    username: None,
                    created_at: 100,
                    metadata: None,
                    deleted_at: None,
                })
                .await
                .unwrap();
        }
        identities
            .add_device(DeviceNode {
                identity_id: other_id,
                node_id: "occupied".into(),
                instance_name: None,
                created_at: 100,
                last_seen_at: 100,
                deleted_at: None,
            })
            .await
            .unwrap();
        let deleted = User {
            deleted_at: Some(101),
            ..user.clone()
        };
        assert!(matches!(
            admit_verified_login(&identities, identity_id, deleted, Some("denied"), 102).await,
            Err(WebauthnCeremonyError::BadRequest(_))
        ));
        assert!(identities.resolve_device("denied").await.unwrap().is_none());
        assert!(matches!(
            admit_verified_login(&identities, other_id, user.clone(), Some("wrong-id"), 102).await,
            Err(WebauthnCeremonyError::Internal(_))
        ));
        assert!(matches!(
            admit_verified_login(&identities, other_id, user.clone(), None, 102).await,
            Err(WebauthnCeremonyError::Internal(_))
        ));
        assert!(identities
            .resolve_device("wrong-id")
            .await
            .unwrap()
            .is_none());
        assert!(matches!(
            admit_verified_login(
                &identities,
                identity_id,
                user.clone(),
                Some("occupied"),
                102
            )
            .await,
            Err(WebauthnCeremonyError::Internal(_))
        ));
        let admitted =
            admit_verified_login(&identities, identity_id, user.clone(), Some("allowed"), 102)
                .await
                .unwrap();
        assert_eq!(admitted.id, user.id);
        let linked = identities.resolve_device("allowed").await.unwrap().unwrap();
        assert_eq!(linked.identity_id, identity_id);
        assert_eq!(linked.instance_name.as_deref(), Some("passkey login"));
    }
}
