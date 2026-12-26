//! identity soft deletion without changing individual device state.

use super::{Identity, IdentityCompareAndSetStore};
use crate::error::StoreError;

/// update an identity's deletion state without overwriting concurrent changes.
pub async fn set_deleted_at(
    store: &dyn IdentityCompareAndSetStore,
    expected: &Identity,
    deleted_at: Option<i64>,
) -> Result<(), StoreError> {
    let mut updated = expected.clone();
    updated.deleted_at = match (expected.deleted_at, deleted_at) {
        (Some(existing), Some(_)) => Some(existing),
        (_, value) => value,
    };
    if !store
        .compare_and_set_identity(Some(expected), updated)
        .await?
    {
        return Err(StoreError::Conflict(
            "identity changed while updating deletion state; retry".to_string(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::api_key;
    use crate::identity::lookup::active_identity_for_device;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::identity::{DeviceNode, IdentityStore};
    use uuid::Uuid;

    #[tokio::test]
    async fn restore_preserves_active_and_independently_revoked_devices() {
        let store = SqliteIdentityStore::new(crate::sqlite::test_pool().await);
        let identity = Identity {
            id: Uuid::new_v4(),
            username: Some("alice".into()),
            created_at: 1,
            metadata: None,
            deleted_at: None,
        };
        store.upsert_identity(identity.clone()).await.unwrap();
        for node_id in ["active", "revoked"] {
            store
                .add_device(DeviceNode {
                    identity_id: identity.id,
                    node_id: node_id.into(),
                    instance_name: None,
                    created_at: 1,
                    last_seen_at: 1,
                    deleted_at: None,
                })
                .await
                .unwrap();
        }
        store.remove_device("revoked").await.unwrap();
        store
            .set_api_key(identity.id, Some("key".into()))
            .await
            .unwrap();

        set_deleted_at(&store, &identity, Some(10)).await.unwrap();
        let deleted = store.get_identity(identity.id).await.unwrap().unwrap();
        assert_eq!(deleted.deleted_at, Some(10));
        assert!(active_identity_for_device(&store, "active")
            .await
            .unwrap()
            .is_none());
        assert!(api_key::validate_api_key(&store, "key")
            .await
            .unwrap()
            .is_none());

        set_deleted_at(&store, &deleted, Some(20)).await.unwrap();
        assert_eq!(
            store
                .get_identity(identity.id)
                .await
                .unwrap()
                .unwrap()
                .deleted_at,
            Some(10)
        );
        set_deleted_at(&store, &deleted, None).await.unwrap();
        assert!(active_identity_for_device(&store, "active")
            .await
            .unwrap()
            .is_some());
        assert!(active_identity_for_device(&store, "revoked")
            .await
            .unwrap()
            .is_none());
        assert!(api_key::validate_api_key(&store, "key")
            .await
            .unwrap()
            .is_some());
    }

    #[tokio::test]
    async fn stale_identity_cannot_overwrite_concurrent_changes() {
        let store = SqliteIdentityStore::new(crate::sqlite::test_pool().await);
        let identity = Identity {
            id: Uuid::new_v4(),
            username: Some("alice".into()),
            created_at: 1,
            metadata: None,
            deleted_at: None,
        };
        store.upsert_identity(identity.clone()).await.unwrap();
        let mut changed = identity.clone();
        changed.metadata = Some(serde_json::json!({"changed": true}));
        store.upsert_identity(changed.clone()).await.unwrap();
        assert!(matches!(
            set_deleted_at(&store, &identity, Some(10)).await,
            Err(StoreError::Conflict(_))
        ));
        assert!(matches!(
            set_deleted_at(&store, &identity, None).await,
            Err(StoreError::Conflict(_))
        ));
        assert_eq!(
            store.get_identity(identity.id).await.unwrap(),
            Some(changed)
        );
    }
}
