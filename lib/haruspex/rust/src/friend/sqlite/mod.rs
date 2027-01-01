//! sqlite-backed `FriendStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::store::ensure_supported;
use super::{FriendDirection, FriendEdge, FriendStatus, FriendStore, FRIEND_EDGE_V};
use crate::error::StoreError;
use crate::identity::foundation::IrohTransport;
use crate::identity::{IrohNodeId, PeerKey, PeerKeyStatus};
use crate::record::{Ext, Extra};
use crate::social::{valid_tag_list, ContactProfile};

pub struct SqliteFriendStore {
    pool: SqlitePool,
}

impl SqliteFriendStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

#[derive(sqlx::FromRow)]
struct FriendRow {
    record_id: String,
    peer_key: Option<String>,
    peer_key_status: String,
    iroh_node_id: Option<String>,
    status: String,
    direction: String,
    alias: Option<String>,
    tags: String,
    card: Option<String>,
    last_seen_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
    rev: i64,
    deleted_at: Option<i64>,
    v: i64,
    ext: String,
    extra: String,
}

macro_rules! columns {
    () => {
        "record_id, peer_key, peer_key_status, iroh_node_id, status, direction, alias, tags, card, last_seen_at, created_at, updated_at, rev, deleted_at, v, ext, extra"
    };
}

fn checked_version(record_id: &str, raw: i64) -> Result<u32, StoreError> {
    let version = u32::try_from(raw.max(0))
        .map_err(|_| StoreError::Conflict(format!("invalid friend record version: {raw}")))?;
    if raw < 0 {
        return Ok(FRIEND_EDGE_V);
    }
    ensure_supported(record_id, version)?;
    Ok(version)
}

impl TryFrom<FriendRow> for FriendEdge {
    type Error = StoreError;

    fn try_from(row: FriendRow) -> Result<Self, Self::Error> {
        let v = checked_version(&row.record_id, row.v)?;
        let peer_key = match row.peer_key.as_deref() {
            Some(text) => Some(PeerKey::parse(text).map_err(|error| {
                StoreError::Conflict(format!("invalid persisted peer key: {error}"))
            })?),
            None => None,
        };
        let peer_key_status = match row.peer_key_status.as_str() {
            "resolved" if peer_key.is_some() => PeerKeyStatus::Resolved,
            "unresolved" if peer_key.is_none() => PeerKeyStatus::Unresolved,
            "resolved" => {
                return Err(StoreError::Conflict(
                    "resolved peer key status has no peer key".to_string(),
                ));
            }
            "unresolved" => {
                return Err(StoreError::Conflict(
                    "unresolved peer key status has a peer key".to_string(),
                ));
            }
            value => {
                return Err(StoreError::Conflict(format!(
                    "invalid friend peer key status: {value}"
                )));
            }
        };
        let iroh_node_id = row.iroh_node_id.map(|node_id| IrohNodeId {
            transport: IrohTransport::Iroh,
            node_id,
        });
        let ext = serde_json::from_str::<Ext>(&row.ext).map_err(|error| {
            StoreError::Conflict(format!("invalid persisted friend ext: {error}"))
        })?;
        if ext.was_dropped() {
            return Err(StoreError::Conflict(
                "persisted friend ext was dropped by record validation".to_string(),
            ));
        }
        let extra = serde_json::from_str::<Extra>(&row.extra).map_err(|error| {
            StoreError::Conflict(format!("invalid persisted friend extra: {error}"))
        })?;
        if extra.was_dropped() {
            return Err(StoreError::Conflict(
                "persisted friend extra was dropped by record validation".to_string(),
            ));
        }
        let tags = serde_json::from_str::<Vec<String>>(&row.tags)
            .ok()
            .filter(|tags| valid_tag_list(tags))
            .ok_or_else(|| StoreError::Conflict("invalid persisted friend tags".to_string()))?;
        let card = row
            .card
            .as_deref()
            .map(serde_json::from_str::<ContactProfile>)
            .transpose()
            .map_err(|error| {
                StoreError::Conflict(format!("invalid persisted friend card: {error}"))
            })?;
        Ok(FriendEdge {
            record_id: row.record_id,
            peer_key,
            peer_key_status,
            iroh_node_id,
            status: FriendStatus::parse(&row.status).ok_or_else(|| {
                StoreError::Conflict(format!("invalid friend status: {}", row.status))
            })?,
            direction: FriendDirection::parse(&row.direction).ok_or_else(|| {
                StoreError::Conflict(format!("invalid friend direction: {}", row.direction))
            })?,
            alias: row.alias,
            tags,
            card,
            last_seen_at: row.last_seen_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            rev: u64::try_from(row.rev).unwrap_or(0),
            deleted_at: row.deleted_at,
            v,
            hlc: String::new(),
            origin: None,
            ext,
            extra,
        })
    }
}

#[async_trait]
impl FriendStore for SqliteFriendStore {
    async fn upsert_edge(&self, edge: FriendEdge) -> Result<FriendEdge, StoreError> {
        ensure_supported(&edge.record_id, edge.v)?;
        let status = edge.status.as_str();
        let direction = edge.direction.as_str();
        if !edge.ext.is_valid() {
            return Err(StoreError::Conflict(
                "friend ext was dropped or exceeds record limits".to_string(),
            ));
        }
        if edge.extra.was_dropped() {
            return Err(StoreError::Conflict(
                "friend extra was dropped by record validation".to_string(),
            ));
        }
        let peer_key = match &edge.peer_key {
            Some(peer_key) => Some(peer_key.canonical_text().map_err(|error| {
                StoreError::Conflict(format!("invalid friend peer key: {error}"))
            })?),
            None => None,
        };
        let peer_key_status = match edge.peer_key_status {
            PeerKeyStatus::Resolved => "resolved",
            PeerKeyStatus::Unresolved => "unresolved",
        };
        let iroh_node_id = edge
            .iroh_node_id
            .as_ref()
            .map(|node_id| node_id.node_id.as_str());
        let ext = serde_json::to_string(&edge.ext)
            .map_err(|error| StoreError::Conflict(format!("invalid friend ext: {error}")))?;
        let extra = serde_json::to_string(&edge.extra)
            .map_err(|error| StoreError::Conflict(format!("invalid friend extra: {error}")))?;
        if serde_json::from_str::<Extra>(&extra)
            .map(|extra| extra.was_dropped())
            .unwrap_or(true)
        {
            return Err(StoreError::Conflict(
                "friend extra exceeds record limits".to_string(),
            ));
        }

        let tags = if valid_tag_list(&edge.tags) {
            serde_json::to_string(&edge.tags)
                .map_err(|error| StoreError::Conflict(format!("invalid friend tags: {error}")))?
        } else {
            return Err(StoreError::Conflict("invalid friend tags".to_string()));
        };
        let card = edge
            .card
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|error| StoreError::Conflict(format!("invalid friend card: {error}")))?;

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(version) = sqlx::query_scalar("SELECT v FROM friendz WHERE record_id = ?1")
            .bind(&edge.record_id)
            .fetch_optional(&mut *tx)
            .await?
        {
            checked_version(&edge.record_id, version)?;
        }
        let row = sqlx::query_as::<_, FriendRow>(concat!(
            "INSERT INTO friendz (",
            columns!(),
            ") VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17) ",
            r#"
            ON CONFLICT(record_id) DO UPDATE SET
                peer_key = excluded.peer_key,
                peer_key_status = excluded.peer_key_status,
                iroh_node_id = excluded.iroh_node_id,
                status = excluded.status,
                direction = excluded.direction,
                alias = excluded.alias,
                tags = excluded.tags,
                card = excluded.card,
                last_seen_at = excluded.last_seen_at,
                updated_at = excluded.updated_at,
                rev = excluded.rev,
                deleted_at = excluded.deleted_at,
                v = excluded.v,
                ext = excluded.ext,
                extra = excluded.extra
            RETURNING "#,
            columns!()
        ))
        .bind(&edge.record_id)
        .bind(peer_key)
        .bind(peer_key_status)
        .bind(iroh_node_id)
        .bind(status)
        .bind(direction)
        .bind(&edge.alias)
        .bind(tags)
        .bind(card)
        .bind(edge.last_seen_at)
        .bind(edge.created_at)
        .bind(edge.updated_at)
        .bind(i64::try_from(edge.rev).unwrap_or(i64::MAX))
        .bind(edge.deleted_at)
        .bind(i64::from(edge.v))
        .bind(ext)
        .bind(extra)
        .fetch_one(&mut *tx)
        .await
        .map_err(friend_upsert_error)?;

        let edge = row.try_into()?;
        tx.commit().await?;
        Ok(edge)
    }

    async fn get_edge(&self, query: &str) -> Result<Option<FriendEdge>, StoreError> {
        let row: Option<FriendRow> = sqlx::query_as(concat!(
            "SELECT ",
            columns!(),
            r#"
            FROM friendz
            WHERE record_id = ?1 OR iroh_node_id = ?1
            ORDER BY CASE WHEN record_id = ?1 THEN 0 ELSE 1 END
            LIMIT 1
            "#
        ))
        .bind(query)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn list_edges(
        &self,
        status: Option<FriendStatus>,
    ) -> Result<Vec<FriendEdge>, StoreError> {
        let rows: Vec<FriendRow> = match status {
            Some(status) => {
                let status = status.as_str();
                sqlx::query_as(concat!(
                    "SELECT ",
                    columns!(),
                    r#"
                    FROM friendz WHERE status = ?1
                    ORDER BY updated_at DESC
                    "#
                ))
                .bind(status)
                .fetch_all(&self.pool)
                .await?
            }
            None => {
                sqlx::query_as(concat!(
                    "SELECT ",
                    columns!(),
                    r#"
                    FROM friendz
                    ORDER BY updated_at DESC
                    "#
                ))
                .fetch_all(&self.pool)
                .await?
            }
        };

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn remove_edge(&self, query: &str) -> Result<(), StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row: Option<(String, i64)> = sqlx::query_as(
            r#"
            SELECT record_id, v FROM friendz
            WHERE record_id = ?1 OR iroh_node_id = ?1
            ORDER BY CASE WHEN record_id = ?1 THEN 0 ELSE 1 END
            LIMIT 1
            "#,
        )
        .bind(query)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((id, version)) = row {
            checked_version(&id, version)?;
            sqlx::query("DELETE FROM friendz WHERE record_id = ?1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

fn friend_upsert_error(error: sqlx::Error) -> StoreError {
    if let Some(database_error) = error.as_database_error() {
        let code = database_error.code();
        if code.as_deref() == Some("2067")
            || database_error
                .message()
                .contains("UNIQUE constraint failed")
        {
            return StoreError::Conflict("friend key collision".to_string());
        }
    }
    StoreError::Database(error)
}

#[cfg(test)]
mod tests;
