//! id to username lookups for media-domain code.
//!
//! media tables store a user id (`created_by`, `user_id`, ...) and want a
//! display name next to it. everything that needs that goes through this
//! module, backed by haruspex accounts (a user id is the account's identity id).
//!
//! a missing id is not an error: the user may have been deleted, so lookups
//! return `None` (or leave the id out of the map).

use std::collections::HashMap;

use haruspex::account::{AccountQuery, AccountStore};
use haruspex::identity::sqlite::SqliteIdentityStore;
use haruspex::identity::IdentityStore;
use uuid::Uuid;

use crate::database;
use crate::error::{GrimoireError, GrimoireResult};
use crate::users::accounts::{account_store_for, identity_id_for_user, user_id_for_identity};

fn store_error(error: haruspex::error::StoreError) -> GrimoireError {
    GrimoireError::ProcessingFailed {
        message: format!("account lookup failed: {error}"),
    }
}

/// the username for one user id, or `None` when there is no such account.
pub async fn username_for(user_id: &str) -> GrimoireResult<Option<String>> {
    let Some(identity_id) = identity_id_for_user(user_id) else {
        return Ok(None);
    };
    let accounts = account_store_for(database::connect_haruspex().await?);
    Ok(accounts
        .get(identity_id)
        .await
        .map_err(store_error)?
        .map(|account| account.username))
}

/// `(id, username)` for every active (not soft-deleted) account, by username.
pub async fn active_users() -> GrimoireResult<Vec<(String, String)>> {
    let accounts = account_store_for(database::connect_haruspex().await?);
    let mut users: Vec<(String, String)> = accounts
        .list(&AccountQuery::default())
        .await
        .map_err(store_error)?
        .into_iter()
        .map(|account| (user_id_for_identity(account.id), account.username))
        .collect();
    users.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(users)
}

/// how many active (not soft-deleted) accounts there are.
pub async fn active_user_count() -> GrimoireResult<i64> {
    Ok(active_users().await?.len() as i64)
}

/// batch-resolve usernames for a set of user ids.
///
/// returns a map of id -> username for every id that resolves to an
/// identity with a username; other ids are simply absent from the map rather
/// than treated as an error. duplicate/blank ids are deduped first.
///
/// takes an already-collected `Vec` rather than a generic `impl
/// IntoIterator` - an `async fn` taking an `impl Trait` parameter can trip
/// a rustc inference edge case that leaks into unrelated `Send` checks
/// elsewhere in the crate (e.g. spawned tasks in the job runner);
/// collecting at the call site avoids that entirely.
pub async fn usernames_for(ids: Vec<String>) -> GrimoireResult<HashMap<String, String>> {
    let identity_ids: Vec<Uuid> = ids
        .iter()
        .filter_map(|id| identity_id_for_user(id))
        .collect();
    if identity_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let identities = SqliteIdentityStore::new(database::connect_haruspex().await?);
    let names = identities
        .usernames_for(&identity_ids)
        .await
        .map_err(store_error)?;
    Ok(names
        .into_iter()
        .filter_map(|(id, name)| name.map(|name| (user_id_for_identity(id), name)))
        .collect())
}
