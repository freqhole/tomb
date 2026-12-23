use async_trait::async_trait;
use sqlx::SqlitePool;

use crate::error::StoreError;

use super::AvatarStore;

#[derive(Clone)]
pub struct SqliteAvatarStore(SqlitePool);

impl SqliteAvatarStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self(pool)
    }
}

#[async_trait]
impl AvatarStore for SqliteAvatarStore {
    async fn get(&self, hash: &str) -> Result<Option<String>, StoreError> {
        Ok(
            sqlx::query_scalar("SELECT data FROM peer_avatars WHERE hash = ?")
                .bind(hash)
                .fetch_optional(&self.0)
                .await?,
        )
    }

    async fn put(&self, hash: &str, data: &str) -> Result<(), StoreError> {
        sqlx::query("INSERT INTO peer_avatars (hash, data) VALUES (?, ?) ON CONFLICT(hash) DO UPDATE SET data = excluded.data")
            .bind(hash)
            .bind(data)
            .execute(&self.0)
            .await?;
        Ok(())
    }

    async fn delete(&self, hash: &str) -> Result<(), StoreError> {
        sqlx::query("DELETE FROM peer_avatars WHERE hash = ?")
            .bind(hash)
            .execute(&self.0)
            .await?;
        Ok(())
    }

    async fn keys(&self) -> Result<Vec<String>, StoreError> {
        Ok(sqlx::query_scalar("SELECT hash FROM peer_avatars")
            .fetch_all(&self.0)
            .await?)
    }
}
