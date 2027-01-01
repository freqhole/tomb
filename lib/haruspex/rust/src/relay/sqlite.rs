//! the relay store over sqlite (`relay_items`, `relay_slots` and `relay_forgotten`, migrations
//! 0017, 0023, 0024, 0025, 0031 and 0032).

use async_trait::async_trait;
use sqlx::query::Query;
use sqlx::sqlite::SqliteArguments;
use sqlx::{AssertSqlSafe, QueryBuilder, Row, Sqlite, SqliteConnection, SqlitePool};

use super::policy::{
    admission_refusal, bound_locator, check_binding, check_put, held_expiry, RelayHeld,
};
use super::store::{
    PurgeScope, RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, RelayStore, SlotBinding,
    VerifiedProof,
};
use super::target::RelayTarget;
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::social::UnixMillis;

const COLUMNS: &str =
    "id, kind, target, author, payload, expires_at, handed_by, charged_to, received_at, suite, slot";

#[derive(Debug, Clone)]
pub struct SqliteRelayStore {
    pool: SqlitePool,
}

impl SqliteRelayStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// deletes the rows `filter` selects (a `WHERE` clause body).
    async fn delete(
        &self,
        filter: impl FnOnce(&mut QueryBuilder<Sqlite>),
    ) -> Result<u64, StoreError> {
        let mut query = QueryBuilder::new("DELETE FROM relay_items WHERE ");
        filter(&mut query);
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let done = query.build().execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(done.rows_affected())
    }

    /// the items of `target`, oldest first, narrowed by `filter` (an `AND` clause body).
    async fn select(
        &self,
        target: &RelayTarget,
        filter: impl FnOnce(&mut QueryBuilder<Sqlite>),
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        let mut query =
            QueryBuilder::new(format!("SELECT {COLUMNS} FROM relay_items WHERE target = "));
        query.push_bind(target.to_string()).push(" AND ");
        filter(&mut query);
        query
            .push(" ORDER BY received_at, id LIMIT ")
            .push_bind(i64::try_from(limit).unwrap_or(i64::MAX));
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(item_from_row)
            .collect()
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
        target: row.get::<&str, _>("target").parse().map_err(corrupt)?,
        from: peer("author")?,
        payload: row.get("payload"),
        expires_at: millis("expires_at")?,
        handed_by: peer("handed_by")?,
        charged_to: row
            .get::<Option<&str>, _>("charged_to")
            .map(PeerKey::parse)
            .transpose()
            .map_err(corrupt)?,
        received_at: millis("received_at")?,
        suite: row.get("suite"),
        slot: row.get("slot"),
    })
}

/// the `IN (...)` list of `ids`; sqlite reads an empty list as matching nothing.
fn push_ids(query: &mut QueryBuilder<Sqlite>, ids: &[String]) {
    query.push("id IN (");
    let mut list = query.separated(", ");
    for id in ids {
        list.push_bind(id.clone());
    }
    query.push(")");
}

/// the rows `item` replaces (see `policy::replaces`), as a clause and its binds.
const REPLACED: &str =
    "? IS NOT NULL AND target = ? AND kind = ? AND slot IS ? AND (? OR handed_by = ?)";

fn bind_replaced<'q>(
    query: Query<'q, Sqlite, SqliteArguments>,
    item: &RelayItem,
    handed_by: &str,
    any_sender: bool,
) -> Query<'q, Sqlite, SqliteArguments> {
    query
        .bind(item.slot.clone())
        .bind(item.target.to_string())
        .bind(item.kind.clone())
        .bind(item.slot.clone())
        .bind(any_sender)
        .bind(handed_by.to_owned())
}

async fn binding(
    conn: &mut SqliteConnection,
    kind: &str,
    locator: &[u8; 32],
) -> Result<Option<SlotBinding>, StoreError> {
    let row = sqlx::query(
        "SELECT write_pub, seq, updated_at FROM relay_slots WHERE kind = ? AND target = ?",
    )
    .bind(kind)
    .bind(RelayTarget::Locator(*locator).to_string())
    .fetch_optional(conn)
    .await?;
    row.map(|row| {
        Ok(SlotBinding {
            kind: kind.to_owned(),
            locator: *locator,
            write_pub: PeerKey::parse(row.get("write_pub")).map_err(corrupt)?,
            seq: u64::try_from(row.get::<i64, _>("seq")).map_err(corrupt)?,
            updated_at: UnixMillis::new(row.get("updated_at")).map_err(corrupt)?,
        })
    })
    .transpose()
}

/// counts what is held, leaving out what `item` replaces, checks the caps and stores the item
/// in the open transaction.
async fn put_in(
    conn: &mut SqliteConnection,
    item: &RelayItem,
    policy: &RelayPolicy,
    proof: Option<RelayRefusal>,
    any_sender: bool,
) -> Result<RelayPutResult, StoreError> {
    let target = item.target.to_string();
    let handed_by = peer_text(&item.handed_by)?;
    let charged = peer_text(item.charged())?;
    let charged_to = item.charged_to.as_ref().map(peer_text).transpose()?;
    let counted = format!(
        "WITH kept AS (SELECT target, COALESCE(charged_to, handed_by) AS charged,
                              length(payload) AS size FROM relay_items
                       WHERE NOT ({REPLACED}))
         SELECT
           EXISTS (SELECT 1 FROM relay_items WHERE target = ? AND id = ?) AS duplicate,
           COUNT(*) AS total,
           COALESCE(SUM(size), 0) AS bytes,
           COALESCE(SUM(charged = ?), 0) AS from_peer,
           COALESCE(SUM(CASE WHEN charged = ? THEN size END), 0) AS bytes_from_peer,
           COALESCE(SUM(target = ?), 0) AS for_target,
           COALESCE(SUM(CASE WHEN target = ? THEN size END), 0) AS bytes_for_target
         FROM kept"
    );
    let row = bind_replaced(
        sqlx::query(AssertSqlSafe(counted)),
        item,
        &handed_by,
        any_sender,
    )
    .bind(&target)
    .bind(&item.id)
    .bind(&charged)
    .bind(&charged)
    .bind(&target)
    .bind(&target)
    .fetch_one(&mut *conn)
    .await?;
    let count = |column: &str| row.get::<i64, _>(column) as u64;
    let held = RelayHeld {
        duplicate: row.get("duplicate"),
        total: count("total"),
        from_peer: count("from_peer"),
        for_target: count("for_target"),
        bytes: count("bytes"),
        bytes_from_peer: count("bytes_from_peer"),
        bytes_for_target: count("bytes_for_target"),
    };
    let result = check_put(item, policy, &held, proof);
    if result == RelayPutResult::Stored {
        let replaced = format!("DELETE FROM relay_items WHERE {REPLACED}");
        bind_replaced(
            sqlx::query(AssertSqlSafe(replaced)),
            item,
            &handed_by,
            any_sender,
        )
        .execute(&mut *conn)
        .await?;
        sqlx::query(AssertSqlSafe(format!(
            "INSERT INTO relay_items ({COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )))
        .bind(&item.id)
        .bind(&item.kind)
        .bind(&target)
        .bind(peer_text(&item.from)?)
        .bind(&item.payload)
        .bind(held_expiry(item, policy).get())
        .bind(&handed_by)
        .bind(&charged_to)
        .bind(item.received_at.get())
        .bind(&item.suite)
        .bind(&item.slot)
        .execute(&mut *conn)
        .await?;
    }
    Ok(result)
}

#[async_trait]
impl RelayStore for SqliteRelayStore {
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let result = put_in(&mut tx, item, policy, None, false).await?;
        tx.commit().await?;
        Ok(result)
    }

    async fn put_admission(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
        app: &str,
        applicant: &PeerKey,
    ) -> Result<RelayPutResult, StoreError> {
        let target = item.target.to_string();
        let applicant = peer_text(applicant)?;
        let now = item.received_at.get();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let held = sqlx::query(
            "SELECT admission_app, admission_applicant FROM relay_items
             WHERE target = ? AND id = ? AND expires_at > ? AND admission_app IS NOT NULL",
        )
        .bind(&target)
        .bind(&item.id)
        .bind(now)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(row) = held {
            let same = row.get::<String, _>("admission_app") == app
                && row.get::<String, _>("admission_applicant") == applicant;
            return Ok(if same {
                RelayPutResult::Duplicate
            } else {
                RelayPutResult::Refused {
                    reason: RelayRefusal::BadProof,
                }
            });
        }
        let counted = sqlx::query(
            "SELECT COUNT(*) AS for_app,
                    COALESCE(SUM(admission_applicant = ?), 0) AS from_applicant
             FROM relay_items WHERE target = ? AND admission_app = ? AND expires_at > ?",
        )
        .bind(&applicant)
        .bind(&target)
        .bind(app)
        .bind(now)
        .fetch_one(&mut *tx)
        .await?;
        let count = |column: &str| usize::try_from(counted.get::<i64, _>(column)).unwrap_or(0);
        if let Some(reason) = admission_refusal(count("for_app"), count("from_applicant")) {
            return Ok(RelayPutResult::Refused { reason });
        }
        let result = put_in(&mut tx, item, policy, None, false).await?;
        if result == RelayPutResult::Stored {
            sqlx::query(
                "UPDATE relay_items SET admission_app = ?, admission_applicant = ?
                 WHERE target = ? AND id = ?",
            )
            .bind(app)
            .bind(&applicant)
            .bind(&target)
            .bind(&item.id)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(result)
    }

    async fn for_target(
        &self,
        target: &RelayTarget,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        self.select(
            target,
            |query| {
                query.push("1");
            },
            limit,
        )
        .await
    }

    async fn get(
        &self,
        target: &RelayTarget,
        ids: &[String],
    ) -> Result<Vec<RelayItem>, StoreError> {
        self.select(target, |query| push_ids(query, ids), ids.len())
            .await
    }

    async fn of_kinds(&self, kinds: &[&str], limit: usize) -> Result<Vec<RelayItem>, StoreError> {
        if kinds.is_empty() {
            return Ok(Vec::new());
        }
        let mut query =
            QueryBuilder::new(format!("SELECT {COLUMNS} FROM relay_items WHERE kind IN ("));
        let mut list = query.separated(", ");
        for kind in kinds {
            list.push_bind(kind.to_string());
        }
        query
            .push(") ORDER BY received_at, id LIMIT ")
            .push_bind(i64::try_from(limit).unwrap_or(i64::MAX));
        query
            .build()
            .fetch_all(&self.pool)
            .await?
            .iter()
            .map(item_from_row)
            .collect()
    }

    async fn list(
        &self,
        target: &RelayTarget,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError> {
        let after = after.map(str::to_owned);
        let target_text = target.to_string();
        // past the cursor item; a cursor that is no longer held matches no row, so all are kept.
        self.select(
            target,
            |query| {
                query
                    .push("NOT EXISTS (SELECT 1 FROM relay_items AS cursor WHERE cursor.target = ")
                    .push_bind(target_text)
                    .push(" AND cursor.id = ")
                    .push_bind(after)
                    .push(
                        " AND (relay_items.received_at, relay_items.id)
                              <= (cursor.received_at, cursor.id))",
                    );
            },
            limit,
        )
        .await
    }

    async fn remove(&self, target: &RelayTarget, ids: &[String]) -> Result<(), StoreError> {
        let target = target.to_string();
        self.delete(|query| {
            query.push("target = ").push_bind(target).push(" AND ");
            push_ids(query, ids);
        })
        .await?;
        Ok(())
    }

    async fn retract(&self, handed_by: &PeerKey, ids: &[String]) -> Result<u64, StoreError> {
        let handed_by = peer_text(handed_by)?;
        self.delete(|query| {
            query
                .push("handed_by = ")
                .push_bind(handed_by)
                .push(" AND ");
            push_ids(query, ids);
        })
        .await
    }

    async fn purge(&self, scope: PurgeScope) -> Result<u64, StoreError> {
        let (target, peer) = match scope {
            PurgeScope::Target(target) => (target, None),
            PurgeScope::HandedBy { target, peer } => (target, Some(peer_text(&peer)?)),
        };
        self.delete(|query| {
            query.push("target = ").push_bind(target.to_string());
            if let Some(peer) = peer {
                query.push(" AND handed_by = ").push_bind(peer);
            }
        })
        .await
    }

    async fn forget(&self, device: &PeerKey, kinds: &[&str]) -> Result<u64, StoreError> {
        let device = peer_text(device)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("INSERT OR IGNORE INTO relay_forgotten (device) VALUES (?)")
            .bind(&device)
            .execute(&mut *tx)
            .await?;
        let mut query = QueryBuilder::new("DELETE FROM relay_items WHERE target = ");
        query.push_bind(device).push(" AND kind IN (");
        let mut list = query.separated(", ");
        for kind in kinds {
            list.push_bind(*kind);
        }
        query.push(")");
        let done = query.build().execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(done.rows_affected())
    }

    async fn forgotten(&self, device: &PeerKey) -> Result<bool, StoreError> {
        Ok(
            sqlx::query("SELECT 1 FROM relay_forgotten WHERE device = ?")
                .bind(peer_text(device)?)
                .fetch_optional(&self.pool)
                .await?
                .is_some(),
        )
    }

    async fn expire(&self, now: UnixMillis) -> Result<u64, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let mut query = QueryBuilder::new("DELETE FROM relay_items WHERE ");
        query.push("expires_at <= ").push_bind(now.get());
        let done = query.build().execute(&mut *tx).await?;
        sqlx::query("DELETE FROM relay_slots WHERE expires_at <= ?")
            .bind(now.get())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(done.rows_affected())
    }

    async fn bind_and_put(
        &self,
        item: &RelayItem,
        proof: &VerifiedProof,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError> {
        let locator = bound_locator(item)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM relay_slots WHERE kind = ? AND target = ? AND expires_at <= ?")
            .bind(&item.kind)
            .bind(item.target.to_string())
            .bind(item.received_at.get())
            .execute(&mut *tx)
            .await?;
        let bound = binding(&mut tx, &item.kind, &locator).await?;
        let checked = check_binding(bound.as_ref(), proof, item, policy);
        let result = put_in(&mut tx, item, policy, checked.as_ref().err().copied(), true).await?;
        if let (RelayPutResult::Stored, Ok(write_pub)) = (result, checked) {
            sqlx::query(
                "INSERT OR REPLACE INTO relay_slots
                 (kind, target, write_pub, seq, updated_at, expires_at)
                 VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(&item.kind)
            .bind(item.target.to_string())
            .bind(peer_text(&write_pub)?)
            .bind(
                i64::try_from(proof.seq)
                    .map_err(|_| StoreError::Conflict("slot seq out of range".to_owned()))?,
            )
            .bind(item.received_at.get())
            .bind(held_expiry(item, policy).get())
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(result)
    }

    async fn retract_slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
        slot: &str,
        expected_write_pub: &PeerKey,
        seq: u64,
        now: UnixMillis,
    ) -> Result<u64, StoreError> {
        let seq = match i64::try_from(seq) {
            Ok(seq) => seq,
            Err(_) => return Ok(0),
        };
        let target = RelayTarget::Locator(*locator).to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM relay_slots WHERE kind = ? AND target = ? AND expires_at <= ?")
            .bind(kind)
            .bind(&target)
            .bind(now.get())
            .execute(&mut *tx)
            .await?;
        let changed = sqlx::query(
            "UPDATE relay_slots SET seq = ? WHERE kind = ? AND target = ? AND write_pub = ?
             AND seq < ?",
        )
        .bind(seq)
        .bind(kind)
        .bind(&target)
        .bind(peer_text(expected_write_pub)?)
        .bind(seq)
        .execute(&mut *tx)
        .await?;
        let removed = if changed.rows_affected() == 1 {
            sqlx::query("DELETE FROM relay_items WHERE target = ? AND kind = ? AND slot = ?")
                .bind(&target)
                .bind(kind)
                .bind(slot)
                .execute(&mut *tx)
                .await?
                .rows_affected()
        } else {
            0
        };
        tx.commit().await?;
        Ok(removed)
    }

    async fn slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
    ) -> Result<Option<SlotBinding>, StoreError> {
        binding(&mut *self.pool.acquire().await?, kind, locator).await
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::SqliteRelayStore;
    use crate::identity::PeerKey;
    use crate::relay::{
        RelayItem, RelayPolicy, RelayPutResult, RelayStore, RelayTarget, VerifiedProof,
    };
    use crate::social::UnixMillis;
    use crate::testing::open_in_memory;

    fn millis(value: i64) -> UnixMillis {
        UnixMillis::new(value).unwrap()
    }

    struct RemoveDatabase(PathBuf);

    impl Drop for RemoveDatabase {
        fn drop(&mut self) {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                let mut path = self.0.as_os_str().to_os_string();
                path.push(suffix);
                let _ = std::fs::remove_file(PathBuf::from(path));
            }
        }
    }

    #[tokio::test]
    async fn sqlite_relay_store_conformance() {
        crate::testing::conformance::relay::run(|| async {
            Box::new(SqliteRelayStore::new(open_in_memory().await)) as _
        })
        .await;
    }

    #[tokio::test]
    async fn sqlite_relay_slot_tombstone_survives_store_reopen() {
        let database = RemoveDatabase(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join(format!("hp11-{}.sqlite", uuid::Uuid::new_v4())),
        );
        let pool = crate::sqlite::open_at(&database.0).await.unwrap();
        let locator = [9; 32];
        let target = RelayTarget::Locator(locator);
        let key = PeerKey::parse(
            "ed25519-v1:1111111111111111111111111111111111111111111111111111111111111111",
        )
        .unwrap();
        let item = |payload: &[u8], received_at| {
            let mut item = RelayItem::new(
                "haruspex:backup",
                target.clone(),
                key.clone(),
                payload.to_vec(),
                millis(100_000),
                key.clone(),
                millis(received_at),
            );
            item.slot = Some("bundle".to_owned());
            item
        };
        let policy = RelayPolicy {
            max_ttl_ms: 5000,
            slot_floor_ms: Some(0),
            ..RelayPolicy::default()
        };
        let store = SqliteRelayStore::new(pool.clone());
        assert_eq!(
            store
                .bind_and_put(
                    &item(b"first", 1000),
                    &VerifiedProof::new(Some(key.clone()), 1),
                    &policy,
                )
                .await
                .unwrap(),
            RelayPutResult::Stored
        );
        assert_eq!(
            store
                .retract_slot("haruspex:backup", &locator, "bundle", &key, 2, millis(2000),)
                .await
                .unwrap(),
            1
        );
        drop(store);
        pool.close().await;

        let reopened_pool = crate::sqlite::open_at(&database.0).await.unwrap();
        let reopened = SqliteRelayStore::new(reopened_pool.clone());
        assert_eq!(
            reopened
                .slot("haruspex:backup", &locator)
                .await
                .unwrap()
                .unwrap()
                .seq,
            2
        );
        assert_eq!(
            reopened
                .bind_and_put(
                    &item(b"replayed", 2001),
                    &VerifiedProof::new(Some(key), 1),
                    &policy,
                )
                .await
                .unwrap(),
            RelayPutResult::Refused {
                reason: crate::relay::RelayRefusal::SlotConflict,
            }
        );
        drop(reopened);
        reopened_pool.close().await;
    }
}
