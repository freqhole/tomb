//! grimoire's view of haruspex accounts.
//!
//! an account is a haruspex identity holding an instance role (see
//! `haruspex::account`). a grimoire user id is the identity id in simple
//! (32 hex digit) form, so no lookup table is needed to go between them.

use haruspex::account::sqlite::SqliteAccountStore;
use haruspex::account::Account;
use uuid::Uuid;

use crate::database;
use crate::users::models::{AuthResult, User, UserRole};

/// instance roles are always recorded as granted by the instance root.
pub(crate) const ACCOUNT_GRANTED_BY: &str = haruspex::account::ROOT_GRANTOR;

/// a configured role name as a role. unset, unrecognized and `root` all give
/// the least privileged role: a typo or a bad config never grants more access,
/// and no setting can make new accounts root.
pub fn role_from_setting(setting: &str) -> UserRole {
    let highest_role = UserRole::ALL
        .into_iter()
        .max()
        .expect("there is at least one role");
    match setting.trim().parse::<UserRole>() {
        Ok(role) if !role.has_privilege(highest_role) => role,
        _ => UserRole::least_privileged(),
    }
}

/// the role a new account gets when a request, invite, knock or pairing code
/// does not name one: `[federation] default_role` from the config, or the
/// least privileged role.
pub fn default_role() -> UserRole {
    role_from_setting(
        crate::config::get_config()
            .federation
            .as_ref()
            .map(|federation| federation.default_role.as_str())
            .unwrap_or_default(),
    )
}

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

/// haruspex accounts do not track a separate update time, so the closest
/// available value is when the account was last deleted, else created.
pub fn user_from_account(account: Account) -> User {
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
        role: account.role,
        api_key: None,
        created_at: account.created_at,
        updated_at: account.deleted_at.unwrap_or(account.created_at),
        deleted_at: account.deleted_at,
        haruspex_user_id,
        metadata,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_configured_role_name_must_be_a_real_non_root_role() {
        assert_eq!(role_from_setting("member"), UserRole::Member);
        assert_eq!(role_from_setting(" Admin "), UserRole::Admin);
        for unusable in ["", "visitor", "root", "ROOT"] {
            assert_eq!(role_from_setting(unusable), UserRole::least_privileged());
        }
    }
}
