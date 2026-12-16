//! grimoire's view of haruspex accounts.
//!
//! an account is a haruspex identity holding an instance role (see
//! `haruspex::account`). a grimoire user id is the identity id in simple
//! (32 hex digit) form, so no lookup table is needed to go between them.

use haruspex::account::sqlite::SqliteAccountStore;
use haruspex::account::Account;
use haruspex::acl::Role as HaruspexRole;
use uuid::Uuid;

use crate::database;
use crate::users::models::{AuthResult, User, UserRole};

/// instance roles are always recorded as granted by the instance root.
pub(crate) const ACCOUNT_GRANTED_BY: &str = haruspex::account::ROOT_GRANTOR;

/// metadata keys that only exist for bookkeeping and are not part of a user's
/// own metadata.
const BOOKKEEPING_KEYS: [&str; 2] = ["grimoire_user_id", "haruspex_user_id"];

pub(crate) fn identity_id_for_user(user_id: &str) -> Option<Uuid> {
    Uuid::parse_str(user_id).ok()
}

pub(crate) fn user_id_for_identity(identity_id: Uuid) -> String {
    identity_id.simple().to_string()
}

pub(crate) fn account_store_for(pool: sqlx::SqlitePool) -> SqliteAccountStore {
    SqliteAccountStore::new(pool)
}

pub(crate) async fn account_store() -> AuthResult<SqliteAccountStore> {
    Ok(account_store_for(database::connect_haruspex().await?))
}

pub(crate) fn to_haruspex_role(role: UserRole) -> HaruspexRole {
    match role {
        UserRole::Root => HaruspexRole::Root,
        UserRole::Admin => HaruspexRole::Admin,
        UserRole::Member => HaruspexRole::Member,
        UserRole::Viewer => HaruspexRole::Viewer,
    }
}

pub(crate) fn from_haruspex_role(role: HaruspexRole) -> UserRole {
    match role {
        HaruspexRole::Root => UserRole::Root,
        HaruspexRole::Admin => UserRole::Admin,
        HaruspexRole::Member => UserRole::Member,
        HaruspexRole::Viewer => UserRole::Viewer,
    }
}

/// haruspex accounts do not track a separate update time, so the closest
/// available value is when the account was last deleted, else created.
pub(crate) fn user_from_account(account: Account) -> User {
    let mut metadata = account.metadata;
    let haruspex_user_id = metadata
        .as_ref()
        .and_then(|metadata| metadata.get("haruspex_user_id"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    if let Some(object) = metadata.as_mut().and_then(serde_json::Value::as_object_mut) {
        for key in BOOKKEEPING_KEYS {
            object.remove(key);
        }
    }
    let metadata = metadata
        .filter(|metadata| metadata.as_object().is_none_or(|object| !object.is_empty()))
        .map(|metadata| metadata.to_string());
    User {
        id: user_id_for_identity(account.id),
        username: account.username,
        role: from_haruspex_role(account.role),
        api_key: None,
        created_at: account.created_at,
        updated_at: account.deleted_at.unwrap_or(account.created_at),
        deleted_at: account.deleted_at,
        haruspex_user_id,
        metadata,
    }
}

/// the active account holding `username`, as the identity id and its
/// current username, for passkey login start.
#[cfg(feature = "webauthn")]
pub(crate) async fn active_login_identity(username: &str) -> AuthResult<Option<(Uuid, String)>> {
    use haruspex::account::AccountStore;
    Ok(account_store()
        .await?
        .find_by_username(username)
        .await?
        .filter(|account| account.deleted_at.is_none())
        .map(|account| (account.id, account.username)))
}

#[cfg(feature = "webauthn")]
pub(crate) use registration::GrimoireRegistrationAccounts;

#[cfg(feature = "webauthn")]
mod registration {
    use async_trait::async_trait;
    use haruspex::account::AccountStore;
    use haruspex::acl::Role;
    use haruspex::identity::sqlite::SqliteIdentityStore;
    use haruspex::identity::{Identity, IdentityStore};
    use haruspex::registration::completion::{PendingRegistration, RegistrationAccountCompletion};
    use haruspex::registration::{RegistrationAccounts, RegistrationError};
    use uuid::Uuid;

    use super::{account_store, ACCOUNT_GRANTED_BY};
    use crate::database;

    pub(crate) struct GrimoireRegistrationAccounts<'a> {
        pub identities: &'a dyn IdentityStore,
    }

    fn lookup_error(error: impl std::fmt::Display) -> RegistrationError {
        RegistrationError::AccountLookup(error.to_string())
    }

    #[async_trait]
    impl RegistrationAccounts for GrimoireRegistrationAccounts<'_> {
        // any identity holding the name counts, not only accounts: usernames
        // are unique across identities.
        async fn username_exists(&self, username: &str) -> Result<bool, RegistrationError> {
            let pool = database::connect_haruspex().await.map_err(lookup_error)?;
            Ok(SqliteIdentityStore::new(pool)
                .find_by_username(username)
                .await?
                .is_some())
        }

        async fn account_for_identity(
            &self,
            identity_id: Uuid,
            _now: i64,
        ) -> Result<Option<Identity>, RegistrationError> {
            let accounts = account_store().await.map_err(lookup_error)?;
            if accounts.get(identity_id).await?.is_none() {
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
    impl RegistrationAccountCompletion for GrimoireRegistrationAccounts<'_> {
        async fn complete_account(
            &self,
            pending: &PendingRegistration,
            invite: Option<&haruspex::invite::InviteCode>,
        ) -> Result<Option<serde_json::Value>, RegistrationError> {
            let identity_id = pending.credential.identity_id;
            self.identities
                .get_identity(identity_id)
                .await?
                .filter(|identity| identity.deleted_at.is_none())
                .ok_or(RegistrationError::InvalidCompletion)?;
            let accounts = account_store().await.map_err(lookup_error)?;
            let existing = accounts.get(identity_id).await?;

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

            haruspex::registration::validate_username(&pending.username)?;
            let role = invite
                .map(|invite| invite.grants_role)
                .unwrap_or(Role::Member);
            if role == Role::Root {
                return Err(RegistrationError::InvalidInvite);
            }
            match existing {
                // a retried completion finds the account its first attempt made.
                Some(account) if account.role != role => {
                    return Err(lookup_error(
                        "registration account role changed before completion",
                    ));
                }
                Some(_) => {}
                None => {
                    accounts
                        .set_role(
                            identity_id,
                            role,
                            ACCOUNT_GRANTED_BY,
                            pending.credential.created_at,
                        )
                        .await?;
                }
            }
            Ok(None)
        }
    }
}
