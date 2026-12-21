//! checked account operations over the identity and instance-grant tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::super::store::ROOT_GRANTOR;
use super::super::{
    Account, AccountManagementError, AccountQuery, AccountStore, ManagedAccountStore,
};
use super::{first_root_on, get_on, SqliteAccountStore, UPSERT_GRANT};
use crate::acl::Role;
use crate::error::StoreError;
use crate::registration::validate_username;

/// the live, active account behind an authenticated actor. a missing or deleted
/// actor is simply not authorized.
async fn active_actor(
    connection: &mut SqliteConnection,
    actor: Uuid,
) -> Result<Account, AccountManagementError> {
    get_on(connection, actor)
        .await?
        .filter(|account| account.deleted_at.is_none())
        .ok_or(AccountManagementError::NotAuthorized)
}

async fn admin_actor(
    connection: &mut SqliteConnection,
    actor: Uuid,
) -> Result<Account, AccountManagementError> {
    let account = active_actor(connection, actor).await?;
    if account.role < Role::Admin {
        return Err(AccountManagementError::NotAuthorized);
    }
    Ok(account)
}

async fn target_account(
    connection: &mut SqliteConnection,
    target: Uuid,
) -> Result<Account, AccountManagementError> {
    get_on(connection, target)
        .await?
        .ok_or(AccountManagementError::NotFound)
}

fn store(error: sqlx::Error) -> AccountManagementError {
    AccountManagementError::Store(error.into())
}

fn username_conflict(error: sqlx::Error) -> AccountManagementError {
    match error {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            AccountManagementError::UsernameTaken
        }
        error => store(error),
    }
}

async fn username_in_use(
    connection: &mut SqliteConnection,
    username: &str,
    except: Option<Uuid>,
) -> Result<bool, AccountManagementError> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM identityz WHERE username = ?1 AND (?2 IS NULL OR id != ?2))",
    )
    .bind(username)
    .bind(except.map(|id| id.to_string()))
    .fetch_one(connection)
    .await
    .map_err(store)
}

/// create a regular account on an existing connection or transaction: the
/// username rules and the no-root rule in one place, shared by trusted account
/// creation and invite registration.
pub(crate) async fn register_on(
    connection: &mut SqliteConnection,
    username: &str,
    role: Role,
    now: i64,
) -> Result<Account, AccountManagementError> {
    if role == Role::Root {
        return Err(AccountManagementError::RootNotGrantable);
    }
    validate_username(username)?;
    if username_in_use(connection, username, None).await? {
        return Err(AccountManagementError::UsernameTaken);
    }
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO identityz (id, username, created_at) VALUES (?1, ?2, ?3)")
        .bind(id.to_string())
        .bind(username)
        .bind(now)
        .execute(&mut *connection)
        .await
        .map_err(username_conflict)?;
    sqlx::query(UPSERT_GRANT)
        .bind(Uuid::new_v4().to_string())
        .bind(id.to_string())
        .bind(role.as_str())
        .bind(ROOT_GRANTOR)
        .bind(now)
        .execute(&mut *connection)
        .await
        .map_err(store)?;
    target_account(connection, id).await
}

#[async_trait]
impl ManagedAccountStore for SqliteAccountStore {
    async fn create_account(
        &self,
        username: &str,
        role: Role,
        now: i64,
    ) -> Result<Account, AccountManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let account = register_on(&mut tx, username, role, now).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn bootstrap_root(
        &self,
        username: &str,
        now: i64,
    ) -> Result<Account, AccountManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        if let Some(root) = first_root_on(&mut tx).await? {
            return if root.username == username {
                Ok(root)
            } else {
                Err(AccountManagementError::RootExists)
            };
        }
        validate_username(username)?;
        if username_in_use(&mut tx, username, None).await? {
            return Err(AccountManagementError::UsernameTaken);
        }
        let id = Uuid::new_v4();
        sqlx::query("INSERT INTO identityz (id, username, created_at) VALUES (?1, ?2, ?3)")
            .bind(id.to_string())
            .bind(username)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(username_conflict)?;
        sqlx::query(UPSERT_GRANT)
            .bind(Uuid::new_v4().to_string())
            .bind(id.to_string())
            .bind(Role::Root.as_str())
            .bind(ROOT_GRANTOR)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(store)?;
        let account = target_account(&mut tx, id).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn list_as(
        &self,
        actor: Uuid,
        query: &AccountQuery,
    ) -> Result<Vec<Account>, AccountManagementError> {
        {
            let mut connection = self.pool.acquire().await.map_err(store)?;
            admin_actor(&mut connection, actor).await?;
        }
        Ok(self.list(query).await?)
    }

    async fn set_role_as(
        &self,
        actor: Uuid,
        target: Uuid,
        role: Role,
    ) -> Result<Account, AccountManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        admin_actor(&mut tx, actor).await?;
        if role == Role::Root {
            return Err(AccountManagementError::RootNotGrantable);
        }
        let account = target_account(&mut tx, target).await?;
        if account.role == Role::Root {
            return Err(AccountManagementError::RootProtected);
        }
        sqlx::query(UPSERT_GRANT)
            .bind(Uuid::new_v4().to_string())
            .bind(target.to_string())
            .bind(role.as_str())
            .bind(ROOT_GRANTOR)
            .bind(time::OffsetDateTime::now_utc().unix_timestamp())
            .execute(&mut *tx)
            .await
            .map_err(store)?;
        let account = target_account(&mut tx, target).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn rename_self(
        &self,
        actor: Uuid,
        username: &str,
    ) -> Result<Account, AccountManagementError> {
        validate_username(username)?;
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        active_actor(&mut tx, actor).await?;
        if username_in_use(&mut tx, username, Some(actor)).await? {
            return Err(AccountManagementError::UsernameTaken);
        }
        sqlx::query("UPDATE identityz SET username = ?1 WHERE id = ?2")
            .bind(username)
            .bind(actor.to_string())
            .execute(&mut *tx)
            .await
            .map_err(username_conflict)?;
        let account = target_account(&mut tx, actor).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn delete_as(
        &self,
        actor: Uuid,
        target: Uuid,
        now: i64,
    ) -> Result<Account, AccountManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let acting = active_actor(&mut tx, actor).await?;
        if actor != target && acting.role < Role::Admin {
            return Err(AccountManagementError::NotAuthorized);
        }
        target_account(&mut tx, target).await?;
        sqlx::query("UPDATE identityz SET deleted_at = COALESCE(deleted_at, ?1) WHERE id = ?2")
            .bind(now)
            .bind(target.to_string())
            .execute(&mut *tx)
            .await
            .map_err(store)?;
        let account = target_account(&mut tx, target).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn restore_as(
        &self,
        actor: Uuid,
        target: Uuid,
    ) -> Result<Account, AccountManagementError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        admin_actor(&mut tx, actor).await?;
        target_account(&mut tx, target).await?;
        sqlx::query("UPDATE identityz SET deleted_at = NULL WHERE id = ?1")
            .bind(target.to_string())
            .execute(&mut *tx)
            .await
            .map_err(store)?;
        let account = target_account(&mut tx, target).await?;
        tx.commit().await.map_err(store)?;
        Ok(account)
    }

    async fn check_hard_delete_as(
        &self,
        actor: Uuid,
        target: Uuid,
    ) -> Result<Account, AccountManagementError> {
        let mut connection = self.pool.acquire().await.map_err(store)?;
        admin_actor(&mut connection, actor).await?;
        if actor == target {
            return Err(AccountManagementError::CannotTargetSelf);
        }
        let account = target_account(&mut connection, target).await?;
        if account.role == Role::Root {
            return Err(AccountManagementError::RootProtected);
        }
        Ok(account)
    }
}

impl From<AccountManagementError> for StoreError {
    fn from(error: AccountManagementError) -> Self {
        match error {
            AccountManagementError::Store(error) => error,
            other => StoreError::Conflict(other.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::Account;

    async fn setup() -> (SqliteAccountStore, [Account; 4]) {
        let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
        let root = store.bootstrap_root("freqroot", 1).await.unwrap();
        let mut accounts = vec![root];
        for (name, role, at) in [
            ("alice", Role::Admin, 2),
            ("bob", Role::Member, 3),
            ("carol", Role::Viewer, 4),
        ] {
            accounts.push(
                store
                    .create(
                        Account {
                            id: Uuid::new_v4(),
                            username: name.into(),
                            role,
                            created_at: at,
                            deleted_at: None,
                            metadata: None,
                        },
                        ROOT_GRANTOR,
                    )
                    .await
                    .unwrap(),
            );
        }
        let [root, admin, member, viewer]: [Account; 4] = accounts.try_into().unwrap();
        (store, [root, admin, member, viewer])
    }

    #[tokio::test]
    async fn trusted_account_creation_checks_the_username_and_never_makes_root() {
        let (store, [_, _, member, _]) = setup().await;
        let created = store
            .create_account("dave", Role::Viewer, 10)
            .await
            .unwrap();
        assert_eq!(
            (created.username.as_str(), created.role),
            ("dave", Role::Viewer)
        );
        assert!(matches!(
            store.create_account("dave", Role::Member, 11).await,
            Err(AccountManagementError::UsernameTaken)
        ));
        assert!(matches!(
            store
                .create_account(&member.username, Role::Member, 11)
                .await,
            Err(AccountManagementError::UsernameTaken)
        ));
        assert!(matches!(
            store.create_account("x", Role::Member, 11).await,
            Err(AccountManagementError::InvalidUsername(_))
        ));
        assert!(matches!(
            store.create_account("rooty", Role::Root, 11).await,
            Err(AccountManagementError::RootNotGrantable)
        ));
        assert!(store.find_by_username("rooty").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn bootstrap_root_is_idempotent_and_refuses_a_second_root() {
        let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
        let root = store.bootstrap_root("freqroot", 1).await.unwrap();
        assert_eq!(root.role, Role::Root);
        assert_eq!(
            store.bootstrap_root("freqroot", 2).await.unwrap().id,
            root.id
        );
        assert!(matches!(
            store.bootstrap_root("someone-else", 3).await,
            Err(AccountManagementError::RootExists)
        ));
    }

    #[tokio::test]
    async fn bootstrap_root_checks_the_username() {
        let store = SqliteAccountStore::new(crate::sqlite::test_pool().await);
        assert!(matches!(
            store.bootstrap_root("-bad", 1).await,
            Err(AccountManagementError::InvalidUsername(_))
        ));
        assert!(store.first_root().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn only_admins_list_and_restore_and_change_roles() {
        let (store, [root, admin, member, viewer]) = setup().await;
        assert_eq!(
            store
                .list_as(admin.id, &AccountQuery::default())
                .await
                .unwrap()
                .len(),
            4
        );
        for actor in [member.id, viewer.id] {
            assert!(matches!(
                store.list_as(actor, &AccountQuery::default()).await,
                Err(AccountManagementError::NotAuthorized)
            ));
            assert!(matches!(
                store.set_role_as(actor, viewer.id, Role::Member).await,
                Err(AccountManagementError::NotAuthorized)
            ));
            assert!(matches!(
                store.restore_as(actor, viewer.id).await,
                Err(AccountManagementError::NotAuthorized)
            ));
        }
        let promoted = store
            .set_role_as(admin.id, member.id, Role::Admin)
            .await
            .unwrap();
        assert_eq!(promoted.role, Role::Admin);
        assert!(matches!(
            store
                .set_role_as(admin.id, Uuid::new_v4(), Role::Member)
                .await,
            Err(AccountManagementError::NotFound)
        ));
        // the root role is never granted and a root account is never changed.
        assert!(matches!(
            store.set_role_as(admin.id, viewer.id, Role::Root).await,
            Err(AccountManagementError::RootNotGrantable)
        ));
        assert!(matches!(
            store.set_role_as(admin.id, root.id, Role::Member).await,
            Err(AccountManagementError::RootProtected)
        ));
    }

    #[tokio::test]
    async fn a_deleted_actor_is_not_authorized() {
        let (store, [_, admin, member, _]) = setup().await;
        store.delete_as(admin.id, admin.id, 10).await.unwrap();
        assert!(matches!(
            store.set_role_as(admin.id, member.id, Role::Viewer).await,
            Err(AccountManagementError::NotAuthorized)
        ));
    }

    #[tokio::test]
    async fn accounts_delete_themselves_and_admins_delete_and_restore_others() {
        let (store, [_, admin, member, viewer]) = setup().await;
        assert!(matches!(
            store.delete_as(member.id, viewer.id, 10).await,
            Err(AccountManagementError::NotAuthorized)
        ));
        let own = store.delete_as(member.id, member.id, 10).await.unwrap();
        assert_eq!(own.deleted_at, Some(10));
        let other = store.delete_as(admin.id, viewer.id, 11).await.unwrap();
        assert_eq!(other.deleted_at, Some(11));
        // deleting again keeps the first timestamp.
        assert_eq!(
            store
                .delete_as(admin.id, viewer.id, 50)
                .await
                .unwrap()
                .deleted_at,
            Some(11)
        );
        assert_eq!(
            store
                .restore_as(admin.id, viewer.id)
                .await
                .unwrap()
                .deleted_at,
            None
        );
        assert!(matches!(
            store.restore_as(admin.id, Uuid::new_v4()).await,
            Err(AccountManagementError::NotFound)
        ));
    }

    #[tokio::test]
    async fn hard_delete_checks_admin_not_self_not_root_and_existing() {
        let (store, [root, admin, member, _]) = setup().await;
        assert!(matches!(
            store.check_hard_delete_as(member.id, admin.id).await,
            Err(AccountManagementError::NotAuthorized)
        ));
        assert!(matches!(
            store.check_hard_delete_as(admin.id, admin.id).await,
            Err(AccountManagementError::CannotTargetSelf)
        ));
        assert!(matches!(
            store.check_hard_delete_as(admin.id, root.id).await,
            Err(AccountManagementError::RootProtected)
        ));
        assert!(matches!(
            store.check_hard_delete_as(admin.id, Uuid::new_v4()).await,
            Err(AccountManagementError::NotFound)
        ));
        assert_eq!(
            store
                .check_hard_delete_as(admin.id, member.id)
                .await
                .unwrap()
                .id,
            member.id
        );
    }

    #[tokio::test]
    async fn rename_self_validates_and_refuses_a_taken_name() {
        let (store, [_, admin, member, _]) = setup().await;
        assert!(matches!(
            store.rename_self(member.id, "a").await,
            Err(AccountManagementError::InvalidUsername(_))
        ));
        assert!(matches!(
            store.rename_self(member.id, "alice").await,
            Err(AccountManagementError::UsernameTaken)
        ));
        // keeping your own name is fine.
        assert_eq!(
            store.rename_self(admin.id, "alice").await.unwrap().username,
            "alice"
        );
        assert_eq!(
            store
                .rename_self(member.id, "robert")
                .await
                .unwrap()
                .username,
            "robert"
        );
        assert!(matches!(
            store.rename_self(Uuid::new_v4(), "ghost").await,
            Err(AccountManagementError::NotAuthorized)
        ));
    }
}
