use async_trait::async_trait;
use uuid::Uuid;

use crate::acl::Role;
use crate::error::StoreError;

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
