//! the relay store over sqlite (`relay_items`, migration 0017).

use async_trait::async_trait;
use sqlx::{Row, SqlitePool};

use super::policy::{check_put, held_expiry, RelayHeld};
use super::store::{RelayItem, RelayPolicy, RelayPutResult, RelayStore};
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::social::UnixMillis;

#[derive(Debug, Clone)]
pub struct SqliteRelayStore {
    pool: SqlitePool,
}

impl SqliteRelayStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

fn peer_text(peer: &PeerKey) -> Result<String, StoreError> {
    peer.canonical_text()
        .map_err(|error| StoreError::Conflict(format!("relay peer key: {error}")))
}

fn corrupt(error: impl std::fmt::Display) -> StoreError {
    StoreError::Database(sqlx::Error::Decode(error.to_string().into()))
}

fn item_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<RelayItem, StoreError> {
    let peer = |column: &str| PeerKey::parse(row.get(column)).map_err(corrupt);
    let millis = |column: &str| UnixMillis::new(row.get(column)).map_err(corrupt);
    Ok(RelayItem {
        id: row.get("id"),
        kind: row.get("kind"),
        target: peer("target")?,
        from: peer("author")?,
        payload: row.get("payload"),
        expires_at: millis("expires_at")?,
        handed_by: peer("handed_by")?,
        received_at: millis("received_at")?,
    })
}

#[async_trait]
impl RelayStore for SqliteRelayStore {
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError> {
        let target = peer_text(&item.target)?;
        let handed_by = peer_text(&item.handed_by)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row = sqlx::query(
            "SELECT
               EXISTS (SELECT 1 FROM relay_items WHERE id = ?) AS duplicate,
               (SELECT COUNT(*) FROM relay_items) AS total,
               (SELECT COUNT(*) FROM relay_items WHERE handed_by = ?) AS from_peer,
               (SELECT COUNT(*) FROM relay_items WHERE target = ?) AS for_target",
        )
        .bind(&item.id)
        .bind(&handed_by)
        .bind(&target)
        .fetch_one(&mut *tx)
        .await?;
        let count = |column: &str| row.get::<i64, _>(column) as u64;
        let held = RelayHeld {
            duplicate: row.get("duplicate"),
            total: count("total"),
            from_peer: count("from_peer"),
            for_target: count("for_target"),
        };
        let result = check_put(item, policy, &held);
        if result == RelayPutResult::Stored {
            sqlx::query(
                "INSERT INTO relay_items
                   (id, kind, target, author, payload, expires_at, handed_by, received_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&item.id)
            .bind(&item.kind)
            .bind(&target)
            .bind(peer_text(&item.from)?)
            .bind(&item.payload)
            .bind(held_expiry(item, policy).get())
            .bind(&handed_by)
            .bind(item.received_at.get())
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(result)
    }

    async fn for_target(
        &self,
        target: &PeerKey,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        sqlx::query(
            "SELECT id, kind, target, author, payload, expires_at, handed_by, received_at
             FROM relay_items WHERE target = ? ORDER BY received_at, id LIMIT ?",
        )
        .bind(peer_text(target)?)
        .bind(i64::try_from(limit).unwrap_or(i64::MAX))
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(item_from_row)
        .collect()
    }

    async fn remove(&self, ids: &[String]) -> Result<(), StoreError> {
        let mut tx = self.pool.begin().await?;
        for id in ids {
            sqlx::query("DELETE FROM relay_items WHERE id = ?")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn expire(&self, now: UnixMillis) -> Result<u64, StoreError> {
        let done = sqlx::query("DELETE FROM relay_items WHERE expires_at <= ?")
            .bind(now.get())
            .execute(&self.pool)
            .await?;
        Ok(done.rows_affected())
    }
}

#[cfg(test)]
mod tests {
    use super::SqliteRelayStore;
    use crate::testing::open_in_memory;

    #[tokio::test]
    async fn sqlite_relay_store_conformance() {
        crate::testing::conformance::relay::run(|| async {
            Box::new(SqliteRelayStore::new(open_in_memory().await)) as _
        })
        .await;
    }
}
