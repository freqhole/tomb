//! sqlite-backed `GroupStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::{Group, GroupStore, Membership};
use crate::error::StoreError;

mod admin;

pub struct SqliteGroupStore {
    pub(super) pool: SqlitePool,
}

impl SqliteGroupStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

#[derive(sqlx::FromRow)]
struct GroupRow {
    id: String,
    name: String,
    color: Option<String>,
    created_at: i64,
}

impl TryFrom<GroupRow> for Group {
    type Error = StoreError;

    fn try_from(row: GroupRow) -> Result<Self, Self::Error> {
        Ok(Group {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid group id: {e}")))?,
            name: row.name,
            color: row.color,
            created_at: row.created_at,
        })
    }
}

#[async_trait]
impl GroupStore for SqliteGroupStore {
    async fn create_group(&self, group: Group) -> Result<Group, StoreError> {
        create_group_on(&mut *self.pool.acquire().await?, group).await
    }

    async fn get_group(&self, group_id: Uuid) -> Result<Option<Group>, StoreError> {
        let id = group_id.to_string();
        let row: Option<GroupRow> =
            sqlx::query_as(r#"SELECT id, name, color, created_at FROM groupz WHERE id = ?1"#)
                .bind(&id)
                .fetch_optional(&self.pool)
                .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn list_groups(&self) -> Result<Vec<Group>, StoreError> {
        let rows: Vec<GroupRow> = sqlx::query_as(
            r#"SELECT id, name, color, created_at FROM groupz ORDER BY created_at ASC"#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn delete_group(&self, group_id: Uuid) -> Result<(), StoreError> {
        let id = group_id.to_string();
        sqlx::query("DELETE FROM groupz WHERE id = ?1")
            .bind(&id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn add_member(
        &self,
        group_id: Uuid,
        identity_id: Uuid,
        added_at: i64,
    ) -> Result<Membership, StoreError> {
        add_member_on(
            &mut *self.pool.acquire().await?,
            group_id,
            identity_id,
            added_at,
        )
        .await
    }

    async fn remove_member(&self, group_id: Uuid, identity_id: Uuid) -> Result<(), StoreError> {
        let group_id_str = group_id.to_string();
        let identity_id_str = identity_id.to_string();
        sqlx::query("DELETE FROM membershipz WHERE group_id = ?1 AND identity_id = ?2")
            .bind(&group_id_str)
            .bind(&identity_id_str)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    async fn members_of(&self, group_id: Uuid) -> Result<Vec<Uuid>, StoreError> {
        let group_id_str = group_id.to_string();
        let rows: Vec<String> =
            sqlx::query_scalar(r#"SELECT identity_id FROM membershipz WHERE group_id = ?1"#)
                .bind(&group_id_str)
                .fetch_all(&self.pool)
                .await?;

        rows.into_iter()
            .map(|id| {
                Uuid::parse_str(&id)
                    .map_err(|e| StoreError::Conflict(format!("invalid identity id: {e}")))
            })
            .collect()
    }

    async fn groups_for(&self, identity_id: Uuid) -> Result<Vec<Uuid>, StoreError> {
        let identity_id_str = identity_id.to_string();
        let rows: Vec<String> =
            sqlx::query_scalar(r#"SELECT group_id FROM membershipz WHERE identity_id = ?1"#)
                .bind(&identity_id_str)
                .fetch_all(&self.pool)
                .await?;

        rows.into_iter()
            .map(|id| {
                Uuid::parse_str(&id)
                    .map_err(|e| StoreError::Conflict(format!("invalid group id: {e}")))
            })
            .collect()
    }
}

pub(super) async fn create_group_on(
    connection: &mut sqlx::SqliteConnection,
    group: Group,
) -> Result<Group, StoreError> {
    let row: GroupRow = sqlx::query_as(
        "INSERT INTO groupz (id, name, color, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id, name, color, created_at",
    )
    .bind(group.id.to_string())
    .bind(&group.name)
    .bind(&group.color)
    .bind(group.created_at)
    .fetch_one(connection)
    .await?;
    row.try_into()
}

pub(super) async fn add_member_on(
    connection: &mut sqlx::SqliteConnection,
    group_id: Uuid,
    identity_id: Uuid,
    added_at: i64,
) -> Result<Membership, StoreError> {
    sqlx::query(
        "INSERT INTO membershipz (group_id, identity_id, added_at) VALUES (?1, ?2, ?3) ON CONFLICT(group_id, identity_id) DO UPDATE SET added_at = excluded.added_at",
    )
    .bind(group_id.to_string())
    .bind(identity_id.to_string())
    .bind(added_at)
    .execute(connection)
    .await?;
    Ok(Membership {
        group_id,
        identity_id,
        added_at,
    })
}

#[cfg(test)]
mod tests;
