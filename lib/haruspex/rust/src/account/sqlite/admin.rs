//! checked account operations over the identity and instance-grant tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::super::store::ROOT_GRANTOR;
use super::super::{
    Account, AccountManagementError, AccountQuery, AccountStore, ManagedAccountStore,
};
use super::{first_root_on, get_on, SqliteAccountStore, UPSERT_GRANT};
use crate::acl::{Resource, Role};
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

pub(crate) async fn ensure_other_admin_on(
    connection: &mut SqliteConnection,
    resource: &Resource,
    target: Uuid,
) -> Result<(), AccountManagementError> {
    let another: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM role_grantz g JOIN identityz i ON i.id = g.subject_id
         WHERE g.subject_kind = 'identity' AND g.resource_kind = ?1 AND g.resource_id = ?2
           AND g.role = 'admin' AND g.expires_at IS NULL AND g.removed_at IS NULL
           AND i.deleted_at IS NULL AND i.id != ?3)",
    )
    .bind(&resource.kind)
    .bind(&resource.id)
    .bind(target.to_string())
    .fetch_one(connection)
    .await
    .map_err(store)?;
    if !another {
        return Err(AccountManagementError::LastAdmin);
    }
    Ok(())
}

async fn set_instance_role(
    connection: &mut SqliteConnection,
    target: Uuid,
    role: Role,
    now: i64,
) -> Result<(), AccountManagementError> {
    sqlx::query(UPSERT_GRANT)
        .bind(Uuid::new_v4().to_string())
        .bind(target.to_string())
        .bind(role.as_str())
        .bind(ROOT_GRANTOR)
        .bind(now)
        .execute(connection)
        .await
        .map_err(store)?;
    Ok(())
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
    if !role.is_assignable() {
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
        if !role.is_assignable() {
            return Err(AccountManagementError::RootNotGrantable);
        }
        self.set_member_role_as(actor, target, role).await
    }

    async fn set_member_role_as(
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
        if account.role == Role::Admin && account.deleted_at.is_none() && role < Role::Admin {
            ensure_other_admin_on(&mut tx, &Resource::instance(), target).await?;
        }
        set_instance_role(
            &mut tx,
            target,
            role,
            time::OffsetDateTime::now_utc().unix_timestamp(),
        )
        .await?;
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
        let account = target_account(&mut tx, target).await?;
        if account.role == Role::Root {
            return Err(AccountManagementError::RootProtected);
        }
        if account.role == Role::Admin && account.deleted_at.is_none() {
            ensure_other_admin_on(&mut tx, &Resource::instance(), target).await?;
        }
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
        let account = target_account(&mut tx, target).await?;
        if account.role == Role::Root {
            return Err(AccountManagementError::RootProtected);
        }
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
        if account.role == Role::Admin && account.deleted_at.is_none() {
            ensure_other_admin_on(&mut connection, &Resource::instance(), target).await?;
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
mod tests;
