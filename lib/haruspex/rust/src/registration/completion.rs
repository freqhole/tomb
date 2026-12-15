//! verified registrations remain inactive until account preparation and the
//! atomic identity-store commit succeed. only identical, bounded retries may
//! resume a staged completion; successful completion consumes it permanently.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::credential::Credential;
use crate::identity::Identity;
use crate::invite::InviteCode;
use crate::registration::RegistrationError;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PendingRegistration {
    pub nonce: String,
    pub origin: String,
    pub response: Value,
    pub node_id: Option<String>,
    pub credential: Credential,
    pub username: String,
    pub is_account_link: bool,
    pub invite_code: Option<String>,
    pub expires_at: i64,
}

#[async_trait]
pub trait RegistrationStore: Send + Sync {
    /// stage only for an existing, active identity.
    async fn stage(&self, pending: &PendingRegistration) -> Result<(), RegistrationError>;
    async fn pending(
        &self,
        nonce: &str,
        now: i64,
    ) -> Result<Option<PendingRegistration>, RegistrationError>;
    /// redeem the invite, activate the credential, link the device, and
    /// consume the staged completion in one transaction. metadata replaces
    /// the identity's metadata when supplied, otherwise it is preserved. this
    /// older operation does not check for identity changes during account
    /// completion; registration flows should use `activate_checked`.
    async fn activate(
        &self,
        nonce: &str,
        metadata: Option<Value>,
        expected_invite: Option<&InviteCode>,
        now: i64,
    ) -> Result<Credential, RegistrationError>;

    /// activate only if the identity still matches the value read before
    /// account completion. stores must implement this for checked completion.
    async fn activate_checked(
        &self,
        _nonce: &str,
        _expected_identity: &Identity,
        _metadata: Option<Value>,
        _expected_invite: Option<&InviteCode>,
        _now: i64,
    ) -> Result<Credential, RegistrationError> {
        Err(crate::error::StoreError::Conflict(
            "checked registration activation is not supported by this store".to_string(),
        )
        .into())
    }
}

/// an app with a separate account database prepares its account idempotently,
/// keyed by the server-prepared identity, never by username alone. failure
/// leaves the verified credential inactive and the completion retryable.
#[async_trait]
pub trait RegistrationAccountCompletion: Send + Sync {
    async fn complete_account(
        &self,
        pending: &PendingRegistration,
        invite: Option<&InviteCode>,
    ) -> Result<Option<Value>, RegistrationError>;
}

#[cfg(feature = "webauthn")]
pub struct FinishRegistrationArgs<'a> {
    pub origin: &'a str,
    pub nonce: &'a str,
    pub response: Value,
    /// callers must supply a transport-authenticated node, not a typed ID.
    pub node_id: Option<&'a str>,
    pub now: i64,
    pub retry_ttl_secs: i64,
}

#[cfg(feature = "webauthn")]
pub async fn finish_registration(
    ceremony: &crate::webauthn::WebauthnCeremony<'_>,
    registrations: &dyn RegistrationStore,
    invites: &dyn crate::invite::InviteStore,
    accounts: &dyn RegistrationAccountCompletion,
    args: FinishRegistrationArgs<'_>,
) -> Result<Credential, RegistrationError> {
    finish_registration_inner(ceremony, None, registrations, invites, accounts, args).await
}

#[cfg(feature = "webauthn")]
pub async fn finish_registration_with_backend(
    ceremony: &crate::webauthn::WebauthnCeremony<'_>,
    backend: &dyn crate::webauthn::PasskeyBackend,
    registrations: &dyn RegistrationStore,
    invites: &dyn crate::invite::InviteStore,
    accounts: &dyn RegistrationAccountCompletion,
    args: FinishRegistrationArgs<'_>,
) -> Result<Credential, RegistrationError> {
    finish_registration_inner(
        ceremony,
        Some(backend),
        registrations,
        invites,
        accounts,
        args,
    )
    .await
}

#[cfg(feature = "webauthn")]
async fn finish_registration_inner(
    ceremony: &crate::webauthn::WebauthnCeremony<'_>,
    backend: Option<&dyn crate::webauthn::PasskeyBackend>,
    registrations: &dyn RegistrationStore,
    invites: &dyn crate::invite::InviteStore,
    accounts: &dyn RegistrationAccountCompletion,
    args: FinishRegistrationArgs<'_>,
) -> Result<Credential, RegistrationError> {
    let pending = match registrations.pending(args.nonce, args.now).await? {
        Some(pending) => {
            if pending.origin != args.origin
                || pending.response != args.response
                || pending.node_id.as_deref() != args.node_id
            {
                return Err(RegistrationError::InvalidCompletion);
            }
            pending
        }
        None => {
            if args.retry_ttl_secs <= 0 {
                return Err(RegistrationError::InvalidCompletion);
            }
            let response = args.response.clone();
            let outcome = match backend {
                Some(backend) => {
                    ceremony
                        .verify_registration_with_backend(
                            backend,
                            args.origin,
                            args.nonce,
                            args.response,
                            args.now,
                        )
                        .await?
                }
                None => {
                    ceremony
                        .verify_registration(args.origin, args.nonce, args.response, args.now)
                        .await?
                }
            };
            let identity = ceremony
                .identities
                .get_identity(outcome.credential.identity_id)
                .await?
                .filter(|identity| identity.deleted_at.is_none())
                .ok_or(RegistrationError::InvalidCompletion)?;
            if identity
                .username
                .as_deref()
                .is_some_and(|username| username != outcome.username)
            {
                return Err(RegistrationError::InvalidCompletion);
            }
            let pending = PendingRegistration {
                nonce: args.nonce.to_string(),
                origin: args.origin.to_string(),
                response,
                node_id: args.node_id.map(str::to_string),
                credential: outcome.credential,
                username: outcome.username,
                is_account_link: outcome.is_account_link,
                invite_code: outcome.invite_code,
                expires_at: args
                    .now
                    .checked_add(args.retry_ttl_secs)
                    .ok_or(RegistrationError::InvalidCompletion)?,
            };
            registrations.stage(&pending).await?;
            pending
        }
    };
    let invite = match pending.invite_code.as_deref() {
        Some(code) => Some(
            invites
                .find_by_code(code)
                .await?
                .filter(|invite| invite.is_valid_for_use(args.now))
                .filter(|invite| {
                    invite.is_account_link() == pending.is_account_link
                        && (!pending.is_account_link
                            || invite.link_for_user_id == Some(pending.credential.identity_id))
                })
                .ok_or(RegistrationError::InvalidInvite)?,
        ),
        None => None,
    };
    let identity = ceremony
        .identities
        .get_identity(pending.credential.identity_id)
        .await?
        .filter(|identity| identity.deleted_at.is_none())
        .ok_or(RegistrationError::InvalidCompletion)?;
    let metadata = accounts.complete_account(&pending, invite.as_ref()).await?;
    registrations
        .activate_checked(args.nonce, &identity, metadata, invite.as_ref(), args.now)
        .await
}
