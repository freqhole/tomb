use async_trait::async_trait;
use sqlx::SqlitePool;

use super::admission::{admit_device_ops, DeviceAdmission, DeviceLimits};
use super::ops::{DeviceOp, IdentityRef};
use super::store::DeviceOpStore;
use crate::error::StoreError;

#[derive(Debug, Clone)]
pub struct SqliteDeviceOpStore {
    pool: SqlitePool,
}

impl SqliteDeviceOpStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

fn identity_text(identity: &IdentityRef) -> Result<String, StoreError> {
    identity
        .canonical_text()
        .map_err(|error| StoreError::Conflict(error.to_string()))
}

async fn list<'e>(
    executor: impl sqlx::Executor<'e, Database = sqlx::Sqlite>,
    identity: &str,
) -> Result<Vec<DeviceOp>, StoreError> {
    let held =
        sqlx::query_scalar::<_, String>("SELECT op FROM device_ops WHERE identity = ? ORDER BY id")
            .bind(identity)
            .fetch_all(executor)
            .await?;
    held.iter()
        .map(|op| serde_json::from_str(op).map_err(Into::into))
        .collect()
}

#[async_trait]
impl DeviceOpStore for SqliteDeviceOpStore {
    async fn add(
        &self,
        identity: &IdentityRef,
        ops: &[DeviceOp],
        limits: &DeviceLimits,
    ) -> Result<DeviceAdmission, StoreError> {
        let text = identity_text(identity)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let stored = list(&mut *tx, &text).await?;
        let result = admit_device_ops(identity, &stored, ops, limits)?;
        for op in &result.accepted {
            sqlx::query(
                "INSERT INTO device_ops (id, identity, op) VALUES (?, ?, ?)
                 ON CONFLICT (id) DO NOTHING",
            )
            .bind(&op.id)
            .bind(&text)
            .bind(serde_json::to_string(op)?)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(result)
    }

    async fn list(&self, identity: &IdentityRef) -> Result<Vec<DeviceOp>, StoreError> {
        list(&self.pool, &identity_text(identity)?).await
    }

    async fn identities(&self) -> Result<Vec<IdentityRef>, StoreError> {
        let keys = sqlx::query_scalar::<_, String>(
            "SELECT DISTINCT identity FROM device_ops ORDER BY identity",
        )
        .fetch_all(&self.pool)
        .await?;
        keys.iter()
            .map(|key| {
                IdentityRef::parse(key)
                    .map_err(|error| StoreError::Database(sqlx::Error::Decode(error.into())))
            })
            .collect()
    }

    async fn stored_bytes(&self, identity: &IdentityRef) -> Result<u64, StoreError> {
        let bytes = sqlx::query_scalar::<_, i64>(
            "SELECT COALESCE(SUM(length(CAST(op AS BLOB))), 0) FROM device_ops WHERE identity = ?",
        )
        .bind(identity_text(identity)?)
        .fetch_one(&self.pool)
        .await?;
        Ok(bytes.unsigned_abs())
    }
}
