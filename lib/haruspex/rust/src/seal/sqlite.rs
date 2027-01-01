//! the seal store in sqlite: one row per device in `seal_state`. every write runs with
//! `secure_delete` on and ends with a truncating wal checkpoint, so a replaced or deleted
//! snapshot is overwritten with zeros in the database file and is gone from the `-wal` file.
//! the pragma is set on the borrowed pool connection for that write only and then restored, so
//! the other stores sharing the pool keep their behaviour.

use async_trait::async_trait;
use sqlx::query::Query;
use sqlx::sqlite::SqliteArguments;
use sqlx::{Sqlite, SqlitePool};

use super::SealStore;
use crate::error::StoreError;

#[derive(Clone)]
pub struct SqliteSealStore(SqlitePool);

impl SqliteSealStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self(pool)
    }

    async fn erasing(&self, query: Query<'_, Sqlite, SqliteArguments>) -> Result<(), StoreError> {
        let mut connection = self.0.acquire().await?;
        let previous: i64 = sqlx::query_scalar("PRAGMA secure_delete")
            .fetch_one(&mut *connection)
            .await?;
        sqlx::query("PRAGMA secure_delete = ON")
            .execute(&mut *connection)
            .await?;
        let written = query.execute(&mut *connection).await;
        let restore = match previous {
            1 => "PRAGMA secure_delete = ON",
            2 => "PRAGMA secure_delete = FAST",
            _ => "PRAGMA secure_delete = OFF",
        };
        sqlx::query(restore).execute(&mut *connection).await?;
        written?;
        // a busy checkpoint (a reader holds an old snapshot) leaves the old pages in the wal until
        // a later write checkpoints again; the state itself is saved, so it is not an error.
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&mut *connection)
            .await?;
        Ok(())
    }
}

#[async_trait]
impl SealStore for SqliteSealStore {
    async fn load(&self, device: &str) -> Result<Option<Vec<u8>>, StoreError> {
        Ok(
            sqlx::query_scalar("SELECT state FROM seal_state WHERE device = ?")
                .bind(device)
                .fetch_optional(&self.0)
                .await?,
        )
    }

    async fn save(&self, device: &str, state: &[u8], now: u64) -> Result<(), StoreError> {
        self.erasing(
            sqlx::query(
                "INSERT INTO seal_state (device, state, updated_at) VALUES (?, ?, ?) \
                 ON CONFLICT(device) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
            )
            .bind(device)
            .bind(state.to_vec())
            .bind(i64::try_from(now).unwrap_or(i64::MAX)),
        )
        .await
    }

    async fn delete(&self, device: &str) -> Result<(), StoreError> {
        self.erasing(sqlx::query("DELETE FROM seal_state WHERE device = ?").bind(device))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::conformance::seal::run_store_suite;

    #[tokio::test]
    async fn the_sqlite_store_passes_the_conformance_suite() {
        run_store_suite(&SqliteSealStore::new(crate::sqlite::test_pool().await)).await;
    }

    #[tokio::test]
    async fn a_replaced_or_deleted_snapshot_leaves_no_bytes_in_the_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("seal.db");
        let store = SqliteSealStore::new(crate::sqlite::open_at(&path).await.unwrap());
        let marker = b"old-seal-snapshot-key-material-0123456789";
        // large enough to spill into overflow pages as well as the row's own page.
        let old = marker.repeat(300);
        let found = |file: &str| {
            let bytes = std::fs::read(dir.path().join(file)).unwrap_or_default();
            bytes.windows(marker.len()).any(|window| window == marker)
        };
        let gone = |what| {
            for file in ["seal.db", "seal.db-wal"] {
                assert!(!found(file), "a {what} snapshot is still in {file}");
            }
        };

        store.save("a", &old, 1).await.unwrap();
        assert!(found("seal.db"), "the test can see a saved snapshot");
        store.save("a", b"new state", 2).await.unwrap();
        gone("replaced");

        store.save("b", &old, 3).await.unwrap();
        store.delete("b").await.unwrap();
        gone("deleted");
    }
}
