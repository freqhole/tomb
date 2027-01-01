//! the four webauthn ceremony handlers, as plain transport-free functions -
//! no cookie session, no http/p2p framing. wrapping these in p2p
//! request/response bodies is a later, transport-adapter task, not this
//! module's job.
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

use crate::challenge::ChallengeStore;
use crate::credential::Credential;
use crate::credential::CredentialStore;
use crate::error::StoreError;
use crate::identity::DeviceNode;
use crate::identity::IdentityStore;

use super::rp::PasskeyRp;

mod login;
mod register;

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
