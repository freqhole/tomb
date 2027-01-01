//! sqlite-backed `IdentityStore`.
//!
//! `add_device` ports tomb's `user_peer_nodez` global-unique-even-when-
//! deleted rule (see migration 0001's `idx_device_nodez_node_id`, a
//! non-partial unique index): a node id already registered to a different
//! identity is rejected, while re-adding it under its own identity restores
//! a soft-deleted row.

use std::collections::HashMap;

use async_trait::async_trait;
use sqlx::{QueryBuilder, Sqlite, SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::{
    ApiKeyEnsureStore, DeviceNode, Identity, IdentityCompareAndSetStore, IdentityStore,
    IdentityUniqueMetadataStore,
};
use crate::error::StoreError;

#[cfg(test)]
mod device_tests;
mod devices;

pub(crate) use devices::add_device_on;
use devices::DeviceRow;

pub struct SqliteIdentityStore {
    pool: SqlitePool,
}

impl SqliteIdentityStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub async fn find_by_username(&self, username: &str) -> Result<Option<Identity>, StoreError> {
        let row: Option<IdentityRow> = sqlx::query_as(
            "SELECT id, username, created_at, metadata, deleted_at FROM identityz WHERE username = ?1",
        ).bind(username).fetch_optional(&self.pool).await?;
        row.map(TryInto::try_into).transpose()
    }

    pub async fn find_by_metadata_text(
        &self,
        key: &str,
        value: &str,
    ) -> Result<Option<Identity>, StoreError> {
        let rows: Vec<IdentityRow> = sqlx::query_as(
            "SELECT i.id, i.username, i.created_at, i.metadata, i.deleted_at \
             FROM identityz AS i, json_each(i.metadata) AS item \
             WHERE json_valid(i.metadata) AND json_type(i.metadata) = 'object' \
             AND item.key = ?1 AND item.type = 'text' AND item.value = ?2 LIMIT 2",
        )
        .bind(key)
        .bind(value)
        .fetch_all(&self.pool)
        .await?;
        if rows.len() > 1 {
            return Err(StoreError::Conflict(
                "identity metadata is not unique".into(),
            ));
        }
        rows.into_iter().next().map(TryInto::try_into).transpose()
    }
}

#[derive(sqlx::FromRow)]
pub(crate) struct IdentityRow {
    id: String,
    username: Option<String>,
    created_at: i64,
    metadata: Option<String>,
    deleted_at: Option<i64>,
}

impl TryFrom<IdentityRow> for Identity {
    type Error = StoreError;

    fn try_from(row: IdentityRow) -> Result<Self, Self::Error> {
        Ok(Identity {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?,
            username: row.username,
            created_at: row.created_at,
            metadata: row.metadata.map(|m| serde_json::from_str(&m)).transpose()?,
            deleted_at: row.deleted_at,
        })
    }
}

#[async_trait]
impl IdentityStore for SqliteIdentityStore {
    async fn upsert_identity(&self, identity: Identity) -> Result<Identity, StoreError> {
        let mut connection = self.pool.acquire().await?;
        upsert_identity_on(&mut connection, identity).await
    }

    async fn get_identity(&self, identity_id: Uuid) -> Result<Option<Identity>, StoreError> {
        let id = identity_id.to_string();
        let row: Option<IdentityRow> = sqlx::query_as(
            r#"
            SELECT id, username, created_at, metadata, deleted_at
            FROM identityz WHERE id = ?1
            "#,
        )
        .bind(&id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn usernames_for(
        &self,
        identity_ids: &[Uuid],
    ) -> Result<HashMap<Uuid, Option<String>>, StoreError> {
        if identity_ids.is_empty() {
            return Ok(HashMap::new());
        }

        #[derive(sqlx::FromRow)]
        struct Row {
            id: String,
            username: Option<String>,
        }

        let mut builder: QueryBuilder<Sqlite> =
            QueryBuilder::new("SELECT id, username FROM identityz WHERE id IN (");
        let mut separated = builder.separated(", ");
        for id in identity_ids {
            separated.push_bind(id.to_string());
        }
        separated.push_unseparated(")");

        let rows: Vec<Row> = builder.build_query_as().fetch_all(&self.pool).await?;

        let mut result = HashMap::new();
        for row in rows {
            let id = Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?;
            result.insert(id, row.username);
        }
        Ok(result)
    }

    async fn add_device(&self, device: DeviceNode) -> Result<DeviceNode, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let device = add_device_on(&mut tx, device).await?;
        tx.commit().await?;
        Ok(device)
    }

    async fn resolve_device(&self, node_id: &str) -> Result<Option<DeviceNode>, StoreError> {
        let row: Option<DeviceRow> = sqlx::query_as(
            r#"
            SELECT identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at
            FROM device_nodez WHERE node_id = ?1
            "#,
        )
        .bind(node_id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn touch_device(&self, node_id: &str, last_seen_at: i64) -> Result<(), StoreError> {
        sqlx::query("UPDATE device_nodez SET last_seen_at = ?1 WHERE node_id = ?2")
            .bind(last_seen_at)
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn remove_device(&self, node_id: &str) -> Result<(), StoreError> {
        let now = time::OffsetDateTime::now_utc().unix_timestamp();
        sqlx::query(
            "UPDATE device_nodez SET deleted_at = ?1 WHERE node_id = ?2 AND deleted_at IS NULL",
        )
        .bind(now)
        .bind(node_id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    async fn devices_for_identity(&self, identity_id: Uuid) -> Result<Vec<DeviceNode>, StoreError> {
        let id = identity_id.to_string();
        let rows: Vec<DeviceRow> = sqlx::query_as(
            r#"
            SELECT identity_id, node_id, instance_name, created_at, last_seen_at, deleted_at
            FROM device_nodez WHERE identity_id = ?1
            ORDER BY last_seen_at DESC
            "#,
        )
        .bind(&id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn identities_for(
        &self,
        node_ids: &[String],
    ) -> Result<HashMap<String, Identity>, StoreError> {
        if node_ids.is_empty() {
            return Ok(HashMap::new());
        }

        #[derive(sqlx::FromRow)]
        struct Row {
            node_id: String,
            id: String,
            username: Option<String>,
            created_at: i64,
            metadata: Option<String>,
            deleted_at: Option<i64>,
        }

        let mut builder: QueryBuilder<Sqlite> = QueryBuilder::new(
            "SELECT d.node_id as node_id, i.id as id, i.username as username, \
             i.created_at as created_at, i.metadata as metadata, i.deleted_at as deleted_at \
             FROM device_nodez d JOIN identityz i ON i.id = d.identity_id \
             WHERE d.node_id IN (",
        );
        let mut separated = builder.separated(", ");
        for node_id in node_ids {
            separated.push_bind(node_id);
        }
        separated.push_unseparated(")");

        let rows: Vec<Row> = builder.build_query_as().fetch_all(&self.pool).await?;

        let mut result = HashMap::new();
        for row in rows {
            let identity = Identity {
                id: Uuid::parse_str(&row.id)
                    .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))?,
                username: row.username,
                created_at: row.created_at,
                metadata: row.metadata.map(|m| serde_json::from_str(&m)).transpose()?,
                deleted_at: row.deleted_at,
            };
            result.insert(row.node_id, identity);
        }
        Ok(result)
    }

    async fn set_api_key(
        &self,
        identity_id: Uuid,
        api_key: Option<String>,
    ) -> Result<(), StoreError> {
        let id = identity_id.to_string();

        match api_key {
            Some(key) => {
                let now = time::OffsetDateTime::now_utc().unix_timestamp();
                let result = sqlx::query(
                    r#"
                    INSERT INTO api_keyz (identity_id, api_key, issued_at)
                    VALUES (?1, ?2, ?3)
                    ON CONFLICT(identity_id) DO UPDATE SET
                        api_key = excluded.api_key,
                        issued_at = excluded.issued_at
                    "#,
                )
                .bind(&id)
                .bind(&key)
                .bind(now)
                .execute(&self.pool)
                .await;

                match result {
                    Ok(_) => Ok(()),
                    Err(sqlx::Error::Database(db_err)) if db_err.is_unique_violation() => {
                        Err(StoreError::Conflict(
                            "api key already issued to a different identity".to_string(),
                        ))
                    }
                    Err(e) => Err(e.into()),
                }
            }
            None => {
                sqlx::query("DELETE FROM api_keyz WHERE identity_id = ?1")
                    .bind(&id)
                    .execute(&self.pool)
                    .await?;
                Ok(())
            }
        }
    }

    async fn find_by_api_key(&self, api_key: &str) -> Result<Option<Identity>, StoreError> {
        let row: Option<IdentityRow> = sqlx::query_as(
            r#"
            SELECT i.id, i.username, i.created_at, i.metadata, i.deleted_at
            FROM api_keyz k JOIN identityz i ON i.id = k.identity_id
            WHERE k.api_key = ?1
            "#,
        )
        .bind(api_key)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn has_api_key(&self, identity_id: Uuid) -> Result<bool, StoreError> {
        let id = identity_id.to_string();
        let exists: Option<i64> =
            sqlx::query_scalar("SELECT 1 FROM api_keyz WHERE identity_id = ?1")
                .bind(&id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(exists.is_some())
    }

    async fn hard_delete_device(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("DELETE FROM device_nodez WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn hard_delete_identity(&self, identity_id: Uuid) -> Result<(), StoreError> {
        let id = identity_id.to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        sqlx::query("DELETE FROM role_grantz WHERE subject_kind = 'identity' AND subject_id = ?1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM webauthn_challengez WHERE identity_id = ?1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM registration_completionz WHERE json_extract(pending_json, '$.credential.identity_id') = ?1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM identityz WHERE id = ?1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    async fn force_reassign_device(
        &self,
        node_id: &str,
        new_identity_id: Uuid,
    ) -> Result<(), StoreError> {
        let identity_id = new_identity_id.to_string();
        let result = sqlx::query(
            "UPDATE device_nodez SET identity_id = ?1, deleted_at = NULL WHERE node_id = ?2",
        )
        .bind(&identity_id)
        .bind(node_id)
        .execute(&self.pool)
        .await?;

        if result.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }

        Ok(())
    }
}

pub(crate) async fn upsert_identity_on(
    connection: &mut SqliteConnection,
    identity: Identity,
) -> Result<Identity, StoreError> {
    let metadata = identity
        .metadata
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let row: IdentityRow = sqlx::query_as(
        r#"
        INSERT INTO identityz (id, username, created_at, metadata, deleted_at)
        VALUES (?1, ?2, ?3, ?4, ?5)
        ON CONFLICT(id) DO UPDATE SET
            username = excluded.username,
            metadata = excluded.metadata,
            deleted_at = excluded.deleted_at
        RETURNING id, username, created_at, metadata, deleted_at
        "#,
    )
    .bind(identity.id.to_string())
    .bind(&identity.username)
    .bind(identity.created_at)
    .bind(&metadata)
    .bind(identity.deleted_at)
    .fetch_one(connection)
    .await?;
    row.try_into()
}

#[async_trait]
impl IdentityCompareAndSetStore for SqliteIdentityStore {
    async fn compare_and_set_identity(
        &self,
        expected: Option<&Identity>,
        identity: Identity,
    ) -> Result<bool, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let changed = compare_and_set_identity_on(&mut tx, expected, identity, None).await?;
        tx.commit().await?;
        Ok(changed)
    }
}

async fn compare_and_set_identity_on(
    connection: &mut SqliteConnection,
    expected: Option<&Identity>,
    identity: Identity,
    unique_metadata: Option<(&str, &str)>,
) -> Result<bool, StoreError> {
    if expected.is_some_and(|expected| expected.id != identity.id) {
        return Err(StoreError::Conflict(
            "identity IDs do not match".to_string(),
        ));
    }
    let row: Option<IdentityRow> = sqlx::query_as(
        "SELECT id, username, created_at, metadata, deleted_at FROM identityz WHERE id = ?1",
    )
    .bind(identity.id.to_string())
    .fetch_optional(&mut *connection)
    .await?;
    let current: Option<Identity> = row.map(TryInto::try_into).transpose()?;
    if current.as_ref() != expected {
        return Ok(false);
    }
    if current
        .as_ref()
        .is_some_and(|current| current.created_at != identity.created_at)
    {
        return Err(StoreError::Conflict(
            "identity creation time cannot be changed".to_string(),
        ));
    }
    if let Some((key, value)) = unique_metadata {
        let duplicate: Option<String> = sqlx::query_scalar(
            "SELECT identityz.id FROM identityz, json_each(identityz.metadata) AS item \
             WHERE json_type(identityz.metadata) = 'object' AND item.key = ?1 \
             AND item.type = 'text' AND item.value = ?2 AND identityz.id != ?3 LIMIT 1",
        )
        .bind(key)
        .bind(value)
        .bind(identity.id.to_string())
        .fetch_optional(&mut *connection)
        .await?;
        if let Some(id) = duplicate {
            return Err(StoreError::Conflict(format!(
                "identity metadata key {key} is already associated with identity {id}"
            )));
        }
    }
    upsert_identity_on(connection, identity).await?;
    Ok(true)
}

#[async_trait]
impl IdentityUniqueMetadataStore for SqliteIdentityStore {
    async fn compare_and_set_with_unique_metadata(
        &self,
        expected: Option<&Identity>,
        identity: Identity,
        key: &str,
    ) -> Result<bool, StoreError> {
        let value = identity
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.as_object())
            .and_then(|metadata| metadata.get(key))
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| {
                StoreError::Conflict("identity metadata key must contain a string".to_string())
            })?
            .to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let changed =
            compare_and_set_identity_on(&mut tx, expected, identity, Some((key, &value))).await?;
        tx.commit().await?;
        Ok(changed)
    }
}

#[async_trait]
impl ApiKeyEnsureStore for SqliteIdentityStore {
    async fn set_api_key_if_absent(
        &self,
        identity_id: Uuid,
        key: &str,
    ) -> Result<bool, StoreError> {
        let result = sqlx::query(
            "INSERT INTO api_keyz (identity_id, api_key, issued_at) \
             SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM api_keyz WHERE identity_id = ?1) \
             ON CONFLICT(identity_id) DO NOTHING",
        )
        .bind(identity_id.to_string())
        .bind(key)
        .bind(time::OffsetDateTime::now_utc().unix_timestamp())
        .execute(&self.pool)
        .await;
        match result {
            Ok(result) => Ok(result.rows_affected() == 1),
            Err(sqlx::Error::Database(error)) if error.is_unique_violation() => Err(
                StoreError::Conflict("api key already issued to a different identity".to_string()),
            ),
            Err(error) => Err(error.into()),
        }
    }
}

#[cfg(test)]
mod tests;
