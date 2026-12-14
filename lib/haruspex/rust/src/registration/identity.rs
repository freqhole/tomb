//! registration account integration for identity-only hosts.

use async_trait::async_trait;
use uuid::Uuid;

use crate::identity::sqlite::SqliteIdentityStore;
use crate::identity::{Identity, IdentityStore};
use crate::invite::InviteCode;
use crate::registration::completion::{PendingRegistration, RegistrationAccountCompletion};
use crate::registration::{RegistrationAccounts, RegistrationError};

#[async_trait]
impl RegistrationAccounts for SqliteIdentityStore {
    async fn username_exists(&self, username: &str) -> Result<bool, RegistrationError> {
        Ok(self.find_by_username(username).await?.is_some())
    }

    async fn account_for_identity(
        &self,
        identity_id: Uuid,
        _now: i64,
    ) -> Result<Option<Identity>, RegistrationError> {
        Ok(self
            .get_identity(identity_id)
            .await?
            .filter(|identity| identity.deleted_at.is_none() && identity.username.is_some()))
    }
}

#[async_trait]
impl RegistrationAccountCompletion for SqliteIdentityStore {
    async fn complete_account(
        &self,
        _pending: &PendingRegistration,
        _invite: Option<&InviteCode>,
    ) -> Result<Option<serde_json::Value>, RegistrationError> {
        Ok(None)
    }
}
