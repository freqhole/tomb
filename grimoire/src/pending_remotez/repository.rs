//! pending-remote registry repository
//!
//! operates on the *same* `remotez` table established remotes use,
//! filtered to `pending_stage IS NOT NULL` - see this module's mod.rs doc
//! comment for why there's no separate table.

use crate::database;
use crate::error::{GrimoireError, GrimoireResult};
use crate::pending_remotez::models::{
    CreatePendingRemoteRequest, PendingRemote, PendingRemoteStage, UpsertPendingRemoteRequest,
};

use sqlx::SqlitePool;
use time::OffsetDateTime;
use uuid::Uuid;

/// raw row shape - only the columns relevant to a pending remote, aliased
/// to their `PendingRemote`-facing names where the underlying remotez
/// column is named differently (name -> server_name, etc).
#[derive(Debug)]
struct PendingRemoteRow {
    id: String,
    peer_addr: String,
    transport: String,
    stage: String,
    created_at: i64,
    updated_at: i64,
    server_name: Option<String>,
    server_description: Option<String>,
    server_version: Option<String>,
    server_image_data: Option<String>,
    server_image_type: Option<String>,
    knock_username: Option<String>,
    knock_message: Option<String>,
    error_message: Option<String>,
}

impl From<PendingRemoteRow> for PendingRemote {
    fn from(r: PendingRemoteRow) -> Self {
        PendingRemote {
            id: r.id,
            peer_addr: r.peer_addr,
            transport: r.transport,
            stage: PendingRemoteStage::from(r.stage),
            created_at: r.created_at,
            updated_at: r.updated_at,
            server_name: r.server_name,
            server_description: r.server_description,
            server_version: r.server_version,
            server_image_data: r.server_image_data,
            server_image_type: r.server_image_type,
            knock_username: r.knock_username,
            knock_message: r.knock_message,
            error_message: r.error_message,
        }
    }
}

#[derive(Debug, Default)]
pub struct PendingRemoteRepository;

#[cfg(test)]
mod tests {
    use super::*;

    async fn pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::raw_sql(include_str!("../../../migrations/021_remotez.sql"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::raw_sql(include_str!("../../../migrations/097_pending_remotez.sql"))
            .execute(&pool)
            .await
            .unwrap();
        pool
    }

    fn request(name: Option<&str>) -> CreatePendingRemoteRequest {
        CreatePendingRemoteRequest {
            peer_addr: "same-peer".into(),
            transport: "app".into(),
            stage: PendingRemoteStage::Testing,
            server_name: name.map(str::to_owned),
            server_description: None,
            server_version: None,
            server_image_data: None,
            server_image_type: None,
            knock_username: None,
            knock_message: None,
            error_message: None,
        }
    }

    #[tokio::test]
    async fn import_retry_preserves_existing_rows_and_same_address_records() {
        let pool = pool().await;
        let first = PendingRemoteRepository::create_with_id_in(&pool, "first", &request(None))
            .await
            .unwrap();
        assert_eq!(first.server_name, None);
        sqlx::raw_sql(
            "CREATE TRIGGER reject_update BEFORE UPDATE ON remotez \
                 BEGIN SELECT RAISE(FAIL, 'unexpected update'); END;",
        )
        .execute(&pool)
        .await
        .unwrap();
        let retry =
            PendingRemoteRepository::create_with_id_in(&pool, "first", &request(Some("changed")))
                .await
                .unwrap();
        assert_eq!(retry.server_name, None);
        let second =
            PendingRemoteRepository::create_with_id_in(&pool, "second", &request(Some("")))
                .await
                .unwrap();
        assert_eq!(second.server_name.as_deref(), Some(""));
        assert_eq!(
            PendingRemoteRepository::get_in(&pool, "second")
                .await
                .unwrap()
                .unwrap()
                .server_name
                .as_deref(),
            Some("")
        );
    }

    #[tokio::test]
    async fn pending_names_and_metadata_survive_updates() {
        let pool = pool().await;
        PendingRemoteRepository::create_with_id_in(&pool, "pending", &request(None))
            .await
            .unwrap();
        let updated = PendingRemoteRepository::update_in(
            &pool,
            "pending",
            &UpsertPendingRemoteRequest {
                server_name: Some("named".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(updated.server_name.as_deref(), Some("named"));
        sqlx::query("UPDATE remotez SET metadata = 'not json' WHERE remote_id = ?")
            .bind("pending")
            .execute(&pool)
            .await
            .unwrap();
        let updated = PendingRemoteRepository::update_in(
            &pool,
            "pending",
            &UpsertPendingRemoteRequest {
                server_name: Some("renamed".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(updated.server_name.as_deref(), Some("renamed"));
        assert_eq!(
            PendingRemoteRepository::get_in(&pool, "pending")
                .await
                .unwrap()
                .unwrap()
                .server_name
                .as_deref(),
            Some("renamed")
        );
    }

    #[tokio::test]
    async fn import_rejects_established_id_collision() {
        let pool = pool().await;
        sqlx::query("INSERT INTO remotez (remote_id, name, transport) VALUES (?, ?, ?)")
            .bind("existing")
            .bind("established")
            .bind("app")
            .execute(&pool)
            .await
            .unwrap();
        assert!(
            PendingRemoteRepository::create_with_id_in(&pool, "existing", &request(None))
                .await
                .is_err()
        );
        let name: String = sqlx::query_scalar("SELECT name FROM remotez WHERE remote_id = ?")
            .bind("existing")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(name, "established");
    }
}

impl PendingRemoteRepository {
    pub fn new() -> Self {
        Self
    }

    /// list all pending remotes, ordered by `updated_at` descending
    pub async fn list(&self) -> GrimoireResult<Vec<PendingRemote>> {
        let pool = database::connect().await?;

        let rows = sqlx::query_as!(
            PendingRemoteRow,
            r#"
            SELECT
                remote_id as "id!",
                peer_addr as "peer_addr!",
                transport as "transport!",
                pending_stage as "stage!",
                created_at as "created_at!",
                updated_at as "updated_at!",
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END as "server_name?: String",
                description as server_description,
                version as server_version,
                server_image_data,
                server_image_type,
                knock_username,
                knock_message,
                error_message
            FROM remotez
            WHERE pending_stage IS NOT NULL
            ORDER BY updated_at DESC
            "#
        )
        .fetch_all(&pool)
        .await?;

        Ok(rows.into_iter().map(PendingRemote::from).collect())
    }

    /// fetch a single pending remote by id (the underlying `remote_id`)
    pub async fn get(&self, id: &str) -> GrimoireResult<Option<PendingRemote>> {
        let pool = database::connect().await?;
        Self::get_in(&pool, id).await
    }

    async fn get_in(pool: &SqlitePool, id: &str) -> GrimoireResult<Option<PendingRemote>> {
        let row = sqlx::query_as!(
            PendingRemoteRow,
            r#"
            SELECT
                remote_id as "id!",
                peer_addr as "peer_addr!",
                transport as "transport!",
                pending_stage as "stage!",
                created_at as "created_at!",
                updated_at as "updated_at!",
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END as "server_name?: String",
                description as server_description,
                version as server_version,
                server_image_data,
                server_image_type,
                knock_username,
                knock_message,
                error_message
            FROM remotez
            WHERE remote_id = ?1 AND pending_stage IS NOT NULL
            "#,
            id
        )
        .fetch_optional(pool)
        .await?;

        Ok(row.map(PendingRemote::from))
    }

    /// fetch a single pending remote by peer_addr - more than one pending
    /// row can share a peer_addr (the relaxed partial unique index only
    /// applies to established remotes, see migration 097), so this
    /// returns whichever row sqlite happens to pick first, same
    /// nondeterminism the old separate-table/IDB designs both had.
    pub async fn get_by_peer_addr(&self, peer_addr: &str) -> GrimoireResult<Option<PendingRemote>> {
        let pool = database::connect().await?;

        let row = sqlx::query_as!(
            PendingRemoteRow,
            r#"
            SELECT
                remote_id as "id!",
                peer_addr as "peer_addr!",
                transport as "transport!",
                pending_stage as "stage!",
                created_at as "created_at!",
                updated_at as "updated_at!",
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END as "server_name?: String",
                description as server_description,
                version as server_version,
                server_image_data,
                server_image_type,
                knock_username,
                knock_message,
                error_message
            FROM remotez
            WHERE peer_addr = ?1 AND pending_stage IS NOT NULL
            "#,
            peer_addr
        )
        .fetch_optional(&pool)
        .await?;

        Ok(row.map(PendingRemote::from))
    }

    /// create a new pending remote with a fresh server-generated id.
    pub async fn create(&self, req: &CreatePendingRemoteRequest) -> GrimoireResult<PendingRemote> {
        let pool = database::connect().await?;
        Self::create_with_id_in(&pool, &Uuid::new_v4().to_string(), req).await
    }

    /// create once for an ID, without overwriting an existing pending remote.
    pub async fn create_with_id(
        &self,
        id: &str,
        req: &CreatePendingRemoteRequest,
    ) -> GrimoireResult<PendingRemote> {
        let pool = database::connect().await?;
        Self::create_with_id_in(&pool, id, req).await
    }

    async fn create_with_id_in(
        pool: &SqlitePool,
        id: &str,
        req: &CreatePendingRemoteRequest,
    ) -> GrimoireResult<PendingRemote> {
        if id.is_empty() {
            return Err(GrimoireError::Validation {
                field: "id".into(),
                message: "pending remote id must not be empty".into(),
            });
        }
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let stage = req.stage.as_str();
        let name = req.server_name.as_deref().unwrap_or("");
        let metadata = req
            .server_name
            .is_none()
            .then_some(r#"{"pending_server_name_missing":true}"#);

        let row = sqlx::query_as!(
            PendingRemoteRow,
            r#"
            INSERT INTO remotez (
                remote_id, peer_addr, transport, pending_stage, created_at, updated_at,
                name, description, version,
                server_image_data, server_image_type,
                knock_username, knock_message, error_message, metadata
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
            ON CONFLICT (remote_id) DO NOTHING
            RETURNING
                remote_id as "id!",
                peer_addr as "peer_addr!",
                transport as "transport!",
                pending_stage as "stage!",
                created_at as "created_at!",
                updated_at as "updated_at!",
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END as "server_name?: String",
                description as server_description,
                version as server_version,
                server_image_data,
                server_image_type,
                knock_username,
                knock_message,
                error_message
            "#,
            id,
            req.peer_addr,
            req.transport,
            stage,
            now,
            name,
            req.server_description,
            req.server_version,
            req.server_image_data,
            req.server_image_type,
            req.knock_username,
            req.knock_message,
            req.error_message,
            metadata,
        )
        .fetch_optional(pool)
        .await?;

        if let Some(row) = row {
            return Ok(PendingRemote::from(row));
        }
        Self::get_in(pool, id)
            .await?
            .ok_or_else(|| GrimoireError::Validation {
                field: "id".into(),
                message: "pending remote id is unavailable or belongs to an established remote"
                    .into(),
            })
    }

    /// update a pending remote. only supplied fields are changed (`None`
    /// leaves the existing value untouched, same COALESCE convention as
    /// `remotez::repository::RemoteRepository::upsert`); `updated_at` is
    /// always bumped to now. returns `None` if no *pending* row with this
    /// id exists (an established remote's row is never touched by this
    /// path, even if the id happened to collide).
    pub async fn update(
        &self,
        id: &str,
        req: &UpsertPendingRemoteRequest,
    ) -> GrimoireResult<Option<PendingRemote>> {
        let pool = database::connect().await?;
        Self::update_in(&pool, id, req).await
    }

    async fn update_in(
        pool: &SqlitePool,
        id: &str,
        req: &UpsertPendingRemoteRequest,
    ) -> GrimoireResult<Option<PendingRemote>> {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let stage = req.stage.map(|s| s.as_str());

        let row = sqlx::query_as!(
            PendingRemoteRow,
            r#"
            UPDATE remotez SET
                peer_addr = COALESCE(?2, peer_addr),
                transport = COALESCE(?3, transport),
                pending_stage = COALESCE(?4, pending_stage),
                updated_at = ?5,
                name = COALESCE(?6, name),
                description = COALESCE(?7, description),
                version = COALESCE(?8, version),
                server_image_data = COALESCE(?9, server_image_data),
                server_image_type = COALESCE(?10, server_image_type),
                knock_username = COALESCE(?11, knock_username),
                knock_message = COALESCE(?12, knock_message),
                error_message = COALESCE(?13, error_message),
                metadata = CASE WHEN ?6 IS NOT NULL AND json_valid(metadata)
                    THEN json_remove(metadata, '$.pending_server_name_missing')
                    ELSE metadata END
            WHERE remote_id = ?1 AND pending_stage IS NOT NULL
            RETURNING
                remote_id as "id!",
                peer_addr as "peer_addr!",
                transport as "transport!",
                pending_stage as "stage!",
                created_at as "created_at!",
                updated_at as "updated_at!",
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END as "server_name?: String",
                description as server_description,
                version as server_version,
                server_image_data,
                server_image_type,
                knock_username,
                knock_message,
                error_message
            "#,
            id,
            req.peer_addr,
            req.transport,
            stage,
            now,
            req.server_name,
            req.server_description,
            req.server_version,
            req.server_image_data,
            req.server_image_type,
            req.knock_username,
            req.knock_message,
            req.error_message,
        )
        .fetch_optional(pool)
        .await?;

        Ok(row.map(PendingRemote::from))
    }

    /// delete a pending remote by id. returns true if a row was removed.
    /// only ever matches a row with `pending_stage IS NOT NULL` - an
    /// established remote can never be deleted through this path.
    pub async fn remove(&self, id: &str) -> GrimoireResult<bool> {
        let pool = database::connect().await?;

        let result = sqlx::query!(
            r#"DELETE FROM remotez WHERE remote_id = ?1 AND pending_stage IS NOT NULL"#,
            id
        )
        .execute(&pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }

    /// delete every pending remote matching peer_addr (there's normally
    /// only one, but the relaxed partial unique index technically allows
    /// more - see `get_by_peer_addr`'s doc comment).
    pub async fn remove_by_peer_addr(&self, peer_addr: &str) -> GrimoireResult<bool> {
        let pool = database::connect().await?;

        let result = sqlx::query!(
            r#"DELETE FROM remotez WHERE peer_addr = ?1 AND pending_stage IS NOT NULL"#,
            peer_addr
        )
        .execute(&pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }
}
