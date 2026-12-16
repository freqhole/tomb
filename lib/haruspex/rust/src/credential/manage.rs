//! passkey management for an account: list, rename and delete, always scoped
//! to the owning account so a row id from another account changes nothing.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::sqlite::SqliteCredentialStore;
use super::store::{CredentialManagementStore, CredentialStore};
use crate::error::StoreError;

/// what an account sees of one of its passkeys. the credential data itself is
/// never exposed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PasskeySummary {
    /// the row id, used to rename or delete.
    pub id: String,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub name: Option<String>,
}

#[async_trait]
pub trait PasskeyManagement: Send + Sync {
    /// the account's active passkeys, most recent first.
    async fn list_passkeys(&self, account: Uuid) -> Result<Vec<PasskeySummary>, StoreError>;
    /// set or clear (`None` or empty) a passkey's name.
    async fn rename_passkey(
        &self,
        account: Uuid,
        passkey_id: &str,
        name: Option<&str>,
    ) -> Result<(), StoreError>;
    async fn delete_passkey(&self, account: Uuid, passkey_id: &str) -> Result<(), StoreError>;
    /// record that a passkey was just used to authenticate.
    async fn touch_passkey(&self, credential_id: &[u8], now: i64) -> Result<(), StoreError>;
}

#[async_trait]
impl PasskeyManagement for SqliteCredentialStore {
    async fn list_passkeys(&self, account: Uuid) -> Result<Vec<PasskeySummary>, StoreError> {
        Ok(self
            .list_for_identity(account)
            .await?
            .into_iter()
            .map(|credential| PasskeySummary {
                id: credential.id,
                created_at: credential.created_at,
                last_used_at: credential.last_used_at,
                name: credential.name,
            })
            .collect())
    }

    async fn rename_passkey(
        &self,
        account: Uuid,
        passkey_id: &str,
        name: Option<&str>,
    ) -> Result<(), StoreError> {
        self.rename_for_identity(
            account,
            passkey_id,
            name.filter(|name| !name.is_empty()).map(str::to_string),
        )
        .await
    }

    async fn delete_passkey(&self, account: Uuid, passkey_id: &str) -> Result<(), StoreError> {
        self.remove_for_identity(account, passkey_id).await
    }

    async fn touch_passkey(&self, credential_id: &[u8], now: i64) -> Result<(), StoreError> {
        self.touch_last_used(credential_id, now).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credential::Credential;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::identity::{Identity, IdentityStore};

    async fn setup() -> (SqliteCredentialStore, Uuid, Uuid) {
        let pool = crate::sqlite::test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let mut ids = Vec::new();
        for name in ["alice", "bob"] {
            let id = Uuid::new_v4();
            identities
                .upsert_identity(Identity {
                    id,
                    username: Some(name.into()),
                    created_at: 1,
                    metadata: None,
                    deleted_at: None,
                })
                .await
                .unwrap();
            ids.push(id);
        }
        (SqliteCredentialStore::new(pool), ids[0], ids[1])
    }

    async fn add(store: &SqliteCredentialStore, identity: Uuid, n: u8, at: i64) -> String {
        store
            .add_credential(Credential {
                id: format!("row-{n}"),
                identity_id: identity,
                credential_id: vec![n],
                credential_data: serde_json::json!({ "n": n }),
                name: Some(format!("key {n}")),
                created_at: at,
                last_used_at: None,
                deleted_at: None,
            })
            .await
            .unwrap()
            .id
    }

    #[tokio::test]
    async fn management_is_scoped_to_the_owning_account() {
        let (store, alice, bob) = setup().await;
        let mine = add(&store, alice, 1, 10).await;
        let theirs = add(&store, bob, 2, 20).await;

        store
            .rename_passkey(alice, &theirs, Some("hijack"))
            .await
            .unwrap();
        store.delete_passkey(alice, &theirs).await.unwrap();
        let bobs = store.list_passkeys(bob).await.unwrap();
        assert_eq!(bobs.len(), 1);
        assert_eq!(bobs[0].name.as_deref(), Some("key 2"));

        store
            .rename_passkey(alice, &mine, Some("laptop"))
            .await
            .unwrap();
        assert_eq!(
            store.list_passkeys(alice).await.unwrap()[0].name.as_deref(),
            Some("laptop")
        );
        store.rename_passkey(alice, &mine, Some("")).await.unwrap();
        assert_eq!(store.list_passkeys(alice).await.unwrap()[0].name, None);

        store.delete_passkey(alice, &mine).await.unwrap();
        assert!(store.list_passkeys(alice).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn touching_a_passkey_records_its_last_use() {
        let (store, alice, _) = setup().await;
        add(&store, alice, 1, 10).await;
        store.touch_passkey(&[1], 99).await.unwrap();
        assert_eq!(
            store.list_passkeys(alice).await.unwrap()[0].last_used_at,
            Some(99)
        );
    }
}
