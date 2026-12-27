//! group-local authorization over the existing group/membership schema.
//! raw GroupStore operations remain available to trusted migration/admin
//! tooling; request handlers use these checked operations instead.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::super::{Group, GroupManagementError, ManagedGroupStore, Membership};
use super::{add_member_on, create_group_on, SqliteGroupStore};
use crate::error::StoreError;

async fn active_account(
    connection: &mut SqliteConnection,
    identity_id: Uuid,
) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM identityz WHERE id = ?1 AND username IS NOT NULL AND deleted_at IS NULL)",
    ).bind(identity_id.to_string()).fetch_one(connection).await?)
}

/// group-local admins exist only on groups of the existing kind; an access
/// group is administered by its resource's admins, never through these ops.
async fn active_group_admin(
    connection: &mut SqliteConnection,
    actor: Uuid,
    group_id: Uuid,
) -> Result<bool, StoreError> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM membershipz m JOIN identityz i ON i.id = m.identity_id JOIN groupz g ON g.id = m.group_id WHERE m.group_id = ?1 AND m.identity_id = ?2 AND m.is_admin = 1 AND i.deleted_at IS NULL AND i.username IS NOT NULL AND g.resource_kind IS NULL)",
    ).bind(group_id.to_string()).bind(actor.to_string())
        .fetch_one(connection).await?)
}

async fn require_admin(
    connection: &mut SqliteConnection,
    actor: Uuid,
    group_id: Uuid,
) -> Result<(), GroupManagementError> {
    if active_group_admin(connection, actor, group_id).await? {
        Ok(())
    } else {
        Err(GroupManagementError::NotAuthorized)
    }
}

async fn protect_last_admin(
    connection: &mut SqliteConnection,
    group_id: Uuid,
    identity_id: Uuid,
) -> Result<(), GroupManagementError> {
    if active_group_admin(connection, identity_id, group_id).await? {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM membershipz m JOIN identityz i ON i.id = m.identity_id WHERE m.group_id = ?1 AND m.is_admin = 1 AND i.deleted_at IS NULL AND i.username IS NOT NULL",
        ).bind(group_id.to_string()).fetch_one(connection).await.map_err(StoreError::from)?;
        if count <= 1 {
            return Err(GroupManagementError::LastAdmin);
        }
    }
    Ok(())
}

#[async_trait]
impl ManagedGroupStore for SqliteGroupStore {
    async fn create_group_as(
        &self,
        actor: Uuid,
        group: Group,
    ) -> Result<Group, GroupManagementError> {
        if group.name.trim().is_empty() {
            return Err(GroupManagementError::InvalidName);
        }
        if group.resource.is_some() {
            return Err(GroupManagementError::NotAuthorized);
        }
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(StoreError::from)?;
        if !active_account(&mut tx, actor).await? {
            return Err(GroupManagementError::NotAuthorized);
        }
        let group = create_group_on(&mut tx, group).await?;
        add_member_on(&mut tx, group.id, actor, group.created_at).await?;
        sqlx::query("UPDATE membershipz SET is_admin = 1 WHERE group_id = ?1 AND identity_id = ?2")
            .bind(group.id.to_string())
            .bind(actor.to_string())
            .execute(&mut *tx)
            .await
            .map_err(StoreError::from)?;
        tx.commit().await.map_err(StoreError::from)?;
        Ok(group)
    }

    async fn add_member_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
        identity_id: Uuid,
        now: i64,
    ) -> Result<Membership, GroupManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(StoreError::from)?;
        require_admin(&mut tx, actor, group_id).await?;
        if !active_account(&mut tx, identity_id).await? {
            return Err(GroupManagementError::InvalidMember);
        }
        let member = add_member_on(&mut tx, group_id, identity_id, now).await?;
        tx.commit().await.map_err(StoreError::from)?;
        Ok(member)
    }

    async fn set_admin_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
        identity_id: Uuid,
        is_admin: bool,
    ) -> Result<(), GroupManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(StoreError::from)?;
        require_admin(&mut tx, actor, group_id).await?;
        if is_admin {
            if !active_account(&mut tx, identity_id).await? {
                return Err(GroupManagementError::InvalidMember);
            }
        } else {
            protect_last_admin(&mut tx, group_id, identity_id).await?;
        }
        let updated = sqlx::query(
            "UPDATE membershipz SET is_admin = ?1 WHERE group_id = ?2 AND identity_id = ?3",
        )
        .bind(is_admin)
        .bind(group_id.to_string())
        .bind(identity_id.to_string())
        .execute(&mut *tx)
        .await
        .map_err(StoreError::from)?;
        if updated.rows_affected() != 1 {
            return Err(GroupManagementError::NotMember);
        }
        tx.commit().await.map_err(StoreError::from)?;
        Ok(())
    }

    async fn remove_member_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
        identity_id: Uuid,
    ) -> Result<(), GroupManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(StoreError::from)?;
        require_admin(&mut tx, actor, group_id).await?;
        protect_last_admin(&mut tx, group_id, identity_id).await?;
        sqlx::query("DELETE FROM membershipz WHERE group_id = ?1 AND identity_id = ?2")
            .bind(group_id.to_string())
            .bind(identity_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(StoreError::from)?;
        tx.commit().await.map_err(StoreError::from)?;
        Ok(())
    }

    async fn admins_of(&self, group_id: Uuid) -> Result<Vec<Uuid>, StoreError> {
        let ids: Vec<String> = sqlx::query_scalar(
            "SELECT m.identity_id FROM membershipz m JOIN identityz i ON i.id = m.identity_id JOIN groupz g ON g.id = m.group_id WHERE m.group_id = ?1 AND m.is_admin = 1 AND i.deleted_at IS NULL AND i.username IS NOT NULL AND g.resource_kind IS NULL ORDER BY m.identity_id",
        ).bind(group_id.to_string()).fetch_all(&self.pool).await?;
        ids.into_iter()
            .map(|id| {
                Uuid::parse_str(&id).map_err(|error| {
                    StoreError::Conflict(format!("invalid group admin identity: {error}"))
                })
            })
            .collect()
    }

    async fn members_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
    ) -> Result<Vec<crate::group::ManagedGroupMember>, GroupManagementError> {
        let mut tx = self.pool.begin().await.map_err(StoreError::from)?;
        require_admin(&mut tx, actor, group_id).await?;
        let members: Vec<(String, Option<String>, bool)> = sqlx::query_as(
            "SELECT m.identity_id, i.username, (m.is_admin = 1 AND i.deleted_at IS NULL AND i.username IS NOT NULL) AS is_admin FROM membershipz m JOIN identityz i ON i.id = m.identity_id WHERE m.group_id = ?1 ORDER BY m.identity_id",
        ).bind(group_id.to_string()).fetch_all(&mut *tx).await.map_err(StoreError::from)?;
        tx.commit().await.map_err(StoreError::from)?;
        members
            .into_iter()
            .map(|(identity_id, username, is_admin)| {
                Ok(crate::group::ManagedGroupMember {
                    identity_id: Uuid::parse_str(&identity_id).map_err(|error| {
                        StoreError::Conflict(format!("invalid group member identity: {error}"))
                    })?,
                    username,
                    is_admin,
                })
            })
            .collect()
    }
}
