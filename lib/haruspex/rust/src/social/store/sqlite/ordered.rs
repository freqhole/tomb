//! the sqlite side of ordered entries (`social_ordered`, migration 0022).

use sqlx::SqliteConnection;

use super::super::super::core::contract::SocialStoreError;
use super::super::super::core::ordered::{
    check_entry, check_name, check_page, OrderedEntry, OrderedPage,
};
use super::record_sql_error;

pub(super) async fn put(
    tx: &mut SqliteConnection,
    owner: &str,
    kind: &str,
    stream: &str,
    entry: OrderedEntry,
) -> Result<bool, SocialStoreError> {
    check_name(kind)?;
    check_name(stream)?;
    check_entry(&entry)?;
    let value =
        serde_json::to_string(&entry.value).map_err(|error| SocialStoreError::Unavailable {
            operation: format!("encode ordered entry: {error}"),
        })?;
    let done = sqlx::query(
        "INSERT OR IGNORE INTO social_ordered (owner_peer_key, kind, stream, entry_id, at, value_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )
    .bind(owner)
    .bind(kind)
    .bind(stream)
    .bind(&entry.id)
    .bind(entry.at)
    .bind(value)
    .execute(tx)
    .await
    .map_err(|error| record_sql_error(error, &entry.id, "put ordered entry"))?;
    Ok(done.rows_affected() == 1)
}

pub(super) async fn replace(
    tx: &mut SqliteConnection,
    owner: &str,
    kind: &str,
    stream: &str,
    id: &str,
    value: serde_json::Value,
) -> Result<bool, SocialStoreError> {
    check_name(kind)?;
    check_name(stream)?;
    check_name(id)?;
    let value = serde_json::to_string(&value).map_err(|error| SocialStoreError::Unavailable {
        operation: format!("encode ordered entry: {error}"),
    })?;
    let done = sqlx::query(
        "UPDATE social_ordered SET value_json = ?1
         WHERE owner_peer_key = ?2 AND kind = ?3 AND stream = ?4 AND entry_id = ?5",
    )
    .bind(value)
    .bind(owner)
    .bind(kind)
    .bind(stream)
    .bind(id)
    .execute(tx)
    .await
    .map_err(|error| record_sql_error(error, id, "replace ordered entry"))?;
    Ok(done.rows_affected() == 1)
}

pub(super) async fn page(
    tx: &mut SqliteConnection,
    owner: &str,
    kind: &str,
    stream: &str,
    page: &OrderedPage,
) -> Result<Vec<OrderedEntry>, SocialStoreError> {
    check_name(kind)?;
    check_name(stream)?;
    check_page(page)?;
    let (sql, cursor) = match page {
        OrderedPage::Before { cursor: None, .. } => (
            "SELECT entry_id, at, value_json FROM social_ordered
             WHERE owner_peer_key = ?1 AND kind = ?2 AND stream = ?3
             ORDER BY at DESC, entry_id DESC LIMIT ?4",
            None,
        ),
        OrderedPage::Before {
            cursor: Some(cursor),
            ..
        } => (
            "SELECT entry_id, at, value_json FROM social_ordered
             WHERE owner_peer_key = ?1 AND kind = ?2 AND stream = ?3
               AND (at < ?5 OR (at = ?5 AND entry_id < ?6))
             ORDER BY at DESC, entry_id DESC LIMIT ?4",
            Some(cursor),
        ),
        OrderedPage::After { cursor, .. } => (
            "SELECT entry_id, at, value_json FROM social_ordered
             WHERE owner_peer_key = ?1 AND kind = ?2 AND stream = ?3
               AND (at > ?5 OR (at = ?5 AND entry_id > ?6))
             ORDER BY at ASC, entry_id ASC LIMIT ?4",
            Some(cursor),
        ),
    };
    let mut query = sqlx::query_as::<_, (String, i64, String)>(sql)
        .bind(owner)
        .bind(kind)
        .bind(stream)
        .bind(page.limit() as i64);
    if let Some(cursor) = cursor {
        query = query.bind(cursor.at).bind(&cursor.id);
    }
    let rows = query
        .fetch_all(tx)
        .await
        .map_err(|error| record_sql_error(error, stream, "page ordered entries"))?;
    let mut entries = rows
        .into_iter()
        .map(|(id, at, value)| {
            let value =
                serde_json::from_str(&value).map_err(|_| SocialStoreError::CorruptRecord {
                    record_id: id.clone(),
                    reason: "invalid ordered entry value".to_owned(),
                })?;
            let entry = OrderedEntry { id, at, value };
            check_entry(&entry)?;
            Ok(entry)
        })
        .collect::<Result<Vec<_>, SocialStoreError>>()?;
    if matches!(page, OrderedPage::After { .. }) {
        entries.reverse();
    }
    Ok(entries)
}
