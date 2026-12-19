//! the passkey flows an application serves, as one service: register and log
//! in, with the account rules around the ceremony.
//!
//! the webauthn ceremony itself is `WebauthnCeremony`; this wires it to the
//! accounts, invites, registrations and devices so http and p2p adapters each
//! become a thin parse-and-respond layer. the transport supplies what only it
//! knows: the origin and its relying-party id (after checking its own origin
//! allowlist), the nonce carried between start and finish, and an
//! authenticated node id.

use serde_json::Value as JsonValue;
use sqlx::SqlitePool;
use thiserror::Error;
use uuid::Uuid;

use super::{RegisterStartArgs, WebauthnCeremony, WebauthnError};
use crate::account::sqlite::SqliteAccountStore;
use crate::account::{Account, AccountStore};
use crate::auth::sqlite::SqliteAuthStore;
use crate::auth::{AuthFailure, AuthResolver};
use crate::challenge::sqlite::SqliteChallengeStore;
use crate::credential::sqlite::SqliteCredentialStore;
use crate::device::sqlite::SqliteDeviceStore;
use crate::device::ManagedDeviceStore;
use crate::identity::sqlite::SqliteIdentityStore;
use crate::invite::sqlite::SqliteInviteStore;
use crate::registration::accounts::AccountRegistration;
use crate::registration::completion::{finish_registration, FinishRegistrationArgs};
use crate::registration::sqlite::SqliteRegistrationStore;
use crate::registration::{prepare_registration, RegistrationError};

/// the browser origin a ceremony runs for and the relying-party id derived
/// from it. the caller has already checked the origin against its allowlist.
#[derive(Debug, Clone, Copy)]
pub struct PasskeyOrigin<'a> {
    pub origin: &'a str,
    pub rp_id: &'a str,
}

/// who may start a registration without an invite code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationPolicy {
    /// anyone: the new account is a member.
    Open,
    /// an invite code is required, except for a trusted node that already
    /// belongs to the account being registered for.
    InviteOnly { node_is_trusted: bool },
}

#[derive(Debug, Clone, Copy)]
pub struct RegisterStart<'a> {
    pub username: &'a str,
    pub invite_code: Option<&'a str>,
    /// a transport-authenticated node id, never a typed one.
    pub node_id: Option<&'a str>,
    pub policy: RegistrationPolicy,
}

/// why a passkey operation was refused. client faults are indistinguishable
/// where telling them apart would let a caller probe usernames or server
/// state. `error_type` is a stable snake_case code and `message_key` names the
/// Fluent message; `Display` is the plain english message.
#[derive(Debug, Error)]
pub enum PasskeyError {
    #[error("invalid or expired nonce")]
    InvalidNonce,
    #[error("passkey authentication failed")]
    AuthenticationFailed,
    #[error("invalid credential: {0}")]
    InvalidCredential(String),
    #[error("invite_code required to register a passkey")]
    InviteRequired,
    #[error("node_id is known but not linked to a user account - use an invite code")]
    NodeNotLinked,
    #[error("username does not match node's linked account")]
    NodeUsernameMismatch,
    /// the registration was refused for a reason the person can act on:
    /// a bad invite, a taken or invalid username.
    #[error("{0}")]
    Registration(String),
    #[error("{0}")]
    Internal(String),
}

impl PasskeyError {
    /// the caller's request was at fault, as opposed to the server.
    pub fn is_client_error(&self) -> bool {
        !matches!(self, Self::Internal(_))
    }

    pub fn error_type(&self) -> &'static str {
        match self {
            Self::InvalidNonce => "invalid_nonce",
            Self::AuthenticationFailed => "passkey_authentication_failed",
            Self::InvalidCredential(_) => "invalid_credential",
            Self::InviteRequired => "invite_required",
            Self::NodeNotLinked => "node_not_linked",
            Self::NodeUsernameMismatch => "node_username_mismatch",
            Self::Registration(_) => "registration_refused",
            Self::Internal(_) => "passkey_internal",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::InvalidNonce => "error-passkey-invalid-nonce",
            Self::AuthenticationFailed => "error-passkey-authentication-failed",
            Self::InvalidCredential(_) => "error-passkey-invalid-credential",
            Self::InviteRequired => "error-passkey-invite-required",
            Self::NodeNotLinked => "error-passkey-node-not-linked",
            Self::NodeUsernameMismatch => "error-passkey-node-username-mismatch",
            Self::Registration(_) => "error-passkey-registration-refused",
            Self::Internal(_) => "error-passkey-internal",
        }
    }
}

impl From<WebauthnError> for PasskeyError {
    fn from(error: WebauthnError) -> Self {
        match error {
            WebauthnError::InvalidChallenge => Self::InvalidNonce,
            WebauthnError::NoCredentials | WebauthnError::AuthenticationFailed => {
                Self::AuthenticationFailed
            }
            WebauthnError::InvalidCredential(message) => Self::InvalidCredential(message),
            WebauthnError::Ceremony(message) => {
                Self::Internal(format!("webauthn ceremony failed: {message}"))
            }
            WebauthnError::Store(error) => Self::Internal(format!("auth store error: {error}")),
        }
    }
}

impl From<RegistrationError> for PasskeyError {
    fn from(error: RegistrationError) -> Self {
        match error {
            RegistrationError::Webauthn(error) => error.into(),
            RegistrationError::InvalidCompletion => Self::InvalidNonce,
            RegistrationError::InvalidInvite
            | RegistrationError::UsernameExists
            | RegistrationError::UsernameMismatch { .. }
            | RegistrationError::InvalidUsername(_) => Self::Registration(error.to_string()),
            other => Self::Internal(other.to_string()),
        }
    }
}

fn internal(error: impl std::fmt::Display) -> PasskeyError {
    PasskeyError::Internal(error.to_string())
}

pub struct PasskeyService {
    pool: SqlitePool,
    rp_name: String,
    challenge_ttl_secs: i64,
}

/// the stores a ceremony needs, all over one pool.
struct Stores {
    credentials: SqliteCredentialStore,
    challenges: SqliteChallengeStore,
    identities: SqliteIdentityStore,
}

impl PasskeyService {
    pub fn new(pool: SqlitePool, rp_name: impl Into<String>, challenge_ttl_secs: i64) -> Self {
        Self {
            pool,
            rp_name: rp_name.into(),
            challenge_ttl_secs,
        }
    }

    fn stores(&self) -> Stores {
        Stores {
            credentials: SqliteCredentialStore::new(self.pool.clone()),
            challenges: SqliteChallengeStore::new(self.pool.clone()),
            identities: SqliteIdentityStore::new(self.pool.clone()),
        }
    }

    fn ceremony<'a>(&'a self, stores: &'a Stores, rp_id: &'a str) -> WebauthnCeremony<'a> {
        WebauthnCeremony {
            rp_id,
            rp_name: &self.rp_name,
            credentials: &stores.credentials,
            challenges: &stores.challenges,
            identities: &stores.identities,
        }
    }

    /// start registering a passkey. returns the creation challenge and the
    /// nonce the caller must carry to `register_finish`.
    pub async fn register_start(
        &self,
        origin: PasskeyOrigin<'_>,
        request: RegisterStart<'_>,
        now: i64,
    ) -> Result<(JsonValue, String), PasskeyError> {
        let stores = self.stores();
        let (identity_id, is_account_link) = match request.invite_code {
            Some(_) => self.prepare(&stores, &request, now).await?,
            None => match request.policy {
                RegistrationPolicy::Open => self.prepare(&stores, &request, now).await?,
                RegistrationPolicy::InviteOnly { node_is_trusted } => (
                    self.trusted_node_account(&request, node_is_trusted).await?,
                    false,
                ),
            },
        };
        Ok(self
            .ceremony(&stores, origin.rp_id)
            .register_start(
                origin.origin,
                RegisterStartArgs {
                    identity_id,
                    username: request.username,
                    is_account_link,
                    invite_code: request.invite_code,
                    now,
                    challenge_ttl_secs: self.challenge_ttl_secs,
                },
            )
            .await?)
    }

    async fn prepare(
        &self,
        stores: &Stores,
        request: &RegisterStart<'_>,
        now: i64,
    ) -> Result<(Uuid, bool), PasskeyError> {
        let prepared = prepare_registration(
            &stores.identities,
            &SqliteInviteStore::new(self.pool.clone()),
            &AccountRegistration::new(self.pool.clone()),
            request.username,
            request.invite_code,
            now,
        )
        .await?;
        Ok((prepared.identity_id, prepared.is_account_link))
    }

    /// a trusted node may add a passkey to the account it already belongs to.
    async fn trusted_node_account(
        &self,
        request: &RegisterStart<'_>,
        node_is_trusted: bool,
    ) -> Result<Uuid, PasskeyError> {
        let (Some(node_id), true) = (request.node_id, node_is_trusted) else {
            return Err(PasskeyError::InviteRequired);
        };
        let account = SqliteAuthStore::new(self.pool.clone())
            .by_node_id(node_id)
            .await
            .map_err(|error| match error {
                AuthFailure::Store(error) => internal(error),
                _ => PasskeyError::NodeNotLinked,
            })?;
        if account.username != request.username {
            return Err(PasskeyError::NodeUsernameMismatch);
        }
        Ok(account.id)
    }

    /// finish registering: verify the credential, complete the account and
    /// activate everything together. returns the account the passkey belongs to.
    pub async fn register_finish(
        &self,
        origin: PasskeyOrigin<'_>,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<Account, PasskeyError> {
        let stores = self.stores();
        let ceremony = self.ceremony(&stores, origin.rp_id);
        let saved = finish_registration(
            &ceremony,
            &SqliteRegistrationStore::new(self.pool.clone()),
            &SqliteInviteStore::new(self.pool.clone()),
            &AccountRegistration::new(self.pool.clone()),
            FinishRegistrationArgs {
                origin: origin.origin,
                nonce,
                response: credential,
                node_id,
                now,
                retry_ttl_secs: self.challenge_ttl_secs,
            },
        )
        .await?;
        SqliteAccountStore::new(self.pool.clone())
            .get(saved.identity_id)
            .await
            .map_err(internal)?
            .ok_or_else(|| internal("failed to load user"))
    }

    /// start authenticating. a `username` selects the targeted flow, offering
    /// that account's own passkeys; none (or an empty one) selects the
    /// discoverable flow, where the account is found from the credential.
    pub async fn login_start(
        &self,
        origin: PasskeyOrigin<'_>,
        username: Option<&str>,
        now: i64,
    ) -> Result<(JsonValue, String), PasskeyError> {
        let targeted = match username.filter(|name| !name.is_empty()) {
            Some(username) => Some(
                SqliteAccountStore::new(self.pool.clone())
                    .find_by_username(username)
                    .await
                    .map_err(internal)?
                    .filter(|account| account.deleted_at.is_none())
                    .map(|account| (account.id, account.username))
                    .ok_or(PasskeyError::AuthenticationFailed)?,
            ),
            None => None,
        };
        let stores = self.stores();
        Ok(self
            .ceremony(&stores, origin.rp_id)
            .login_start(
                origin.origin,
                targeted.as_ref().map(|(id, name)| (*id, name.as_str())),
                now,
                self.challenge_ttl_secs,
            )
            .await?)
    }

    /// finish authenticating, covering both flows. the account must still be
    /// active, and a transport-authenticated `node_id` is linked to it so the
    /// node's later requests need no passkey.
    pub async fn login_finish(
        &self,
        origin: PasskeyOrigin<'_>,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<Account, PasskeyError> {
        let stores = self.stores();
        let outcome = self
            .ceremony(&stores, origin.rp_id)
            .login_finish(origin.origin, nonce, credential, None, now)
            .await?;
        let account = SqliteAuthStore::new(self.pool.clone())
            .by_account(outcome.identity_id)
            .await
            .map_err(|error| match error {
                AuthFailure::Store(error) => internal(error),
                _ => PasskeyError::AuthenticationFailed,
            })?;
        if let Some(node_id) = node_id {
            SqliteDeviceStore::new(self.pool.clone())
                .link_device(account.id, node_id, Some("passkey login"), now)
                .await
                .map_err(|error| internal(format!("failed to link device: {error}")))?;
        }
        Ok(account)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::ManagedAccountStore;
    use crate::acl::Role;
    use crate::invite::{InviteCode, InviteCodeType, InviteStore};

    const ORIGIN: PasskeyOrigin<'static> = PasskeyOrigin {
        origin: "https://example.test",
        rp_id: "example.test",
    };

    async fn service() -> (PasskeyService, SqlitePool, Account) {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        let alice = accounts
            .create_account("alice", Role::Member, 2)
            .await
            .unwrap();
        (PasskeyService::new(pool.clone(), "test", 900), pool, alice)
    }

    fn request(username: &str, policy: RegistrationPolicy) -> RegisterStart<'_> {
        RegisterStart {
            username,
            invite_code: None,
            node_id: None,
            policy,
        }
    }

    #[tokio::test]
    async fn open_registration_starts_for_a_new_name_but_not_a_taken_one() {
        let (service, _, _) = service().await;
        let (challenge, nonce) = service
            .register_start(ORIGIN, request("bob", RegistrationPolicy::Open), 10)
            .await
            .unwrap();
        assert!(challenge.is_object());
        assert!(!nonce.is_empty());
        let refused = service
            .register_start(ORIGIN, request("alice", RegistrationPolicy::Open), 10)
            .await
            .unwrap_err();
        assert!(matches!(refused, PasskeyError::Registration(_)));
        assert!(refused.is_client_error());
    }

    #[tokio::test]
    async fn invite_only_registration_needs_a_code_or_a_trusted_linked_node() {
        let (service, pool, alice) = service().await;
        let policy = RegistrationPolicy::InviteOnly {
            node_is_trusted: false,
        };
        assert!(matches!(
            service
                .register_start(ORIGIN, request("bob", policy), 10)
                .await,
            Err(PasskeyError::InviteRequired)
        ));

        let node = "a".repeat(64);
        SqliteDeviceStore::new(pool.clone())
            .link_device(alice.id, &node, None, 5)
            .await
            .unwrap();
        let trusted = RegistrationPolicy::InviteOnly {
            node_is_trusted: true,
        };
        let with_node = |username| RegisterStart {
            node_id: Some(node.as_str()),
            ..request(username, trusted)
        };
        assert!(matches!(
            service.register_start(ORIGIN, with_node("bob"), 10).await,
            Err(PasskeyError::NodeUsernameMismatch)
        ));
        service
            .register_start(ORIGIN, with_node("alice"), 10)
            .await
            .unwrap();

        let other_node = "b".repeat(64);
        let stranger = RegisterStart {
            node_id: Some(other_node.as_str()),
            ..request("alice", trusted)
        };
        assert!(matches!(
            service.register_start(ORIGIN, stranger, 10).await,
            Err(PasskeyError::NodeNotLinked)
        ));
    }

    #[tokio::test]
    async fn an_invite_code_starts_a_registration_and_a_bad_one_is_refused() {
        let (service, pool, _) = service().await;
        SqliteInviteStore::new(pool)
            .create_invite(InviteCode {
                id: Uuid::new_v4(),
                code: "good".into(),
                code_type: InviteCodeType::Invite,
                grants_role: Role::Member,
                link_for_user_id: None,
                link_expires_at: None,
                created_at: 1,
                used_at: None,
                used_by: None,
                is_active: true,
                max_uses: 1,
                use_count: 0,
            })
            .await
            .unwrap();
        let policy = RegistrationPolicy::InviteOnly {
            node_is_trusted: false,
        };
        let with_code = |code| RegisterStart {
            invite_code: Some(code),
            ..request("bob", policy)
        };
        service
            .register_start(ORIGIN, with_code("good"), 10)
            .await
            .unwrap();
        assert!(matches!(
            service.register_start(ORIGIN, with_code("bad"), 10).await,
            Err(PasskeyError::Registration(_))
        ));
    }

    #[tokio::test]
    async fn login_start_targets_active_accounts_only() {
        let (service, pool, alice) = service().await;
        service.login_start(ORIGIN, None, 10).await.unwrap();
        service.login_start(ORIGIN, Some(""), 10).await.unwrap();
        assert!(matches!(
            service.login_start(ORIGIN, Some("nobody"), 10).await,
            Err(PasskeyError::AuthenticationFailed)
        ));
        let root = SqliteAccountStore::new(pool.clone())
            .bootstrap_root("freqroot", 1)
            .await
            .unwrap();
        SqliteAccountStore::new(pool)
            .delete_as(root.id, alice.id, 20)
            .await
            .unwrap();
        assert!(matches!(
            service.login_start(ORIGIN, Some("alice"), 21).await,
            Err(PasskeyError::AuthenticationFailed)
        ));
    }

    #[tokio::test]
    async fn finishing_with_an_unknown_nonce_is_an_invalid_nonce() {
        let (service, _, _) = service().await;
        let credential = serde_json::json!({});
        assert!(matches!(
            service
                .login_finish(ORIGIN, "nope", credential.clone(), None, 10)
                .await,
            Err(PasskeyError::InvalidNonce)
        ));
        assert!(matches!(
            service
                .register_finish(ORIGIN, "nope", credential, None, 10)
                .await,
            Err(PasskeyError::InvalidNonce)
        ));
    }

    #[test]
    fn every_message_key_has_a_fluent_message() {
        let catalog = include_str!("../../i18n/en-US/haruspex.ftl");
        for error in [
            PasskeyError::InvalidNonce,
            PasskeyError::AuthenticationFailed,
            PasskeyError::InvalidCredential(String::new()),
            PasskeyError::InviteRequired,
            PasskeyError::NodeNotLinked,
            PasskeyError::NodeUsernameMismatch,
            PasskeyError::Registration(String::new()),
            PasskeyError::Internal(String::new()),
        ] {
            let key = error.message_key();
            assert!(
                catalog
                    .lines()
                    .any(|line| line.starts_with(&format!("{key} = "))),
                "missing fluent message {key}"
            );
        }
    }
}
