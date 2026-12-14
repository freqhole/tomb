//! pending remote operations on an existing host-managed `remotez` table.

use sqlx::SqlitePool;
use thiserror::Error;
use time::OffsetDateTime;
use uuid::Uuid;

use super::{
    CreatePendingRemoteRequest, PendingRemote, PendingRemoteStage, UpsertPendingRemoteRequest,
};

#[derive(Debug, Error)]
pub enum PendingRemoteError {
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("validation error: id - {0}")]
    InvalidId(&'static str),
}

#[derive(Debug, sqlx::FromRow)]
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
    fn from(row: PendingRemoteRow) -> Self {
        Self {
            id: row.id,
            peer_addr: row.peer_addr,
            transport: row.transport,
            stage: PendingRemoteStage::from(row.stage),
            created_at: row.created_at,
            updated_at: row.updated_at,
            server_name: row.server_name,
            server_description: row.server_description,
            server_version: row.server_version,
            server_image_data: row.server_image_data,
            server_image_type: row.server_image_type,
            knock_username: row.knock_username,
            knock_message: row.knock_message,
            error_message: row.error_message,
        }
    }
}

/// operates on the host's existing `remotez` table, not haruspex's identity database.
pub struct SqlitePendingRemoteStore {
    pool: SqlitePool,
}

impl SqlitePendingRemoteStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    pub async fn list(&self) -> Result<Vec<PendingRemote>, PendingRemoteError> {
        let rows = sqlx::query_as::<_, PendingRemoteRow>(
            r#"SELECT
                remote_id AS id, peer_addr, transport, pending_stage AS stage, created_at, updated_at,
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END AS server_name,
                description AS server_description, version AS server_version,
                server_image_data, server_image_type, knock_username, knock_message, error_message
            FROM remotez WHERE pending_stage IS NOT NULL ORDER BY updated_at DESC"#,
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(Into::into).collect())
    }

    pub async fn get(&self, id: &str) -> Result<Option<PendingRemote>, PendingRemoteError> {
        let row = sqlx::query_as::<_, PendingRemoteRow>(
            r#"SELECT
                remote_id AS id, peer_addr, transport, pending_stage AS stage, created_at, updated_at,
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END AS server_name,
                description AS server_description, version AS server_version,
                server_image_data, server_image_type, knock_username, knock_message, error_message
            FROM remotez WHERE remote_id = ?1 AND pending_stage IS NOT NULL"#,
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(Into::into))
    }

    /// when multiple pending rows share an address, returns one of them.
    pub async fn get_by_peer_addr(
        &self,
        peer_addr: &str,
    ) -> Result<Option<PendingRemote>, PendingRemoteError> {
        let row = sqlx::query_as::<_, PendingRemoteRow>(
            r#"SELECT
                remote_id AS id, peer_addr, transport, pending_stage AS stage, created_at, updated_at,
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END AS server_name,
                description AS server_description, version AS server_version,
                server_image_data, server_image_type, knock_username, knock_message, error_message
            FROM remotez WHERE peer_addr = ?1 AND pending_stage IS NOT NULL"#,
        )
        .bind(peer_addr)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(Into::into))
    }

    pub async fn create(
        &self,
        request: &CreatePendingRemoteRequest,
    ) -> Result<PendingRemote, PendingRemoteError> {
        self.create_with_id(&Uuid::new_v4().to_string(), request)
            .await
    }

    /// retrying an ID returns the existing pending row without changing it.
    pub async fn create_with_id(
        &self,
        id: &str,
        request: &CreatePendingRemoteRequest,
    ) -> Result<PendingRemote, PendingRemoteError> {
        if id.is_empty() {
            return Err(PendingRemoteError::InvalidId(
                "pending remote id must not be empty",
            ));
        }
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let metadata = request
            .server_name
            .is_none()
            .then_some(r#"{"pending_server_name_missing":true}"#);
        let row = sqlx::query_as::<_, PendingRemoteRow>(
            r#"INSERT INTO remotez (
                remote_id, peer_addr, transport, pending_stage, created_at, updated_at,
                name, description, version, server_image_data, server_image_type,
                knock_username, knock_message, error_message, metadata
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
            ON CONFLICT (remote_id) DO NOTHING RETURNING
                remote_id AS id, peer_addr, transport, pending_stage AS stage, created_at, updated_at,
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END AS server_name,
                description AS server_description, version AS server_version,
                server_image_data, server_image_type, knock_username, knock_message, error_message"#,
        )
        .bind(id)
        .bind(&request.peer_addr)
        .bind(&request.transport)
        .bind(request.stage.as_str())
        .bind(now)
        .bind(request.server_name.as_deref().unwrap_or(""))
        .bind(&request.server_description)
        .bind(&request.server_version)
        .bind(&request.server_image_data)
        .bind(&request.server_image_type)
        .bind(&request.knock_username)
        .bind(&request.knock_message)
        .bind(&request.error_message)
        .bind(metadata)
        .fetch_optional(&self.pool)
        .await?;
        match row {
            Some(row) => Ok(row.into()),
            None => self.get(id).await?.ok_or(PendingRemoteError::InvalidId(
                "pending remote id is unavailable or belongs to an established remote",
            )),
        }
    }

    pub async fn update(
        &self,
        id: &str,
        request: &UpsertPendingRemoteRequest,
    ) -> Result<Option<PendingRemote>, PendingRemoteError> {
        let row = sqlx::query_as::<_, PendingRemoteRow>(
            r#"UPDATE remotez SET
                peer_addr = COALESCE(?2, peer_addr), transport = COALESCE(?3, transport),
                pending_stage = COALESCE(?4, pending_stage), updated_at = ?5,
                name = COALESCE(?6, name), description = COALESCE(?7, description),
                version = COALESCE(?8, version), server_image_data = COALESCE(?9, server_image_data),
                server_image_type = COALESCE(?10, server_image_type),
                knock_username = COALESCE(?11, knock_username), knock_message = COALESCE(?12, knock_message),
                error_message = COALESCE(?13, error_message),
                metadata = CASE WHEN ?6 IS NOT NULL AND json_valid(metadata)
                    THEN json_remove(metadata, '$.pending_server_name_missing') ELSE metadata END
            WHERE remote_id = ?1 AND pending_stage IS NOT NULL RETURNING
                remote_id AS id, peer_addr, transport, pending_stage AS stage, created_at, updated_at,
                CASE WHEN json_valid(metadata) THEN
                    CASE WHEN json_extract(metadata, '$.pending_server_name_missing') = 1
                         THEN NULL ELSE name END
                    ELSE name END AS server_name,
                description AS server_description, version AS server_version,
                server_image_data, server_image_type, knock_username, knock_message, error_message"#,
        )
        .bind(id)
        .bind(&request.peer_addr)
        .bind(&request.transport)
        .bind(request.stage.map(|stage| stage.as_str()))
        .bind(OffsetDateTime::now_utc().unix_timestamp())
        .bind(&request.server_name)
        .bind(&request.server_description)
        .bind(&request.server_version)
        .bind(&request.server_image_data)
        .bind(&request.server_image_type)
        .bind(&request.knock_username)
        .bind(&request.knock_message)
        .bind(&request.error_message)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(Into::into))
    }

    pub async fn remove(&self, id: &str) -> Result<bool, PendingRemoteError> {
        let result =
            sqlx::query("DELETE FROM remotez WHERE remote_id = ?1 AND pending_stage IS NOT NULL")
                .bind(id)
                .execute(&self.pool)
                .await?;
        Ok(result.rows_affected() > 0)
    }

    pub async fn remove_by_peer_addr(&self, peer_addr: &str) -> Result<bool, PendingRemoteError> {
        let result =
            sqlx::query("DELETE FROM remotez WHERE peer_addr = ?1 AND pending_stage IS NOT NULL")
                .bind(peer_addr)
                .execute(&self.pool)
                .await?;
        Ok(result.rows_affected() > 0)
    }
}
