//! sqlite-backed `GroupStore`.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::{Group, GroupStore, Membership, MAX_GROUP_SCOPES};
use crate::acl::Resource;
use crate::error::StoreError;
use crate::social::Scope;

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
    resource_kind: Option<String>,
    resource_id: Option<String>,
    scopes: String,
}

impl TryFrom<GroupRow> for Group {
    type Error = StoreError;

    fn try_from(row: GroupRow) -> Result<Self, Self::Error> {
        let resource = match (row.resource_kind, row.resource_id) {
            (Some(kind), Some(id)) => Some(Resource { kind, id }),
            (None, None) => None,
            _ => return Err(StoreError::Conflict("invalid group resource".to_string())),
        };
        Ok(Group {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid group id: {e}")))?,
            name: row.name,
            color: row.color,
            created_at: row.created_at,
            resource,
            scopes: serde_json::from_str(&row.scopes)
                .map_err(|e| StoreError::Conflict(format!("invalid group scopes: {e}")))?,
        })
    }
}

/// only an access group carries scopes: a bounded set of distinct, well-formed
/// action scopes. whether the owning app declares them is the admin op's check.
fn check_scopes(group: &Group) -> Result<(), StoreError> {
    let valid = match group.resource {
        None => group.scopes.is_empty(),
        Some(_) => {
            group.scopes.len() <= MAX_GROUP_SCOPES
                && group.scopes.iter().enumerate().all(|(index, entry)| {
                    matches!(entry.scope, Scope::Action { .. })
                        && entry.scope.is_valid()
                        && !group.scopes[..index].contains(entry)
                })
        }
    };
    if valid {
        Ok(())
    } else {
        Err(StoreError::Conflict("invalid group scopes".to_string()))
    }
}

#[async_trait]
impl GroupStore for SqliteGroupStore {
    async fn create_group(&self, group: Group) -> Result<Group, StoreError> {
        create_group_on(&mut *self.pool.acquire().await?, group).await
    }

    async fn get_group(&self, group_id: Uuid) -> Result<Option<Group>, StoreError> {
        let id = group_id.to_string();
        let row: Option<GroupRow> = sqlx::query_as(
            "SELECT id, name, color, created_at, resource_kind, resource_id, scopes
             FROM groupz WHERE id = ?1",
        )
        .bind(&id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn list_groups(&self) -> Result<Vec<Group>, StoreError> {
        let rows: Vec<GroupRow> = sqlx::query_as(
            "SELECT id, name, color, created_at, resource_kind, resource_id, scopes
             FROM groupz WHERE resource_kind IS NULL ORDER BY created_at ASC",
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
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT m.group_id FROM membershipz m JOIN groupz g ON g.id = m.group_id
             WHERE m.identity_id = ?1 AND g.resource_kind IS NULL",
        )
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

    async fn access_groups_for(
        &self,
        identity_id: Uuid,
        resource: &Resource,
    ) -> Result<Vec<Group>, StoreError> {
        let rows: Vec<GroupRow> = sqlx::query_as(
            "SELECT g.id, g.name, g.color, g.created_at, g.resource_kind, g.resource_id, g.scopes
             FROM groupz g JOIN membershipz m ON m.group_id = g.id
             WHERE m.identity_id = ?1 AND g.resource_kind = ?2 AND g.resource_id = ?3
             ORDER BY g.created_at ASC, g.id ASC",
        )
        .bind(identity_id.to_string())
        .bind(&resource.kind)
        .bind(&resource.id)
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }
}

pub(super) async fn create_group_on(
    connection: &mut sqlx::SqliteConnection,
    group: Group,
) -> Result<Group, StoreError> {
    check_scopes(&group)?;
    let scopes = serde_json::to_string(&group.scopes)
        .map_err(|e| StoreError::Conflict(format!("invalid group scopes: {e}")))?;
    let row: GroupRow = sqlx::query_as(
        "INSERT INTO groupz (id, name, color, created_at, resource_kind, resource_id, scopes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         RETURNING id, name, color, created_at, resource_kind, resource_id, scopes",
    )
    .bind(group.id.to_string())
    .bind(&group.name)
    .bind(&group.color)
    .bind(group.created_at)
    .bind(group.resource.as_ref().map(|resource| &resource.kind))
    .bind(group.resource.as_ref().map(|resource| &resource.id))
    .bind(scopes)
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
