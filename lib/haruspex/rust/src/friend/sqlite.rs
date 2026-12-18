//! sqlite-backed `FriendStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;

use super::{FriendDirection, FriendEdge, FriendStatus, FriendStore, FRIEND_EDGE_V};
use crate::error::StoreError;
use crate::record::{Ext, Extra};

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
    node_id: String,
    status: String,
    direction: String,
    alias: Option<String>,
    group_name: Option<String>,
    created_at: i64,
    updated_at: i64,
    rev: i64,
    deleted_at: Option<i64>,
    v: i64,
    ext: String,
    extra: String,
}

impl TryFrom<FriendRow> for FriendEdge {
    type Error = StoreError;

    fn try_from(row: FriendRow) -> Result<Self, Self::Error> {
        let ext = serde_json::from_str::<Ext>(&row.ext).unwrap_or_default();
        let extra = serde_json::from_str::<Extra>(&row.extra).unwrap_or_default();
        Ok(FriendEdge {
            node_id: row.node_id,
            status: FriendStatus::parse(&row.status).ok_or_else(|| {
                StoreError::Conflict(format!("invalid friend status: {}", row.status))
            })?,
            direction: FriendDirection::parse(&row.direction).ok_or_else(|| {
                StoreError::Conflict(format!("invalid friend direction: {}", row.direction))
            })?,
            alias: row.alias,
            group_name: row.group_name,
            created_at: row.created_at,
            updated_at: row.updated_at,
            rev: u64::try_from(row.rev).unwrap_or_default(),
            deleted_at: row.deleted_at,
            v: u32::try_from(row.v).unwrap_or(FRIEND_EDGE_V),
            ext,
            extra,
        })
    }
}

#[async_trait]
impl FriendStore for SqliteFriendStore {
    async fn upsert_edge(&self, edge: FriendEdge) -> Result<FriendEdge, StoreError> {
        let status = edge.status.as_str();
        let direction = edge.direction.as_str();
        let ext = serde_json::to_string(&edge.ext)
            .map_err(|error| StoreError::Conflict(format!("invalid friend ext: {error}")))?;
        let extra = serde_json::to_string(&edge.extra)
            .map_err(|error| StoreError::Conflict(format!("invalid friend extra: {error}")))?;

        let row: FriendRow = sqlx::query_as(
            r#"
            INSERT INTO friendz
                (node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT(node_id) DO UPDATE SET
                status = excluded.status,
                direction = excluded.direction,
                alias = excluded.alias,
                group_name = excluded.group_name,
                updated_at = excluded.updated_at,
                rev = excluded.rev,
                deleted_at = excluded.deleted_at,
                v = excluded.v,
                ext = excluded.ext,
                extra = excluded.extra
            RETURNING node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra
            "#,
        )
        .bind(&edge.node_id)
        .bind(status)
        .bind(direction)
        .bind(&edge.alias)
        .bind(&edge.group_name)
        .bind(edge.created_at)
        .bind(edge.updated_at)
        .bind(i64::try_from(edge.rev).unwrap_or(i64::MAX))
        .bind(edge.deleted_at)
        .bind(i64::from(edge.v))
        .bind(ext)
        .bind(extra)
        .fetch_one(&self.pool)
        .await?;

        row.try_into()
    }

    async fn get_edge(&self, node_id: &str) -> Result<Option<FriendEdge>, StoreError> {
        let row: Option<FriendRow> = sqlx::query_as(
            r#"
            SELECT node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra
            FROM friendz WHERE node_id = ?1
            "#,
        )
        .bind(node_id)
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
                sqlx::query_as(
                    r#"
                    SELECT node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra
                    FROM friendz WHERE status = ?1
                    ORDER BY updated_at DESC
                    "#,
                )
                .bind(status)
                .fetch_all(&self.pool)
                .await?
            }
            None => {
                sqlx::query_as(
                    r#"
                    SELECT node_id, status, direction, alias, group_name, created_at, updated_at, rev, deleted_at, v, ext, extra
                    FROM friendz
                    ORDER BY updated_at DESC
                    "#,
                )
                .fetch_all(&self.pool)
                .await?
            }
        };

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn remove_edge(&self, node_id: &str) -> Result<(), StoreError> {
        sqlx::query("DELETE FROM friendz WHERE node_id = ?1")
            .bind(node_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sqlite::test_pool;

    async fn store() -> SqliteFriendStore {
        SqliteFriendStore::new(test_pool().await)
    }

    #[tokio::test]
    async fn sqlite_store_conforms() {
        let store = store().await;
        crate::testing::conformance::friend::run_friend_store_suite(&store).await;
    }

    #[tokio::test]
    async fn upsert_then_get_round_trips() {
        crate::testing::conformance::friend::upsert_then_get_round_trips(&store().await).await;
    }

    #[tokio::test]
    async fn upsert_edge_updates_status_but_keeps_created_at() {
        crate::testing::conformance::friend::upsert_edge_updates_status_but_keeps_created_at(
            &store().await,
        )
        .await;
    }

    #[tokio::test]
    async fn get_edge_missing_returns_none() {
        crate::testing::conformance::friend::get_edge_missing_returns_none(&store().await).await;
    }

    #[tokio::test]
    async fn list_edges_filters_by_status() {
        crate::testing::conformance::friend::list_edges_filters_by_status(&store().await).await;
    }

    #[tokio::test]
    async fn remove_edge_deletes_it() {
        crate::testing::conformance::friend::remove_edge_deletes_it(&store().await).await;
    }

    #[tokio::test]
    async fn unknown_and_ext_data_survive_a_rewrite() {
        crate::testing::conformance::friend::unknown_and_ext_data_survive_a_rewrite(&store().await)
            .await;
    }

    #[tokio::test]
    async fn tombstone_keeps_the_id_and_bumps_rev() {
        crate::testing::conformance::friend::tombstone_keeps_the_id_and_bumps_rev(&store().await)
            .await;
    }
}
