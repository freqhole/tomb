//! authentication contracts and errors.

use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

use crate::account::Account;
use crate::error::StoreError;

/// why a credential did not resolve to an active account. `error_type` is a
/// stable snake_case code and `message_key` names the Fluent message.
#[derive(Debug, Error)]
pub enum AuthFailure {
    /// nothing matches: an unknown key, node or account. a revoked key looks
    /// the same, like an unrecognized password.
    #[error("not authenticated")]
    Unauthenticated,
    /// the credential is real but its account is deleted.
    #[error("account is deleted")]
    AccountDeleted,
    /// the node is known but its device was removed.
    #[error("device was removed")]
    DeviceRemoved,
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl AuthFailure {
    pub fn error_type(&self) -> &'static str {
        match self {
            Self::Unauthenticated => "unauthenticated",
            Self::AccountDeleted => "account_deleted",
            Self::DeviceRemoved => "device_removed",
            Self::Store(_) => "auth_store_failed",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::Unauthenticated => "error-unauthenticated",
            Self::AccountDeleted => "error-account-deleted",
            Self::DeviceRemoved => "error-device-removed",
            Self::Store(_) => "error-auth-store-failed",
        }
    }
}

/// resolve a presented credential to the active account behind it. the
/// transport extracts the credential (header, query, iroh connection,
/// session) and these decide what it is worth.
#[async_trait]
pub trait AuthResolver: Send + Sync {
    async fn by_api_key(&self, api_key: &str) -> Result<Account, AuthFailure>;
    /// a transport-authenticated node id.
    async fn by_node_id(&self, node_id: &str) -> Result<Account, AuthFailure>;
    /// an account id from a session. the account is read fresh, so a role
    /// change or deletion applies immediately.
    async fn by_account(&self, account: Uuid) -> Result<Account, AuthFailure>;
}

#[derive(Debug, Error)]
pub enum ApiKeyError {
    #[error("account not found")]
    AccountNotFound,
    #[error("account is deleted")]
    AccountDeleted,
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl ApiKeyError {
    pub fn error_type(&self) -> &'static str {
        match self {
            Self::AccountNotFound => "account_not_found",
            Self::AccountDeleted => "account_deleted",
            Self::Store(_) => "api_key_store_failed",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::AccountNotFound => "error-account-not-found",
            Self::AccountDeleted => "error-account-deleted",
            Self::Store(_) => "error-api-key-store-failed",
        }
    }
}

/// api key lifecycle for active accounts. callers authorize who may ask.
#[async_trait]
pub trait ManagedApiKeyStore: Send + Sync {
    /// issue a new key, replacing any existing one. the key is returned only
    /// here, never read back.
    async fn issue_key(&self, account: Uuid) -> Result<(Account, String), ApiKeyError>;
    /// issue a key only when the account has none. `None` means it already
    /// had one, which is left unchanged and not revealed.
    async fn ensure_key(&self, account: Uuid) -> Result<(Account, Option<String>), ApiKeyError>;
    /// remove the key; revoking a missing key succeeds.
    async fn revoke_key(&self, account: Uuid) -> Result<Account, ApiKeyError>;
    async fn has_key(&self, account: Uuid) -> Result<bool, ApiKeyError>;
}
