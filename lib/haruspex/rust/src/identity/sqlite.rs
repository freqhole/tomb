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
    ApiKeyEnsureStore, DeviceManagementStore, DeviceNode, Identity, IdentityCompareAndSetStore,
    IdentityStore, IdentityUniqueMetadataStore,
};
use crate::error::StoreError;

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

#[derive(sqlx::FromRow)]
struct DeviceRow {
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

async fn upsert_identity_on(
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sqlite::test_pool;

    async fn store() -> SqliteIdentityStore {
        SqliteIdentityStore::new(test_pool().await)
    }

    fn new_identity(username: Option<&str>) -> Identity {
        Identity {
            id: Uuid::new_v4(),
            username: username.map(str::to_string),
            created_at: 1_700_000_000,
            metadata: None,
            deleted_at: None,
        }
    }

    #[tokio::test]
    async fn hard_delete_cleans_only_identity_auth_state() {
        let pool = test_pool().await;
        let store = SqliteIdentityStore::new(pool.clone());
        let alice = new_identity(Some("alice"));
        let bob = new_identity(Some("bob"));
        store.upsert_identity(alice.clone()).await.unwrap();
        store.upsert_identity(bob.clone()).await.unwrap();

        for (id, kind, subject) in [
            ("alice", "identity", alice.id),
            ("bob", "identity", bob.id),
            ("group", "group", alice.id),
        ] {
            sqlx::query("INSERT INTO role_grantz (id, subject_kind, subject_id, role, resource_kind, resource_id, granted_by, granted_at) VALUES (?1, ?2, ?3, 'admin', 'instance', 'main', 'root', 1)")
                .bind(id).bind(kind).bind(subject.to_string()).execute(&pool).await.unwrap();
        }
        for (nonce, identity_id) in [
            ("alice", Some(alice.id.to_string())),
            ("bob", Some(bob.id.to_string())),
            ("unbound", None),
        ] {
            sqlx::query("INSERT INTO webauthn_challengez (nonce, kind, challenge_json, identity_id, created_at, expires_at) VALUES (?1, 'registration', '{}', ?2, 1, 200)")
                .bind(nonce).bind(identity_id).execute(&pool).await.unwrap();
        }
        for (nonce, identity_id) in [("alice", alice.id), ("bob", bob.id)] {
            let pending = serde_json::json!({"credential": {"identity_id": identity_id}});
            sqlx::query("INSERT INTO registration_completionz (nonce, pending_json, expires_at) VALUES (?1, ?2, 200)")
                .bind(nonce).bind(pending.to_string()).execute(&pool).await.unwrap();
        }

        store.hard_delete_identity(alice.id).await.unwrap();
        assert!(store.get_identity(alice.id).await.unwrap().is_none());
        assert!(store.get_identity(bob.id).await.unwrap().is_some());
        for (query, expected) in [
            (
                "SELECT id FROM role_grantz ORDER BY id",
                vec!["bob", "group"],
            ),
            (
                "SELECT nonce FROM webauthn_challengez ORDER BY nonce",
                vec!["bob", "unbound"],
            ),
            (
                "SELECT nonce FROM registration_completionz ORDER BY nonce",
                vec!["bob"],
            ),
        ] {
            let rows: Vec<String> = sqlx::query_scalar(query).fetch_all(&pool).await.unwrap();
            assert_eq!(rows, expected);
        }

        store.upsert_identity(alice.clone()).await.unwrap();
        let inherited: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM role_grantz WHERE subject_kind = 'identity' AND subject_id = ?1",
        )
        .bind(alice.id.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(inherited, 0);
    }

    #[tokio::test]
    async fn hard_delete_rolls_back_auth_cleanup_on_failure() {
        let pool = test_pool().await;
        let store = SqliteIdentityStore::new(pool.clone());
        let alice = new_identity(Some("alice"));
        store.upsert_identity(alice.clone()).await.unwrap();
        sqlx::query("INSERT INTO role_grantz (id, subject_kind, subject_id, role, resource_kind, resource_id, granted_by, granted_at) VALUES ('alice', 'identity', ?1, 'admin', 'instance', 'main', 'root', 1)")
            .bind(alice.id.to_string()).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO webauthn_challengez (nonce, kind, challenge_json, identity_id, created_at, expires_at) VALUES ('alice', 'registration', '{}', ?1, 1, 200)")
            .bind(alice.id.to_string()).execute(&pool).await.unwrap();
        let pending = serde_json::json!({"credential": {"identity_id": alice.id}});
        sqlx::query("INSERT INTO registration_completionz (nonce, pending_json, expires_at) VALUES ('alice', ?1, 200)")
            .bind(pending.to_string()).execute(&pool).await.unwrap();
        sqlx::query("CREATE TRIGGER reject_identity_delete BEFORE DELETE ON identityz BEGIN SELECT RAISE(ABORT, 'rejected'); END")
            .execute(&pool).await.unwrap();

        assert!(store.hard_delete_identity(alice.id).await.is_err());
        assert!(store.get_identity(alice.id).await.unwrap().is_some());
        let counts: (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM role_grantz), (SELECT COUNT(*) FROM webauthn_challengez), (SELECT COUNT(*) FROM registration_completionz)",
        ).fetch_one(&pool).await.unwrap();
        assert_eq!(counts, (1, 1, 1));
    }

    #[tokio::test]
    async fn upsert_then_get_identity_round_trips() {
        let store = store().await;
        let identity = new_identity(Some("alice"));
        store.upsert_identity(identity.clone()).await.unwrap();

        let fetched = store.get_identity(identity.id).await.unwrap().unwrap();
        assert_eq!(fetched, identity);
    }

    #[tokio::test]
    async fn upsert_identity_is_idempotent() {
        let store = store().await;
        let mut identity = new_identity(Some("alice"));
        store.upsert_identity(identity.clone()).await.unwrap();

        identity.username = Some("alice2".to_string());
        store.upsert_identity(identity.clone()).await.unwrap();

        let fetched = store.get_identity(identity.id).await.unwrap().unwrap();
        assert_eq!(fetched.username.as_deref(), Some("alice2"));
    }

    #[tokio::test]
    async fn compare_and_set_rejects_stale_or_mismatched_identity_updates() {
        let store = store().await;
        let identity = new_identity(Some("alice"));
        assert!(store
            .compare_and_set_identity(None, identity.clone())
            .await
            .unwrap());
        assert!(!store
            .compare_and_set_identity(None, identity.clone())
            .await
            .unwrap());

        let mut updated = identity.clone();
        updated.metadata = Some(serde_json::json!({"retained": true}));
        store.upsert_identity(updated.clone()).await.unwrap();
        let mut stale_change = identity.clone();
        stale_change.username = Some("new-name".into());
        assert!(!store
            .compare_and_set_identity(Some(&identity), stale_change)
            .await
            .unwrap());
        assert_eq!(
            store.get_identity(identity.id).await.unwrap(),
            Some(updated.clone())
        );

        let mut wrong_time = updated.clone();
        wrong_time.created_at += 1;
        assert!(store
            .compare_and_set_identity(Some(&updated), wrong_time)
            .await
            .is_err());
        let mut wrong_id = updated.clone();
        wrong_id.id = Uuid::new_v4();
        assert!(store
            .compare_and_set_identity(Some(&updated), wrong_id)
            .await
            .is_err());
        let mut desired = updated.clone();
        desired.username = Some("new-name".into());
        assert!(store
            .compare_and_set_identity(Some(&updated), desired.clone())
            .await
            .unwrap());
        assert_eq!(
            store.get_identity(identity.id).await.unwrap(),
            Some(desired)
        );
    }

    #[tokio::test]
    async fn unique_metadata_check_rejects_other_and_deleted_identities() {
        let store = store().await;
        let mut existing = new_identity(None);
        existing.metadata = Some(serde_json::json!({"account": "a", "other": true}));
        existing.deleted_at = Some(10);
        store.upsert_identity(existing.clone()).await.unwrap();

        let mut desired = new_identity(Some("alice"));
        desired.metadata = Some(serde_json::json!({"account": "a"}));
        assert!(matches!(
            store
                .compare_and_set_with_unique_metadata(None, desired.clone(), "account")
                .await,
            Err(StoreError::Conflict(_))
        ));
        assert!(store.get_identity(desired.id).await.unwrap().is_none());
        assert_eq!(
            store.get_identity(existing.id).await.unwrap(),
            Some(existing)
        );

        desired.metadata = Some(serde_json::json!({"account": "b"}));
        assert!(store
            .compare_and_set_with_unique_metadata(None, desired.clone(), "account")
            .await
            .unwrap());
        assert!(!store
            .compare_and_set_with_unique_metadata(None, desired.clone(), "account")
            .await
            .unwrap());
        let mut invalid = desired.clone();
        invalid.metadata = Some(serde_json::json!({"account": 42}));
        assert!(matches!(
            store
                .compare_and_set_with_unique_metadata(Some(&desired), invalid, "account")
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn unique_metadata_check_serializes_competing_creations() {
        let directory = tempfile::tempdir().unwrap();
        let pool = crate::sqlite::open(directory.path()).await.unwrap();
        let first = SqliteIdentityStore::new(pool.clone());
        let second = SqliteIdentityStore::new(pool);
        let mut alice = new_identity(None);
        alice.metadata = Some(serde_json::json!({"account": "same"}));
        let mut bob = new_identity(None);
        bob.metadata = alice.metadata.clone();
        let (a, b) = tokio::join!(
            first.compare_and_set_with_unique_metadata(None, alice.clone(), "account"),
            second.compare_and_set_with_unique_metadata(None, bob.clone(), "account"),
        );
        assert!(matches!(
            (&a, &b),
            (Ok(true), Err(StoreError::Conflict(_))) | (Err(StoreError::Conflict(_)), Ok(true))
        ));
        assert_ne!(
            first.get_identity(alice.id).await.unwrap().is_some(),
            first.get_identity(bob.id).await.unwrap().is_some()
        );
    }

    #[tokio::test]
    async fn compare_and_set_waits_for_a_writer_and_detects_its_change() {
        let directory = tempfile::tempdir().unwrap();
        let pool = crate::sqlite::open(directory.path()).await.unwrap();
        let store = SqliteIdentityStore::new(pool.clone());
        let original = new_identity(Some("alice"));
        store.upsert_identity(original.clone()).await.unwrap();
        let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query("UPDATE identityz SET metadata = ?1 WHERE id = ?2")
            .bind(r#"{"new":true}"#)
            .bind(original.id.to_string())
            .execute(&mut *writer)
            .await
            .unwrap();
        let worker = SqliteIdentityStore::new(pool);
        let expected = original.clone();
        let mut desired = original.clone();
        desired.username = Some("new-name".into());
        let (started, ready) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            started.send(()).unwrap();
            worker
                .compare_and_set_identity(Some(&expected), desired)
                .await
        });
        ready.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        writer.commit().await.unwrap();
        assert!(
            !tokio::time::timeout(std::time::Duration::from_secs(5), task)
                .await
                .expect("identity update should finish after the writer commits")
                .unwrap()
                .unwrap()
        );
        let current = store.get_identity(original.id).await.unwrap().unwrap();
        assert_eq!(current.username, original.username);
        assert_eq!(current.metadata, Some(serde_json::json!({"new": true})));
    }

    #[tokio::test]
    async fn get_identity_missing_returns_none() {
        let store = store().await;
        assert!(store.get_identity(Uuid::new_v4()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn usernames_for_batches_lookups() {
        let store = store().await;
        let a = new_identity(Some("alice"));
        let b = new_identity(None);
        store.upsert_identity(a.clone()).await.unwrap();
        store.upsert_identity(b.clone()).await.unwrap();

        let result = store.usernames_for(&[a.id, b.id]).await.unwrap();
        assert_eq!(result.get(&a.id).unwrap().as_deref(), Some("alice"));
        assert_eq!(result.get(&b.id).unwrap(), &None);
    }

    #[tokio::test]
    async fn usernames_for_empty_slice_returns_empty_map() {
        let store = store().await;
        assert!(store.usernames_for(&[]).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn add_device_then_resolve_round_trips() {
        let store = store().await;
        let identity = new_identity(Some("alice"));
        store.upsert_identity(identity.clone()).await.unwrap();

        let device = DeviceNode {
            identity_id: identity.id,
            node_id: "node-a".to_string(),
            instance_name: Some("laptop".to_string()),
            created_at: 1_700_000_000,
            last_seen_at: 1_700_000_001,
            deleted_at: None,
        };
        store.add_device(device.clone()).await.unwrap();

        let resolved = store.resolve_device("node-a").await.unwrap().unwrap();
        assert_eq!(resolved, device);
    }

    #[tokio::test]
    async fn scoped_device_lifecycle_keeps_ownership_and_metadata() {
        let store = store().await;
        let owner = new_identity(Some("owner"));
        let other = new_identity(Some("other"));
        store.upsert_identity(owner.clone()).await.unwrap();
        store.upsert_identity(other.clone()).await.unwrap();
        for (identity_id, node_id) in [
            (owner.id, "first"),
            (owner.id, "second"),
            (other.id, "other"),
        ] {
            store
                .add_device(DeviceNode {
                    identity_id,
                    node_id: node_id.into(),
                    instance_name: Some("laptop".into()),
                    created_at: 10,
                    last_seen_at: 20,
                    deleted_at: None,
                })
                .await
                .unwrap();
        }

        store
            .remove_owned_device(other.id, "first", 30)
            .await
            .unwrap();
        store.restore_owned_device(other.id, "first").await.unwrap();
        store
            .hard_delete_owned_device(other.id, "first")
            .await
            .unwrap();
        assert_eq!(
            store
                .resolve_device("first")
                .await
                .unwrap()
                .unwrap()
                .deleted_at,
            None
        );

        store
            .remove_owned_device(owner.id, "first", 30)
            .await
            .unwrap();
        store.restore_owned_device(other.id, "first").await.unwrap();
        store.touch_active_device("first", 40).await.unwrap();
        let removed = store.resolve_device("first").await.unwrap().unwrap();
        assert_eq!(removed.deleted_at, Some(30));
        assert_eq!(removed.last_seen_at, 20);
        store.restore_owned_device(owner.id, "first").await.unwrap();
        let restored = store.resolve_device("first").await.unwrap().unwrap();
        assert_eq!(restored.deleted_at, None);
        assert_eq!(restored.created_at, 10);
        assert_eq!(restored.last_seen_at, 20);
        assert_eq!(restored.instance_name.as_deref(), Some("laptop"));
        store.touch_active_device("second", 45).await.unwrap();
        assert_eq!(
            store
                .resolve_device("second")
                .await
                .unwrap()
                .unwrap()
                .last_seen_at,
            45
        );

        store
            .hard_delete_owned_device(owner.id, "first")
            .await
            .unwrap();
        assert!(store.resolve_device("first").await.unwrap().is_none());
        assert_eq!(store.hard_delete_device_by_node("second").await.unwrap(), 1);
        assert_eq!(store.hard_delete_device_by_node("second").await.unwrap(), 0);
    }

    #[tokio::test]
    async fn scoped_mutations_do_not_change_a_concurrently_reassigned_device() {
        let directory = tempfile::tempdir().unwrap();
        let pool = crate::sqlite::open(directory.path()).await.unwrap();
        let store = SqliteIdentityStore::new(pool.clone());
        let owner = new_identity(Some("owner"));
        let other = new_identity(Some("other"));
        store.upsert_identity(owner.clone()).await.unwrap();
        store.upsert_identity(other.clone()).await.unwrap();

        for action in ["remove", "restore", "delete"] {
            store
                .add_device(DeviceNode {
                    identity_id: owner.id,
                    node_id: action.into(),
                    instance_name: None,
                    created_at: 1,
                    last_seen_at: 1,
                    deleted_at: None,
                })
                .await
                .unwrap();
            if action == "restore" {
                store
                    .remove_owned_device(owner.id, action, 10)
                    .await
                    .unwrap();
            }

            let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            sqlx::query("UPDATE device_nodez SET identity_id = ?1 WHERE node_id = ?2")
                .bind(other.id.to_string())
                .bind(action)
                .execute(&mut *writer)
                .await
                .unwrap();
            let worker = SqliteIdentityStore::new(pool.clone());
            let owner_id = owner.id;
            let (started, ready) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                started.send(()).unwrap();
                match action {
                    "remove" => worker.remove_owned_device(owner_id, action, 20).await,
                    "restore" => worker.restore_owned_device(owner_id, action).await,
                    "delete" => worker.hard_delete_owned_device(owner_id, action).await,
                    _ => unreachable!(),
                }
            });
            ready.await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            writer.commit().await.unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(5), task)
                .await
                .expect("scoped mutation should finish after reassignment")
                .unwrap()
                .unwrap();

            let device = store.resolve_device(action).await.unwrap().unwrap();
            assert_eq!(device.identity_id, other.id);
            assert_eq!(
                device.deleted_at,
                if action == "restore" { Some(10) } else { None }
            );
        }
    }

    #[tokio::test]
    async fn add_device_waits_for_another_writer() {
        let directory = tempfile::tempdir().unwrap();
        let pool = crate::sqlite::open(directory.path()).await.unwrap();
        let store = SqliteIdentityStore::new(pool.clone());
        let identity = new_identity(Some("alice"));
        store.upsert_identity(identity.clone()).await.unwrap();
        let mut writer = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query("UPDATE identityz SET metadata = ?1 WHERE id = ?2")
            .bind(r#"{"updated":true}"#)
            .bind(identity.id.to_string())
            .execute(&mut *writer)
            .await
            .unwrap();

        let (started, ready) = tokio::sync::oneshot::channel();
        let node = DeviceNode {
            identity_id: identity.id,
            node_id: "node-wait".to_string(),
            instance_name: None,
            created_at: 1,
            last_seen_at: 1,
            deleted_at: None,
        };
        let task = tokio::spawn(async move {
            started.send(()).unwrap();
            store.add_device(node).await
        });
        ready.await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        writer.commit().await.unwrap();

        let result = tokio::time::timeout(std::time::Duration::from_secs(5), task)
            .await
            .expect("device link should finish after the writer commits")
            .unwrap();
        assert!(result.is_ok(), "{result:?}");
    }

    #[tokio::test]
    async fn add_device_rejects_reregistration_to_a_different_identity() {
        let store = store().await;
        let a = new_identity(Some("alice"));
        let b = new_identity(Some("bob"));
        store.upsert_identity(a.clone()).await.unwrap();
        store.upsert_identity(b.clone()).await.unwrap();

        store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: "node-a".to_string(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();

        let err = store
            .add_device(DeviceNode {
                identity_id: b.id,
                node_id: "node-a".to_string(),
                instance_name: None,
                created_at: 2,
                last_seen_at: 2,
                deleted_at: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Conflict(_)));
    }

    #[tokio::test]
    async fn add_device_rejects_reregistration_even_after_soft_delete() {
        let store = store().await;
        let a = new_identity(Some("alice"));
        let b = new_identity(Some("bob"));
        store.upsert_identity(a.clone()).await.unwrap();
        store.upsert_identity(b.clone()).await.unwrap();

        store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: "node-a".to_string(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();
        store.remove_device("node-a").await.unwrap();

        // node-a is soft-deleted but still globally reserved to identity a.
        let err = store
            .add_device(DeviceNode {
                identity_id: b.id,
                node_id: "node-a".to_string(),
                instance_name: None,
                created_at: 2,
                last_seen_at: 2,
                deleted_at: None,
            })
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Conflict(_)));
    }

    #[tokio::test]
    async fn add_device_same_identity_restores_a_soft_deleted_row() {
        let store = store().await;
        let a = new_identity(Some("alice"));
        store.upsert_identity(a.clone()).await.unwrap();

        store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: "node-a".to_string(),
                instance_name: Some("laptop".to_string()),
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();
        store.remove_device("node-a").await.unwrap();
        assert!(store
            .resolve_device("node-a")
            .await
            .unwrap()
            .unwrap()
            .deleted_at
            .is_some());

        let restored = store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: "node-a".to_string(),
                instance_name: Some("laptop-renamed".to_string()),
                created_at: 1,
                last_seen_at: 5,
                deleted_at: None,
            })
            .await
            .unwrap();

        assert!(restored.deleted_at.is_none());
        assert_eq!(restored.instance_name.as_deref(), Some("laptop-renamed"));
        assert_eq!(restored.last_seen_at, 5);
    }

    #[tokio::test]
    async fn touch_device_updates_last_seen() {
        let store = store().await;
        let a = new_identity(None);
        store.upsert_identity(a.clone()).await.unwrap();
        store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: "node-a".to_string(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();

        store.touch_device("node-a", 42).await.unwrap();
        let device = store.resolve_device("node-a").await.unwrap().unwrap();
        assert_eq!(device.last_seen_at, 42);
    }

    #[tokio::test]
    async fn devices_for_identity_lists_all_devices() {
        let store = store().await;
        let a = new_identity(None);
        store.upsert_identity(a.clone()).await.unwrap();
        for node_id in ["node-a", "node-b"] {
            store
                .add_device(DeviceNode {
                    identity_id: a.id,
                    node_id: node_id.to_string(),
                    instance_name: None,
                    created_at: 1,
                    last_seen_at: 1,
                    deleted_at: None,
                })
                .await
                .unwrap();
        }

        let devices = store.devices_for_identity(a.id).await.unwrap();
        assert_eq!(devices.len(), 2);
    }

    #[tokio::test]
    async fn identities_for_batches_node_id_lookups() {
        let store = store().await;
        let a = new_identity(Some("alice"));
        store.upsert_identity(a.clone()).await.unwrap();
        store
            .add_device(DeviceNode {
                identity_id: a.id,
                node_id: "node-a".to_string(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();

        let result = store
            .identities_for(&["node-a".to_string(), "node-missing".to_string()])
            .await
            .unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result.get("node-a").unwrap().id, a.id);
    }

    #[tokio::test]
    async fn set_api_key_then_find_by_api_key_round_trips() {
        let store = store().await;
        let a = new_identity(Some("alice"));
        store.upsert_identity(a.clone()).await.unwrap();

        store
            .set_api_key(a.id, Some("secret-key".to_string()))
            .await
            .unwrap();

        let found = store.find_by_api_key("secret-key").await.unwrap().unwrap();
        assert_eq!(found.id, a.id);
    }

    #[tokio::test]
    async fn find_by_api_key_missing_returns_none() {
        let store = store().await;
        assert!(store.find_by_api_key("nope").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn set_api_key_replaces_a_prior_key_for_the_same_identity() {
        let store = store().await;
        let a = new_identity(None);
        store.upsert_identity(a.clone()).await.unwrap();

        store
            .set_api_key(a.id, Some("first-key".to_string()))
            .await
            .unwrap();
        store
            .set_api_key(a.id, Some("second-key".to_string()))
            .await
            .unwrap();

        assert!(store.find_by_api_key("first-key").await.unwrap().is_none());
        let found = store.find_by_api_key("second-key").await.unwrap().unwrap();
        assert_eq!(found.id, a.id);
    }

    #[tokio::test]
    async fn set_api_key_none_revokes_it() {
        let store = store().await;
        let a = new_identity(None);
        store.upsert_identity(a.clone()).await.unwrap();
        store
            .set_api_key(a.id, Some("secret-key".to_string()))
            .await
            .unwrap();

        store.set_api_key(a.id, None).await.unwrap();

        assert!(store.find_by_api_key("secret-key").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn set_api_key_rejects_a_key_already_issued_elsewhere() {
        let store = store().await;
        let a = new_identity(None);
        let b = new_identity(None);
        store.upsert_identity(a.clone()).await.unwrap();
        store.upsert_identity(b.clone()).await.unwrap();

        store
            .set_api_key(a.id, Some("shared-key".to_string()))
            .await
            .unwrap();

        let err = store
            .set_api_key(b.id, Some("shared-key".to_string()))
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Conflict(_)));
    }
}
