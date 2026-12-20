use async_trait::async_trait;
use uuid::Uuid;

use super::super::{DeviceManagementStore, DeviceNode};
use super::SqliteIdentityStore;
use crate::error::StoreError;

#[derive(sqlx::FromRow)]
pub(super) struct DeviceRow {
    identity_id: String,
    node_id: String,
    instance_name: Option<String>,
    created_at: Option<i64>,
    last_seen_at: i64,
    deleted_at: Option<i64>,
}

impl TryFrom<DeviceRow> for DeviceNode {
    type Error = StoreError;

    fn try_from(row: DeviceRow) -> Result<Self, Self::Error> {
        Ok(DeviceNode {
            identity_id: Uuid::parse_str(&row.identity_id)
                .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?,
            node_id: row.node_id,
            instance_name: row.instance_name,
            // rows added before migration 0005 have NULL created_at; fall
            // back to last_seen_at as the best available approximation.
            created_at: row.created_at.unwrap_or(row.last_seen_at),
            last_seen_at: row.last_seen_at,
            deleted_at: row.deleted_at,
        })
    }
}

#[async_trait]
impl DeviceManagementStore for SqliteIdentityStore {
    async fn remove_owned_device(
        &self,
        identity_id: Uuid,
        node_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        sqlx::query("UPDATE device_nodez SET deleted_at = ?1 WHERE identity_id = ?2 AND node_id = ?3 AND deleted_at IS NULL")
            .bind(now)
            .bind(identity_id.to_string())
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn restore_owned_device(
        &self,
        identity_id: Uuid,
        node_id: &str,
    ) -> Result<(), StoreError> {
        sqlx::query("UPDATE device_nodez SET deleted_at = NULL WHERE identity_id = ?1 AND node_id = ?2 AND deleted_at IS NOT NULL")
            .bind(identity_id.to_string())
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn hard_delete_owned_device(
        &self,
        identity_id: Uuid,
        node_id: &str,
    ) -> Result<(), StoreError> {
        sqlx::query("DELETE FROM device_nodez WHERE identity_id = ?1 AND node_id = ?2")
            .bind(identity_id.to_string())
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn hard_delete_device_by_node(&self, node_id: &str) -> Result<u64, StoreError> {
        let result = sqlx::query("DELETE FROM device_nodez WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected())
    }

    async fn touch_active_device(&self, node_id: &str, now: i64) -> Result<(), StoreError> {
        sqlx::query(
            "UPDATE device_nodez SET last_seen_at = ?1 WHERE node_id = ?2 AND deleted_at IS NULL",
        )
        .bind(now)
        .bind(node_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}

pub(crate) async fn add_device_on(
    connection: &mut sqlx::SqliteConnection,
    device: DeviceNode,
) -> Result<DeviceNode, StoreError> {
    let identity_id = device.identity_id.to_string();
    let existing: Option<String> =
        sqlx::query_scalar("SELECT identity_id FROM device_nodez WHERE node_id = ?1")
            .bind(&device.node_id)
            .fetch_optional(&mut *connection)
            .await?;
    if let Some(existing) = existing {
        if existing != identity_id {
            return Err(StoreError::Conflict(format!(
                "node id {} is already registered to a different identity",
                device.node_id,
            )));
        }
        sqlx::query(
            "UPDATE device_nodez SET instance_name = COALESCE(?1, instance_name), last_seen_at = ?2, deleted_at = NULL WHERE node_id = ?3",
        )
        .bind(&device.instance_name)
        .bind(device.last_seen_at)
        .bind(&device.node_id)
        .execute(&mut *connection)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO device_nodez (identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )
        .bind(identity_id)
        .bind(&device.node_id)
        .bind(&device.instance_name)
        .bind(device.created_at)
        .bind(device.last_seen_at)
        .bind(device.deleted_at)
        .execute(&mut *connection)
        .await?;
    }
    let row: DeviceRow = sqlx::query_as(
        "SELECT identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at FROM device_nodez WHERE node_id = ?1",
    )
    .bind(&device.node_id)
    .fetch_one(connection)
    .await?;
    row.try_into()
}
