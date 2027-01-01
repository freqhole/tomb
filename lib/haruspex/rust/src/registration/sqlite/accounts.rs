//! the default registration account adapter: accounts are identities holding
//! an instance role (see `crate::account`), so preparing and completing a
//! registration needs nothing from the application.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::super::completion::{PendingRegistration, RegistrationAccountCompletion};
use super::super::{RegistrationAccounts, RegistrationError};
use crate::account::sqlite::SqliteAccountStore;
use crate::account::{AccountStore, ROOT_GRANTOR};
use crate::acl::Role;
use crate::identity::sqlite::SqliteIdentityStore;
use crate::identity::{Identity, IdentityStore};
use crate::invite::InviteCode;

pub struct AccountRegistration {
    accounts: SqliteAccountStore,
    identities: SqliteIdentityStore,
}

impl AccountRegistration {
    pub fn new(pool: SqlitePool) -> Self {
        Self {
            accounts: SqliteAccountStore::new(pool.clone()),
            identities: SqliteIdentityStore::new(pool),
        }
    }
}

#[async_trait]
impl RegistrationAccounts for AccountRegistration {
    // any identity holding the name counts, not only accounts: usernames
    // are unique across identities.
    async fn username_exists(&self, username: &str) -> Result<bool, RegistrationError> {
        Ok(self.identities.find_by_username(username).await?.is_some())
    }

    async fn account_for_identity(
        &self,
        identity_id: Uuid,
        _now: i64,
    ) -> Result<Option<Identity>, RegistrationError> {
        if self.accounts.get(identity_id).await?.is_none() {
            return Ok(None);
        }
        Ok(self
            .identities
            .get_identity(identity_id)
            .await?
            .filter(|identity| identity.deleted_at.is_none()))
    }
}

#[async_trait]
impl RegistrationAccountCompletion for AccountRegistration {
    async fn complete_account(
        &self,
        pending: &PendingRegistration,
        invite: Option<&InviteCode>,
    ) -> Result<Option<serde_json::Value>, RegistrationError> {
        let identity_id = pending.credential.identity_id;
        self.identities
            .get_identity(identity_id)
            .await?
            .filter(|identity| identity.deleted_at.is_none())
            .ok_or(RegistrationError::InvalidCompletion)?;
        let existing = self.accounts.get(identity_id).await?;

        if pending.is_account_link {
            // linking adds a passkey to an account that must already exist.
            return match existing {
                Some(account)
                    if account.deleted_at.is_none() && account.username == pending.username =>
                {
                    Ok(None)
                }
                _ => Err(RegistrationError::InvalidCompletion),
            };
        }

        super::super::validate_username(&pending.username)?;
        let role = invite
            .map(|invite| invite.grants_role)
            .unwrap_or_else(Role::least_privileged);
        if !role.is_assignable() {
            return Err(RegistrationError::InvalidInvite);
        }
        match existing {
            // a retried completion finds the account its first attempt made.
            Some(account) if account.role != role => {
                return Err(RegistrationError::AccountLookup(
                    "registration account role changed before completion".to_string(),
                ));
            }
            Some(_) => {}
            None => {
                self.accounts
                    .set_role(
                        identity_id,
                        role,
                        ROOT_GRANTOR,
                        pending.credential.created_at,
                    )
                    .await?;
            }
        }
        Ok(None)
    }
}
