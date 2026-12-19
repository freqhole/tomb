//! the four webauthn ceremony handlers, as plain transport-free functions -
//! no cookie session, no http/p2p framing. wrapping these in p2p
//! request/response bodies is a later, transport-adapter task (deferred per
//! PHASE_4_HARUSPEX_RUST.md), not this module's job.
//!
//! # invite-code / account-link linkage
//!
//! resolving an invite code to a target user (or checking a username is
//! free) happens BEFORE calling into the webauthn ceremony, through
//! `registration::prepare_registration` - this crate's own `InviteStore` is a
//! separate concern from the ceremony itself. so `register_start` here
//! takes an already-resolved `identity_id` (the identity the new passkey
//! will belong to - freshly created by the caller for a brand-new
//! registration, or an existing one for an account-link) plus
//! `is_account_link`/`invite_code` purely as pass-through fields: they ride
//! along in the `ChallengeStore` row across the nonce round-trip so
//! `register_finish`'s caller can act on them afterward (e.g. mark the
//! invite code redeemed) - this module never validates or redeems a code
//! itself. `registration::completion` uses `verify_registration` to stage
//! the verified result and activate it together with invite/device writes.
//!
//! # node linking
//!
//! on success, `register_finish`/`login_finish` link the caller-supplied
//! `node_id` to the authenticated identity via `IdentityStore::add_device`
//! when one is given - the key p2p auth payoff: subsequent requests from
//! this node are auto-authenticated without a passkey.

use serde_json::Value as JsonValue;
use thiserror::Error;
use uuid::Uuid;

use crate::challenge::ChallengeKind;
use crate::challenge::ChallengeStore;
use crate::challenge::SaveChallengeArgs;
use crate::credential::Credential;
use crate::credential::CredentialStore;
use crate::error::StoreError;
use crate::identity::DeviceNode;
use crate::identity::IdentityStore;

use super::rp::PasskeyRp;
use super::PasskeyBackend;

#[derive(Debug, Error)]
pub enum WebauthnError {
    #[error("store error: {0}")]
    Store(#[from] StoreError),
    #[error("invalid or expired challenge")]
    InvalidChallenge,
    #[error("invalid credential: {0}")]
    InvalidCredential(String),
    #[error("webauthn ceremony failed: {0}")]
    Ceremony(String),
    #[error("no credentials registered for this identity")]
    NoCredentials,
    #[error("passkey authentication failed")]
    AuthenticationFailed,
}

/// a verified credential plus registration context. `verify_registration`
/// leaves it inactive; onboarding completion coordinates activation.
#[derive(Debug)]
pub struct RegisterFinishOutcome {
    pub credential: Credential,
    pub username: String,
    pub is_account_link: bool,
    pub invite_code: Option<String>,
}

/// the outcome of a successful `login_finish` call.
#[derive(Debug)]
pub struct LoginFinishOutcome {
    pub identity_id: Uuid,
}

/// arguments for `WebauthnCeremony::register_start`, grouped into a struct
/// so the method stays under clippy's argument-count lint.
pub struct RegisterStartArgs<'a> {
    pub identity_id: Uuid,
    pub username: &'a str,
    pub is_account_link: bool,
    pub invite_code: Option<&'a str>,
    pub now: i64,
    pub challenge_ttl_secs: i64,
}

/// groups the relying-party identity + the three stores every ceremony
/// handler needs. construct one per request (cheap - it's just borrowed
/// references) and call the four methods below.
pub struct WebauthnCeremony<'a> {
    pub rp_id: &'a str,
    pub rp_name: &'a str,
    pub credentials: &'a dyn CredentialStore,
    pub challenges: &'a dyn ChallengeStore,
    pub identities: &'a dyn IdentityStore,
}

impl<'a> WebauthnCeremony<'a> {
    fn rp(&self) -> PasskeyRp {
        PasskeyRp::new(self.rp_id.to_string(), self.rp_name.to_string())
    }

    async fn stored_passkeys(&self, identity_id: Uuid) -> Result<Vec<JsonValue>, WebauthnError> {
        Ok(self
            .credentials
            .list_for_identity(identity_id)
            .await?
            .into_iter()
            .map(|c| c.credential_data)
            .collect())
    }

    /// start passkey registration. `args.identity_id` is the identity this
    /// passkey will belong to - see module docs for why the caller resolves
    /// this before calling in, rather than this function taking an invite
    /// code itself.
    pub async fn register_start(
        &self,
        origin: &str,
        args: RegisterStartArgs<'_>,
    ) -> Result<(JsonValue, String), WebauthnError> {
        self.register_start_with_backend(&self.rp(), origin, args)
            .await
    }

    pub async fn register_start_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        args: RegisterStartArgs<'_>,
    ) -> Result<(JsonValue, String), WebauthnError> {
        let RegisterStartArgs {
            identity_id,
            username,
            is_account_link,
            invite_code,
            now,
            challenge_ttl_secs,
        } = args;

        let exclude_credentials = if is_account_link {
            self.stored_passkeys(identity_id).await?
        } else {
            vec![]
        };

        let (ccr, challenge_json) =
            backend.start_registration(origin, identity_id, username, &exclude_credentials)?;

        let nonce = self
            .challenges
            .save(SaveChallengeArgs {
                kind: ChallengeKind::Registration,
                challenge_json,
                identity_id: Some(identity_id),
                username: Some(username.to_string()),
                is_account_link,
                invite_code: invite_code.map(str::to_string),
                created_at: now,
                expires_at: now + challenge_ttl_secs,
            })
            .await?;

        Ok((ccr, nonce))
    }

    /// finish passkey registration: verifies `credential` against the
    /// challenge named by `nonce`, persists the resulting passkey via
    /// `CredentialStore`, and links `node_id` (if given) to the identity.
    pub async fn register_finish(
        &self,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        self.register_finish_with_backend(&self.rp(), origin, nonce, credential, node_id, now)
            .await
    }

    pub async fn register_finish_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        let mut outcome = self
            .verify_registration_with_backend(backend, origin, nonce, credential, now)
            .await?;
        outcome.credential = self.credentials.add_credential(outcome.credential).await?;
        if let Some(node_id) = node_id {
            self.link_node(outcome.credential.identity_id, node_id, now)
                .await?;
        }
        Ok(outcome)
    }

    /// consume and verify the challenge without activating a credential or
    /// linking a device. onboarding completion owns those writes.
    pub async fn verify_registration(
        &self,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        self.verify_registration_with_backend(&self.rp(), origin, nonce, credential, now)
            .await
    }

    pub async fn verify_registration_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        now: i64,
    ) -> Result<RegisterFinishOutcome, WebauthnError> {
        let challenge = self
            .challenges
            .take(nonce, ChallengeKind::Registration, now)
            .await?
            .ok_or(WebauthnError::InvalidChallenge)?;

        let identity_id = challenge
            .identity_id
            .ok_or_else(|| WebauthnError::Ceremony("challenge missing identity_id".to_string()))?;

        let passkey = backend.finish_registration(origin, credential, &challenge.challenge_json)?;

        Ok(RegisterFinishOutcome {
            credential: Credential {
                id: String::new(),
                identity_id,
                credential_id: passkey.credential_id,
                credential_data: passkey.credential_data,
                name: None,
                created_at: now,
                last_used_at: None,
                deleted_at: None,
            },
            username: challenge
                .username
                .ok_or_else(|| WebauthnError::Ceremony("challenge missing username".to_string()))?,
            is_account_link: challenge.is_account_link,
            invite_code: challenge.invite_code,
        })
    }

    /// start passkey authentication. `identity` is `Some((identity_id,
    /// username))` for the targeted flow (specific credentials offered), or
    /// `None` for the discoverable flow (the authenticator presents whatever
    /// passkeys it has for this rp; the identity is resolved from the
    /// credential's raw id in `login_finish`).
    pub async fn login_start(
        &self,
        origin: &str,
        identity: Option<(Uuid, &str)>,
        now: i64,
        challenge_ttl_secs: i64,
    ) -> Result<(JsonValue, String), WebauthnError> {
        self.login_start_with_backend(&self.rp(), origin, identity, now, challenge_ttl_secs)
            .await
    }

    pub async fn login_start_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        identity: Option<(Uuid, &str)>,
        now: i64,
        challenge_ttl_secs: i64,
    ) -> Result<(JsonValue, String), WebauthnError> {
        match identity {
            Some((identity_id, username)) => {
                let passkeys = self.stored_passkeys(identity_id).await?;
                if passkeys.is_empty() {
                    return Err(WebauthnError::NoCredentials);
                }

                let (rcr, challenge_json) = backend.start_authentication(origin, &passkeys)?;

                let nonce = self
                    .challenges
                    .save(SaveChallengeArgs {
                        kind: ChallengeKind::Authentication,
                        challenge_json,
                        identity_id: Some(identity_id),
                        username: Some(username.to_string()),
                        is_account_link: false,
                        invite_code: None,
                        created_at: now,
                        expires_at: now + challenge_ttl_secs,
                    })
                    .await?;

                Ok((rcr, nonce))
            }
            None => {
                let (rcr, challenge_json) = backend.start_discoverable_authentication(origin)?;

                let nonce = self
                    .challenges
                    .save(SaveChallengeArgs {
                        kind: ChallengeKind::DiscoverableAuthentication,
                        challenge_json,
                        identity_id: None,
                        username: None,
                        is_account_link: false,
                        invite_code: None,
                        created_at: now,
                        expires_at: now + challenge_ttl_secs,
                    })
                    .await?;

                Ok((rcr, nonce))
            }
        }
    }

    /// finish passkey authentication, handling both the targeted and
    /// discoverable flows transparently: it tries both challenge kinds
    /// under the same nonce since the caller does not know which flow
    /// produced it. on success, links `node_id`
    /// (if given) to the authenticated identity.
    pub async fn login_finish(
        &self,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<LoginFinishOutcome, WebauthnError> {
        self.login_finish_with_backend(&self.rp(), origin, nonce, credential, node_id, now)
            .await
    }

    pub async fn login_finish_with_backend(
        &self,
        backend: &dyn PasskeyBackend,
        origin: &str,
        nonce: &str,
        credential: JsonValue,
        node_id: Option<&str>,
        now: i64,
    ) -> Result<LoginFinishOutcome, WebauthnError> {
        let targeted = self
            .challenges
            .take(nonce, ChallengeKind::Authentication, now)
            .await?;
        let challenge = match targeted {
            Some(c) => c,
            None => self
                .challenges
                .take(nonce, ChallengeKind::DiscoverableAuthentication, now)
                .await?
                .ok_or(WebauthnError::InvalidChallenge)?,
        };

        let (identity_id, credential_id) =
            if challenge.kind == ChallengeKind::DiscoverableAuthentication {
                // identify the owning identity from the credential's raw id
                // directly, rather than trusting a user handle the authenticator
                // may not have sent.
                let cred_id = backend.credential_id(&credential)?;
                let stored = self
                    .credentials
                    .get_credential(&cred_id)
                    .await?
                    .ok_or(WebauthnError::AuthenticationFailed)?;
                let identity_id = stored.identity_id;

                let credential_id = backend.finish_discoverable_authentication(
                    origin,
                    credential,
                    &challenge.challenge_json,
                    stored.credential_data,
                )?;

                (identity_id, credential_id)
            } else {
                let identity_id = challenge.identity_id.ok_or_else(|| {
                    WebauthnError::Ceremony("challenge missing identity_id".to_string())
                })?;

                let credential_id =
                    backend.finish_authentication(origin, credential, &challenge.challenge_json)?;

                (identity_id, credential_id)
            };

        self.identities
            .get_identity(identity_id)
            .await?
            .filter(|identity| identity.deleted_at.is_none())
            .ok_or(WebauthnError::AuthenticationFailed)?;
        self.credentials
            .touch_last_used(&credential_id, now)
            .await?;

        if let Some(node_id) = node_id {
            self.link_node(identity_id, node_id, now).await?;
        }

        Ok(LoginFinishOutcome { identity_id })
    }

    async fn link_node(
        &self,
        identity_id: Uuid,
        node_id: &str,
        now: i64,
    ) -> Result<(), WebauthnError> {
        self.identities
            .add_device(DeviceNode {
                identity_id,
                node_id: node_id.to_string(),
                instance_name: None,
                created_at: now,
                last_seen_at: now,
                deleted_at: None,
            })
            .await?;
        Ok(())
    }
}
