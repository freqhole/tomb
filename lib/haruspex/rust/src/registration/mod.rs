//! registration preparation shared by HTTP and P2P callers. preparing an
//! identity does not admit it or consume an invite. account/credential
//! completion is a separate operation.

use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

use crate::error::StoreError;
use crate::identity::Identity;
use crate::identity::IdentityCompareAndSetStore;
use crate::invite::InviteStore;

#[derive(Debug, Error)]
pub enum RegistrationError {
    #[error("invalid invite code")]
    InvalidInvite,
    #[error("username already exists")]
    UsernameExists,
    #[error("username '{provided}' does not match account-link target user '{expected}'")]
    UsernameMismatch { provided: String, expected: String },
    #[error("failed to look up registration account: {0}")]
    AccountLookup(String),
    #[error("failed to prepare identity: {0}")]
    Store(#[from] StoreError),
    #[cfg(feature = "webauthn")]
    #[error(transparent)]
    Webauthn(#[from] crate::webauthn::WebauthnError),
    #[error("invalid or expired registration completion")]
    InvalidCompletion,
    #[error(transparent)]
    InvalidUsername(#[from] InvalidUsername),
}

#[derive(Debug, Error)]
#[error("{reason}")]
pub struct InvalidUsername {
    pub reason: &'static str,
}

/// the account username rules extracted from grimoire's user service.
pub fn validate_username(username: &str) -> Result<(), InvalidUsername> {
    let reason = if username.is_empty() {
        "username cannot be empty"
    } else if username.len() < 2 {
        "username must be at least 2 characters"
    } else if username.len() > 50 {
        "username must be less than 50 characters"
    } else if !username
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-')
    {
        "username can only contain letters, numbers, underscore, and hyphen"
    } else if username.starts_with('_') || username.starts_with('-') {
        "username cannot start with underscore or hyphen"
    } else if username.ends_with('_') || username.ends_with('-') {
        "username cannot end with underscore or hyphen"
    } else {
        return Ok(());
    };
    Err(InvalidUsername { reason })
}

/// app account lookup seam while consumers retain their own account IDs.
/// implementations return the current identity with the account's username,
/// without persisting it. failed lookups must not mean "available".
#[async_trait]
pub trait RegistrationAccounts: Send + Sync {
    fn new_identity(&self, username: &str, now: i64) -> Identity {
        Identity {
            id: Uuid::new_v4(),
            username: Some(username.to_string()),
            created_at: now,
            metadata: None,
            deleted_at: None,
        }
    }

    async fn username_exists(&self, username: &str) -> Result<bool, RegistrationError>;
    async fn account_for_identity(
        &self,
        identity_id: Uuid,
        now: i64,
    ) -> Result<Option<Identity>, RegistrationError>;
}

pub struct PreparedRegistration {
    pub identity_id: Uuid,
    pub is_account_link: bool,
}

pub async fn prepare_registration(
    identities: &dyn IdentityCompareAndSetStore,
    invites: &dyn InviteStore,
    accounts: &dyn RegistrationAccounts,
    username: &str,
    invite_code: Option<&str>,
    now: i64,
) -> Result<PreparedRegistration, RegistrationError> {
    if let Some(code) = invite_code {
        let invite = invites
            .find_by_code(code)
            .await?
            .filter(|invite| invite.is_valid_for_use(now))
            .ok_or(RegistrationError::InvalidInvite)?;
        if invite.is_account_link() {
            let target = invite
                .link_for_user_id
                .ok_or(RegistrationError::InvalidInvite)?;
            let current = identities
                .get_identity(target)
                .await?
                .filter(|identity| identity.deleted_at.is_none())
                .ok_or(RegistrationError::InvalidInvite)?;
            let account = accounts
                .account_for_identity(target, now)
                .await?
                .ok_or(RegistrationError::InvalidInvite)?;
            if account.id != target || account.deleted_at.is_some() {
                return Err(RegistrationError::InvalidInvite);
            }
            let expected = account
                .username
                .as_deref()
                .ok_or(RegistrationError::InvalidInvite)?;
            if expected != username {
                return Err(RegistrationError::UsernameMismatch {
                    provided: username.to_string(),
                    expected: expected.to_string(),
                });
            }
            if account.created_at != current.created_at || account.metadata != current.metadata {
                return Err(StoreError::Conflict(
                    "identity changed while preparing registration; retry".to_string(),
                )
                .into());
            }
            let mut updated = current.clone();
            updated.username = account.username;
            if !identities
                .compare_and_set_identity(Some(&current), updated)
                .await?
            {
                return Err(StoreError::Conflict(
                    "identity changed while preparing registration; retry".to_string(),
                )
                .into());
            }
            return Ok(PreparedRegistration {
                identity_id: target,
                is_account_link: true,
            });
        }
    }

    validate_username(username)?;
    if accounts.username_exists(username).await? {
        return Err(RegistrationError::UsernameExists);
    }
    let mut pending = accounts.new_identity(username, now);
    pending.username = None;
    let identity_id = pending.id;
    if !identities.compare_and_set_identity(None, pending).await? {
        return Err(StoreError::Conflict(
            "registration identity already exists; retry".to_string(),
        )
        .into());
    }
    Ok(PreparedRegistration {
        identity_id,
        is_account_link: false,
    })
}

pub mod completion;
mod identity;
pub mod sqlite;

pub use sqlite::accounts;

#[cfg(test)]
mod tests;
