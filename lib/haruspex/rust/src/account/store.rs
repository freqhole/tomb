use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

use crate::acl::Role;
use crate::error::StoreError;
use crate::registration::InvalidUsername;

#[derive(Debug, Clone, PartialEq)]
pub struct Account {
    pub id: Uuid,
    pub username: String,
    pub role: Role,
    pub created_at: i64,
    pub deleted_at: Option<i64>,
    pub metadata: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default)]
pub struct AccountQuery {
    /// matches usernames containing this text.
    pub username_contains: Option<String>,
    pub role: Option<Role>,
    pub include_deleted: bool,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

/// account operations do not authorize the caller; applications enforce their
/// own policy (who may change roles, protect the owner) before calling them.
#[async_trait]
pub trait AccountStore: Send + Sync {
    /// create the identity and its instance grant in one transaction. a
    /// duplicate id or username is `StoreError::Conflict`.
    async fn create(&self, account: Account, granted_by: &str) -> Result<Account, StoreError>;
    async fn get(&self, id: Uuid) -> Result<Option<Account>, StoreError>;
    async fn find_by_username(&self, username: &str) -> Result<Option<Account>, StoreError>;
    /// the account whose metadata holds `value` as a string under `key`.
    async fn find_by_metadata_text(
        &self,
        key: &str,
        value: &str,
    ) -> Result<Option<Account>, StoreError>;
    /// newest accounts first.
    async fn list(&self, query: &AccountQuery) -> Result<Vec<Account>, StoreError>;
    /// the oldest active account holding the root role.
    async fn first_root(&self) -> Result<Option<Account>, StoreError>;
    /// grant `role` on the instance to an existing identity, replacing any
    /// earlier instance role. `StoreError::NotFound` when the identity does not exist.
    async fn set_role(
        &self,
        identity_id: Uuid,
        role: Role,
        granted_by: &str,
        now: i64,
    ) -> Result<(), StoreError>;
    async fn rename(&self, id: Uuid, username: &str) -> Result<Account, StoreError>;
    /// merge a json object into the account's metadata.
    async fn patch_metadata(
        &self,
        id: Uuid,
        patch: serde_json::Value,
    ) -> Result<Account, StoreError>;
    /// soft delete (`Some`) or restore (`None`). deleting an already deleted
    /// account keeps its original timestamp.
    async fn set_deleted_at(
        &self,
        id: Uuid,
        deleted_at: Option<i64>,
    ) -> Result<Account, StoreError>;
}

/// instance roles are always recorded as granted by the instance root.
pub const ROOT_GRANTOR: &str = "root";

/// why a checked account operation was refused. `error_type` is a stable
/// snake_case code for programmatic handling and `message_key` names the
/// Fluent message (`rust/i18n/en-US/haruspex.ftl`) that explains it to a person.
#[derive(Debug, Error)]
pub enum AccountManagementError {
    #[error("not authorized")]
    NotAuthorized,
    #[error("account not found")]
    NotFound,
    #[error("username already exists")]
    UsernameTaken,
    #[error(transparent)]
    InvalidUsername(#[from] InvalidUsername),
    #[error("the root role cannot be granted")]
    RootNotGrantable,
    #[error("the root account cannot be changed")]
    RootProtected,
    #[error("cannot remove or demote the last active admin")]
    LastAdmin,
    #[error("this cannot be done to your own account")]
    CannotTargetSelf,
    #[error("a different root account already exists")]
    RootExists,
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl AccountManagementError {
    pub fn error_type(&self) -> &'static str {
        match self {
            Self::NotAuthorized => "forbidden",
            Self::NotFound => "account_not_found",
            Self::UsernameTaken => "username_taken",
            Self::InvalidUsername(_) => "invalid_username",
            Self::RootNotGrantable => "root_not_grantable",
            Self::RootProtected => "root_protected",
            Self::LastAdmin => "last_admin",
            Self::CannotTargetSelf => "cannot_target_self",
            Self::RootExists => "root_exists",
            Self::Store(_) => "account_store_failed",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::NotAuthorized => "error-forbidden",
            Self::NotFound => "error-account-not-found",
            Self::UsernameTaken => "error-username-taken",
            Self::InvalidUsername(_) => "error-username-invalid",
            Self::RootNotGrantable => "error-root-not-grantable",
            Self::RootProtected => "error-root-protected",
            Self::LastAdmin => "error-forbidden",
            Self::CannotTargetSelf => "error-cannot-target-self",
            Self::RootExists => "error-root-exists",
            Self::Store(_) => "error-account-store-failed",
        }
    }
}

/// checked account operations. the transport supplies the authenticated actor
/// (an account's identity id) and the live account and role are read in the
/// same transaction as the change. raw `AccountStore` writes stay available
/// to trusted setup and migration code.
#[async_trait]
pub trait ManagedAccountStore: AccountStore {
    /// create the instance root during setup, with no actor. repeating it with
    /// the same username returns the existing root; a different username is
    /// `RootExists`.
    async fn bootstrap_root(
        &self,
        username: &str,
        now: i64,
    ) -> Result<Account, AccountManagementError>;
    /// create a regular account with no actor, for trusted flows (setup, an
    /// approved knock, the cli). the username must be valid and unused and the
    /// root role cannot be given.
    async fn create_account(
        &self,
        username: &str,
        role: Role,
        now: i64,
    ) -> Result<Account, AccountManagementError>;
    /// admins only.
    async fn list_as(
        &self,
        actor: Uuid,
        query: &AccountQuery,
    ) -> Result<Vec<Account>, AccountManagementError>;
    /// admins only. the root role cannot be granted and a root account cannot
    /// be changed.
    async fn set_role_as(
        &self,
        actor: Uuid,
        target: Uuid,
        role: Role,
    ) -> Result<Account, AccountManagementError>;
    /// the resource member facade also allows an explicit block.
    async fn set_member_role_as(
        &self,
        actor: Uuid,
        target: Uuid,
        role: Role,
    ) -> Result<Account, AccountManagementError> {
        self.set_role_as(actor, target, role).await
    }
    /// an account renames itself.
    async fn rename_self(
        &self,
        actor: Uuid,
        username: &str,
    ) -> Result<Account, AccountManagementError>;
    /// an account may soft-delete itself; admins may soft-delete any account.
    async fn delete_as(
        &self,
        actor: Uuid,
        target: Uuid,
        now: i64,
    ) -> Result<Account, AccountManagementError>;
    /// admins only.
    async fn restore_as(
        &self,
        actor: Uuid,
        target: Uuid,
    ) -> Result<Account, AccountManagementError>;
    /// the checks for permanently deleting `target`, without deleting it, so an
    /// app can remove its own rows about the account first. admins only, never
    /// oneself, never a root account.
    async fn check_hard_delete_as(
        &self,
        actor: Uuid,
        target: Uuid,
    ) -> Result<Account, AccountManagementError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_message_key_has_a_fluent_message() {
        let catalog = include_str!("../../i18n/en-US/haruspex.ftl");
        let invalid = crate::registration::validate_username("").unwrap_err();
        for error in [
            AccountManagementError::NotAuthorized,
            AccountManagementError::NotFound,
            AccountManagementError::UsernameTaken,
            AccountManagementError::InvalidUsername(invalid),
            AccountManagementError::RootNotGrantable,
            AccountManagementError::RootProtected,
            AccountManagementError::CannotTargetSelf,
            AccountManagementError::RootExists,
            AccountManagementError::Store(StoreError::NotFound),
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
