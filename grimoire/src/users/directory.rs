//! id to username lookups for media-domain code.
//!
//! media tables store a user id (`created_by`, `user_id`, ...) and want a
//! display name next to it. everything that needs that goes through this
//! module instead of reading the account table, so the backing store can move
//! (to haruspex's identities) without touching those callers.
//!
//! a missing id is not an error: the user may have been deleted, so lookups
//! return `None` (or leave the id out of the map).

use std::collections::HashMap;

use sqlx::{Row, SqlitePool};

use crate::error::GrimoireResult;

/// the username for one user id, or `None` when there is no such account.
pub async fn username_for(pool: &SqlitePool, user_id: &str) -> GrimoireResult<Option<String>> {
    Ok(
        sqlx::query_scalar!("SELECT username FROM user_accountz WHERE id = ?", user_id)
            .fetch_optional(pool)
            .await?,
    )
}

/// `(id, username)` for every active (not soft-deleted) account.
pub async fn active_users(pool: &SqlitePool) -> GrimoireResult<Vec<(String, String)>> {
    let rows = sqlx::query!(
        r#"SELECT id AS "id!", username FROM user_accountz WHERE deleted_at IS NULL ORDER BY username"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows.into_iter().map(|row| (row.id, row.username)).collect())
}

/// how many active (not soft-deleted) accounts there are.
pub async fn active_user_count(pool: &SqlitePool) -> GrimoireResult<i64> {
    Ok(sqlx::query_scalar!(
        r#"SELECT COUNT(*) AS "count!: i64" FROM user_accountz WHERE deleted_at IS NULL"#
    )
    .fetch_one(pool)
    .await?)
}

/// batch-resolve usernames for a set of user ids.
///
/// returns a map of id -> username for every id that resolves to a live
/// account; ids with no matching row are simply absent from the map rather
/// than treated as an error. duplicate/blank ids are deduped before the
/// lookup so a large batch never issues more binds than distinct ids.
///
/// takes an already-collected `Vec` rather than a generic `impl
/// IntoIterator` - an `async fn` taking an `impl Trait` parameter can trip
/// a rustc inference edge case that leaks into unrelated `Send` checks
/// elsewhere in the crate (e.g. spawned tasks in the job runner);
/// collecting at the call site avoids that entirely.
pub async fn usernames_for(
    pool: &SqlitePool,
    ids: Vec<String>,
) -> GrimoireResult<HashMap<String, String>> {
    let mut unique_ids: Vec<String> = ids.into_iter().filter(|id| !id.is_empty()).collect();
    unique_ids.sort();
    unique_ids.dedup();

    if unique_ids.is_empty() {
        return Ok(HashMap::new());
    }

    let placeholders = unique_ids
        .iter()
        .map(|_| "?")
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("SELECT id, username FROM user_accountz WHERE id IN ({placeholders})");

    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for id in &unique_ids {
        query = query.bind(id);
    }

    let rows = query.fetch_all(pool).await?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let id: String = row.try_get("id")?;
        let username: String = row.try_get("username")?;
        map.insert(id, username);
    }
    Ok(map)
}
