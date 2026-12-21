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
mod tests {
    use super::*;
    use crate::acl::GrantStore;
    use crate::acl::Resource;
    use crate::acl::Role;
    use crate::acl::RoleGrant;
    use crate::acl::Subject;
    use crate::group::GroupManagementError;
    use crate::group::ManagedGroupStore;
    use crate::sqlite::test_pool;

    async fn store() -> (SqliteGroupStore, SqlitePool) {
        let pool = test_pool().await;
        (SqliteGroupStore::new(pool.clone()), pool)
    }

    fn new_group(name: &str) -> Group {
        Group {
            id: Uuid::new_v4(),
            name: name.to_string(),
            color: None,
            created_at: 100,
        }
    }

    async fn seed_identity(pool: &SqlitePool, id: Uuid) {
        let id_str = id.to_string();
        sqlx::query("INSERT INTO identityz (id, created_at) VALUES (?1, ?2)")
            .bind(&id_str)
            .bind(100)
            .execute(pool)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn create_then_get_round_trips() {
        let (store, _pool) = store().await;
        let group = new_group("editors");
        store.create_group(group.clone()).await.unwrap();

        let fetched = store.get_group(group.id).await.unwrap().unwrap();
        assert_eq!(fetched, group);
    }

    #[tokio::test]
    async fn get_group_missing_returns_none() {
        let (store, _pool) = store().await;
        assert!(store.get_group(Uuid::new_v4()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn list_groups_returns_every_group() {
        let (store, _pool) = store().await;
        store.create_group(new_group("a")).await.unwrap();
        store.create_group(new_group("b")).await.unwrap();

        let all = store.list_groups().await.unwrap();
        assert_eq!(all.len(), 2);
    }

    #[tokio::test]
    async fn delete_group_removes_it_and_cascades_memberships() {
        let (store, pool) = store().await;
        let group = new_group("editors");
        store.create_group(group.clone()).await.unwrap();
        let identity_id = Uuid::new_v4();
        // seed the referenced identity row so the fk constraint is satisfied
        seed_identity(&pool, identity_id).await;
        store.add_member(group.id, identity_id, 100).await.unwrap();

        store.delete_group(group.id).await.unwrap();

        assert!(store.get_group(group.id).await.unwrap().is_none());
        assert!(store.members_of(group.id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn add_member_then_members_of_and_groups_for_round_trip() {
        let (store, pool) = store().await;
        let group = new_group("editors");
        store.create_group(group.clone()).await.unwrap();
        let identity_id = Uuid::new_v4();
        seed_identity(&pool, identity_id).await;

        store.add_member(group.id, identity_id, 100).await.unwrap();

        let members = store.members_of(group.id).await.unwrap();
        assert_eq!(members, vec![identity_id]);

        let groups = store.groups_for(identity_id).await.unwrap();
        assert_eq!(groups, vec![group.id]);
    }

    #[tokio::test]
    async fn add_member_is_idempotent() {
        let (store, pool) = store().await;
        let group = new_group("editors");
        store.create_group(group.clone()).await.unwrap();
        let identity_id = Uuid::new_v4();
        seed_identity(&pool, identity_id).await;

        store.add_member(group.id, identity_id, 100).await.unwrap();
        store.add_member(group.id, identity_id, 200).await.unwrap();

        let members = store.members_of(group.id).await.unwrap();
        assert_eq!(members.len(), 1);
    }

    #[tokio::test]
    async fn remove_member_drops_live_membership_immediately() {
        let (store, pool) = store().await;
        let group = new_group("editors");
        store.create_group(group.clone()).await.unwrap();
        let identity_id = Uuid::new_v4();
        seed_identity(&pool, identity_id).await;
        store.add_member(group.id, identity_id, 100).await.unwrap();

        store.remove_member(group.id, identity_id).await.unwrap();

        assert!(store.members_of(group.id).await.unwrap().is_empty());
        assert!(store.groups_for(identity_id).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn remove_member_missing_is_a_no_op() {
        let (store, _pool) = store().await;
        let group = new_group("editors");
        store.create_group(group.clone()).await.unwrap();

        store.remove_member(group.id, Uuid::new_v4()).await.unwrap();
    }

    async fn accounts(pool: &SqlitePool) -> (Uuid, Uuid, Uuid) {
        let ids = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        for (id, username) in [(ids.0, "alice"), (ids.1, "bob"), (ids.2, "charlie")] {
            sqlx::query("INSERT INTO identityz (id, username, created_at) VALUES (?1, ?2, 100)")
                .bind(id.to_string())
                .bind(username)
                .execute(pool)
                .await
                .unwrap();
        }
        ids
    }

    #[tokio::test]
    async fn managed_member_reads_require_current_active_admin() {
        let (store, pool) = store().await;
        let (alice, bob, charlie) = accounts(&pool).await;
        let group = store
            .create_group_as(alice, new_group("team"))
            .await
            .unwrap();
        store
            .add_member_as(alice, group.id, bob, 101)
            .await
            .unwrap();
        let members = store.members_as(alice, group.id).await.unwrap();
        assert_eq!(members.len(), 2);
        assert!(members
            .iter()
            .any(|member| member.identity_id == alice && member.is_admin));
        assert!(members
            .iter()
            .any(|member| member.identity_id == bob && !member.is_admin));
        for actor in [bob, charlie] {
            assert!(matches!(
                store.members_as(actor, group.id).await,
                Err(GroupManagementError::NotAuthorized)
            ));
        }
        store
            .set_admin_as(alice, group.id, bob, true)
            .await
            .unwrap();
        assert_eq!(store.members_as(bob, group.id).await.unwrap().len(), 2);
        store
            .set_admin_as(alice, group.id, bob, false)
            .await
            .unwrap();
        assert!(matches!(
            store.members_as(bob, group.id).await,
            Err(GroupManagementError::NotAuthorized)
        ));
    }

    #[tokio::test]
    async fn managed_group_supports_multiple_admins_and_live_group_grant_revocation() {
        use std::sync::Arc;
        let (store, pool) = store().await;
        let (alice, bob, charlie) = accounts(&pool).await;
        let store = Arc::new(store);
        let grants = Arc::new(crate::acl::sqlite::SqliteGrantStore::new(pool));
        let evaluator = crate::acl::AclEvaluator::new(grants.clone(), store.clone());
        let group = store
            .create_group_as(alice, new_group("team"))
            .await
            .unwrap();
        assert_eq!(store.admins_of(group.id).await.unwrap(), vec![alice]);
        assert!(grants
            .grants_for(Subject::Identity { identity_id: alice })
            .await
            .unwrap()
            .is_empty());
        store
            .add_member_as(alice, group.id, bob, 101)
            .await
            .unwrap();
        store
            .set_admin_as(alice, group.id, bob, true)
            .await
            .unwrap();
        store
            .add_member_as(bob, group.id, charlie, 102)
            .await
            .unwrap();
        store
            .add_member_as(alice, group.id, bob, 103)
            .await
            .unwrap();
        assert_eq!(store.admins_of(group.id).await.unwrap().len(), 2);
        let resource = Resource::doc("shared");
        grants
            .grant(RoleGrant {
                subject: Subject::Group { group_id: group.id },
                resource: resource.clone(),
                role: Role::Member,
                granted_by: alice.to_string(),
                granted_at: 100,
                expires_at: None,
            })
            .await
            .unwrap();
        assert_eq!(
            evaluator
                .effective_role(charlie, &resource, &[], 104, None)
                .await
                .unwrap(),
            Some(Role::Member)
        );
        store
            .remove_member_as(bob, group.id, charlie)
            .await
            .unwrap();
        assert_eq!(
            evaluator
                .effective_role(charlie, &resource, &[], 105, None)
                .await
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn non_admins_cannot_manage_members_or_promote_themselves() {
        let (store, pool) = store().await;
        let (alice, bob, charlie) = accounts(&pool).await;
        let group = store
            .create_group_as(alice, new_group("team"))
            .await
            .unwrap();
        store
            .add_member_as(alice, group.id, bob, 101)
            .await
            .unwrap();
        for actor in [bob, charlie] {
            assert!(matches!(
                store.add_member_as(actor, group.id, charlie, 102).await,
                Err(GroupManagementError::NotAuthorized)
            ));
            assert!(matches!(
                store.set_admin_as(actor, group.id, actor, true).await,
                Err(GroupManagementError::NotAuthorized)
            ));
            assert!(matches!(
                store.remove_member_as(actor, group.id, alice).await,
                Err(GroupManagementError::NotAuthorized)
            ));
        }
        assert_eq!(store.members_of(group.id).await.unwrap().len(), 2);
        assert_eq!(store.admins_of(group.id).await.unwrap(), vec![alice]);
    }

    #[tokio::test]
    async fn concurrent_admin_demotions_cannot_leave_a_group_unmanaged() {
        let (store, pool) = store().await;
        let (alice, bob, _) = accounts(&pool).await;
        let group = store
            .create_group_as(alice, new_group("team"))
            .await
            .unwrap();
        assert!(matches!(
            store.remove_member_as(alice, group.id, alice).await,
            Err(GroupManagementError::LastAdmin)
        ));
        store
            .add_member_as(alice, group.id, bob, 101)
            .await
            .unwrap();
        store
            .set_admin_as(alice, group.id, bob, true)
            .await
            .unwrap();
        let (a, b) = tokio::join!(
            store.set_admin_as(alice, group.id, alice, false),
            store.set_admin_as(bob, group.id, bob, false),
        );
        assert_ne!(a.is_ok(), b.is_ok());
        assert_eq!(store.admins_of(group.id).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn deleted_admins_cannot_act_or_count_as_a_replacement_admin() {
        let (store, pool) = store().await;
        let (alice, bob, charlie) = accounts(&pool).await;
        let group = store
            .create_group_as(alice, new_group("team"))
            .await
            .unwrap();
        store
            .add_member_as(alice, group.id, bob, 101)
            .await
            .unwrap();
        store
            .set_admin_as(alice, group.id, bob, true)
            .await
            .unwrap();
        sqlx::query("UPDATE identityz SET deleted_at = 102 WHERE id = ?1")
            .bind(bob.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert!(matches!(
            store.set_admin_as(alice, group.id, alice, false).await,
            Err(GroupManagementError::LastAdmin)
        ));
        assert!(matches!(
            store.add_member_as(bob, group.id, charlie, 103).await,
            Err(GroupManagementError::NotAuthorized)
        ));
        store.remove_member_as(alice, group.id, bob).await.unwrap();
        assert_eq!(store.admins_of(group.id).await.unwrap(), vec![alice]);
    }

    #[tokio::test]
    async fn pending_or_missing_accounts_are_not_implicitly_enrolled_as_group_members() {
        let (store, pool) = store().await;
        let (alice, _, _) = accounts(&pool).await;
        let pending = Uuid::new_v4();
        seed_identity(&pool, pending).await;
        assert!(matches!(
            store.create_group_as(pending, new_group("pending")).await,
            Err(GroupManagementError::NotAuthorized)
        ));
        assert!(store.list_groups().await.unwrap().is_empty());
        let group = store
            .create_group_as(alice, new_group("team"))
            .await
            .unwrap();
        for target in [pending, Uuid::new_v4()] {
            assert!(matches!(
                store.add_member_as(alice, group.id, target, 101).await,
                Err(GroupManagementError::InvalidMember)
            ));
        }
        assert_eq!(store.members_of(group.id).await.unwrap(), vec![alice]);
    }

    #[tokio::test]
    async fn raw_membership_does_not_imply_group_administration() {
        let (store, pool) = store().await;
        let (alice, bob, _) = accounts(&pool).await;
        let group = store.create_group(new_group("existing")).await.unwrap();
        store.add_member(group.id, alice, 100).await.unwrap();
        assert!(store.admins_of(group.id).await.unwrap().is_empty());
        assert!(matches!(
            store.add_member_as(alice, group.id, bob, 101).await,
            Err(GroupManagementError::NotAuthorized)
        ));
        assert_eq!(store.members_of(group.id).await.unwrap(), vec![alice]);
    }
}
