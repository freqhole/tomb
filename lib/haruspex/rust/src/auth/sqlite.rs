//! sqlite-backed `AuthResolver` and `ManagedApiKeyStore`.

use async_trait::async_trait;
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

use super::store::{ApiKeyError, AuthFailure, AuthResolver, ManagedApiKeyStore};
use crate::account::sqlite::get_on;
use crate::account::Account;
use crate::error::StoreError;
use crate::identity::api_key::generate_api_key;

pub struct SqliteAuthStore {
    pool: SqlitePool,
}

impl SqliteAuthStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
}

fn active(account: Account) -> Result<Account, AuthFailure> {
    if account.deleted_at.is_some() {
        return Err(AuthFailure::AccountDeleted);
    }
    Ok(account)
}

#[async_trait]
impl AuthResolver for SqliteAuthStore {
    async fn by_api_key(&self, api_key: &str) -> Result<Account, AuthFailure> {
        let mut connection = self.pool.acquire().await.map_err(StoreError::from)?;
        let identity: Option<String> =
            sqlx::query_scalar("SELECT identity_id FROM api_keyz WHERE api_key = ?1")
                .bind(api_key)
                .fetch_optional(&mut *connection)
                .await
                .map_err(StoreError::from)?;
        let id = identity
            .and_then(|id| Uuid::parse_str(&id).ok())
            .ok_or(AuthFailure::Unauthenticated)?;
        active(
            get_on(&mut connection, id)
                .await?
                .ok_or(AuthFailure::Unauthenticated)?,
        )
    }

    async fn by_node_id(&self, node_id: &str) -> Result<Account, AuthFailure> {
        let mut connection = self.pool.acquire().await.map_err(StoreError::from)?;
        let device: Option<(String, Option<i64>)> =
            sqlx::query_as("SELECT identity_id, deleted_at FROM device_nodez WHERE node_id = ?1")
                .bind(node_id)
                .fetch_optional(&mut *connection)
                .await
                .map_err(StoreError::from)?;
        let (identity, removed) = device.ok_or(AuthFailure::Unauthenticated)?;
        if removed.is_some() {
            return Err(AuthFailure::DeviceRemoved);
        }
        let id = Uuid::parse_str(&identity).map_err(|_| AuthFailure::Unauthenticated)?;
        active(
            get_on(&mut connection, id)
                .await?
                .ok_or(AuthFailure::Unauthenticated)?,
        )
    }

    async fn by_account(&self, account: Uuid) -> Result<Account, AuthFailure> {
        let mut connection = self.pool.acquire().await.map_err(StoreError::from)?;
        active(
            get_on(&mut connection, account)
                .await?
                .ok_or(AuthFailure::Unauthenticated)?,
        )
    }
}

fn store(error: sqlx::Error) -> ApiKeyError {
    ApiKeyError::Store(error.into())
}

async fn active_account(
    connection: &mut SqliteConnection,
    id: Uuid,
) -> Result<Account, ApiKeyError> {
    let account = get_on(connection, id)
        .await?
        .ok_or(ApiKeyError::AccountNotFound)?;
    if account.deleted_at.is_some() {
        return Err(ApiKeyError::AccountDeleted);
    }
    Ok(account)
}

#[async_trait]
impl ManagedApiKeyStore for SqliteAuthStore {
    async fn issue_key(&self, account: Uuid) -> Result<(Account, String), ApiKeyError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let found = active_account(&mut tx, account).await?;
        let key = generate_api_key();
        sqlx::query(
            "INSERT INTO api_keyz (identity_id, api_key, issued_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(identity_id) DO UPDATE SET \
                 api_key = excluded.api_key, issued_at = excluded.issued_at",
        )
        .bind(account.to_string())
        .bind(&key)
        .bind(time::OffsetDateTime::now_utc().unix_timestamp())
        .execute(&mut *tx)
        .await
        .map_err(store)?;
        tx.commit().await.map_err(store)?;
        Ok((found, key))
    }

    async fn ensure_key(&self, account: Uuid) -> Result<(Account, Option<String>), ApiKeyError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let found = active_account(&mut tx, account).await?;
        let key = generate_api_key();
        let inserted = sqlx::query(
            "INSERT INTO api_keyz (identity_id, api_key, issued_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(identity_id) DO NOTHING",
        )
        .bind(account.to_string())
        .bind(&key)
        .bind(time::OffsetDateTime::now_utc().unix_timestamp())
        .execute(&mut *tx)
        .await
        .map_err(store)?
        .rows_affected()
            == 1;
        tx.commit().await.map_err(store)?;
        Ok((found, inserted.then_some(key)))
    }

    async fn revoke_key(&self, account: Uuid) -> Result<Account, ApiKeyError> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(store)?;
        let found = active_account(&mut tx, account).await?;
        sqlx::query("DELETE FROM api_keyz WHERE identity_id = ?1")
            .bind(account.to_string())
            .execute(&mut *tx)
            .await
            .map_err(store)?;
        tx.commit().await.map_err(store)?;
        Ok(found)
    }

    async fn has_key(&self, account: Uuid) -> Result<bool, ApiKeyError> {
        let mut connection = self.pool.acquire().await.map_err(store)?;
        active_account(&mut connection, account).await?;
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM api_keyz WHERE identity_id = ?1)")
            .bind(account.to_string())
            .fetch_one(&mut *connection)
            .await
            .map_err(store)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::sqlite::SqliteAccountStore;
    use crate::account::ManagedAccountStore;
    use crate::acl::Role;
    use crate::device::sqlite::SqliteDeviceStore;
    use crate::device::ManagedDeviceStore;

    struct World {
        auth: SqliteAuthStore,
        accounts: SqliteAccountStore,
        devices: SqliteDeviceStore,
        root: Account,
        alice: Account,
    }

    async fn world() -> World {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        let root = accounts.bootstrap_root("freqroot", 1).await.unwrap();
        let alice = accounts
            .create_account("alice", Role::Member, 2)
            .await
            .unwrap();
        World {
            auth: SqliteAuthStore::new(pool.clone()),
            devices: SqliteDeviceStore::new(pool),
            accounts,
            root,
            alice,
        }
    }

    #[tokio::test]
    async fn a_key_resolves_to_its_account_until_revoked() {
        let w = world().await;
        let (_, key) = w.auth.issue_key(w.alice.id).await.unwrap();
        assert_eq!(key.len(), 64);
        assert_eq!(w.auth.by_api_key(&key).await.unwrap().id, w.alice.id);
        assert!(w.auth.has_key(w.alice.id).await.unwrap());

        w.auth.revoke_key(w.alice.id).await.unwrap();
        assert!(matches!(
            w.auth.by_api_key(&key).await,
            Err(AuthFailure::Unauthenticated)
        ));
        assert!(!w.auth.has_key(w.alice.id).await.unwrap());
        w.auth.revoke_key(w.alice.id).await.unwrap();
    }

    #[tokio::test]
    async fn issuing_again_replaces_the_key_and_ensure_never_does() {
        let w = world().await;
        let (_, first) = w.auth.issue_key(w.alice.id).await.unwrap();
        let (_, second) = w.auth.issue_key(w.alice.id).await.unwrap();
        assert_ne!(first, second);
        assert!(matches!(
            w.auth.by_api_key(&first).await,
            Err(AuthFailure::Unauthenticated)
        ));

        let (_, ensured) = w.auth.ensure_key(w.alice.id).await.unwrap();
        assert!(ensured.is_none());
        assert_eq!(w.auth.by_api_key(&second).await.unwrap().id, w.alice.id);

        w.auth.revoke_key(w.alice.id).await.unwrap();
        let (_, fresh) = w.auth.ensure_key(w.alice.id).await.unwrap();
        assert!(fresh.is_some());
    }

    #[tokio::test]
    async fn keys_need_an_active_account() {
        let w = world().await;
        assert!(matches!(
            w.auth.issue_key(Uuid::new_v4()).await,
            Err(ApiKeyError::AccountNotFound)
        ));
        let (_, key) = w.auth.issue_key(w.alice.id).await.unwrap();
        w.accounts
            .delete_as(w.root.id, w.alice.id, 10)
            .await
            .unwrap();
        assert!(matches!(
            w.auth.issue_key(w.alice.id).await,
            Err(ApiKeyError::AccountDeleted)
        ));
        assert!(matches!(
            w.auth.revoke_key(w.alice.id).await,
            Err(ApiKeyError::AccountDeleted)
        ));
        assert!(matches!(
            w.auth.by_api_key(&key).await,
            Err(AuthFailure::AccountDeleted)
        ));
    }

    #[tokio::test]
    async fn a_node_resolves_through_an_active_device_and_account() {
        let w = world().await;
        let node = "a".repeat(64);
        assert!(matches!(
            w.auth.by_node_id(&node).await,
            Err(AuthFailure::Unauthenticated)
        ));
        w.devices
            .link_device(w.alice.id, &node, None, 5)
            .await
            .unwrap();
        assert_eq!(w.auth.by_node_id(&node).await.unwrap().id, w.alice.id);

        sqlx::query("UPDATE device_nodez SET deleted_at = 6")
            .execute(&w.auth.pool)
            .await
            .unwrap();
        assert!(matches!(
            w.auth.by_node_id(&node).await,
            Err(AuthFailure::DeviceRemoved)
        ));

        sqlx::query("UPDATE device_nodez SET deleted_at = NULL")
            .execute(&w.auth.pool)
            .await
            .unwrap();
        w.accounts
            .delete_as(w.root.id, w.alice.id, 7)
            .await
            .unwrap();
        assert!(matches!(
            w.auth.by_node_id(&node).await,
            Err(AuthFailure::AccountDeleted)
        ));
    }

    #[tokio::test]
    async fn a_session_account_is_read_fresh() {
        let w = world().await;
        assert_eq!(
            w.auth.by_account(w.alice.id).await.unwrap().role,
            Role::Member
        );
        w.accounts
            .set_role_as(w.root.id, w.alice.id, Role::Admin)
            .await
            .unwrap();
        assert_eq!(
            w.auth.by_account(w.alice.id).await.unwrap().role,
            Role::Admin
        );
        assert!(matches!(
            w.auth.by_account(Uuid::new_v4()).await,
            Err(AuthFailure::Unauthenticated)
        ));
        w.accounts
            .create_account("bob", Role::Admin, 3)
            .await
            .unwrap();
        w.accounts
            .delete_as(w.root.id, w.alice.id, 9)
            .await
            .unwrap();
        assert!(matches!(
            w.auth.by_account(w.alice.id).await,
            Err(AuthFailure::AccountDeleted)
        ));
    }

    #[test]
    fn every_message_key_has_a_fluent_message() {
        let catalog = include_str!("../../i18n/en-US/haruspex.ftl");
        let keys = [
            AuthFailure::Unauthenticated.message_key(),
            AuthFailure::AccountDeleted.message_key(),
            AuthFailure::DeviceRemoved.message_key(),
            AuthFailure::Store(StoreError::NotFound).message_key(),
            ApiKeyError::AccountNotFound.message_key(),
            ApiKeyError::AccountDeleted.message_key(),
            ApiKeyError::Store(StoreError::NotFound).message_key(),
        ];
        for key in keys {
            assert!(
                catalog
                    .lines()
                    .any(|line| line.starts_with(&format!("{key} = "))),
                "missing fluent message {key}"
            );
        }
    }
}
