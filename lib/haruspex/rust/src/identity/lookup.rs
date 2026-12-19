//! identity lookup for authenticated devices.

use super::{Identity, IdentityStore};
use crate::error::StoreError;

/// resolve an active device to its active identity.
pub async fn active_identity_for_device(
    identities: &dyn IdentityStore,
    node_id: &str,
) -> Result<Option<Identity>, StoreError> {
    let device = match identities.resolve_device(node_id).await? {
        Some(device) if device.deleted_at.is_none() => device,
        _ => return Ok(None),
    };
    Ok(identities
        .get_identity(device.identity_id)
        .await?
        .filter(|identity| identity.deleted_at.is_none()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::identity::DeviceNode;
    use uuid::Uuid;

    #[tokio::test]
    async fn lookup_requires_active_device_and_identity() {
        let identities = SqliteIdentityStore::new(crate::sqlite::test_pool().await);
        let mut identity = Identity {
            id: Uuid::new_v4(),
            username: Some("alice".into()),
            created_at: 1,
            metadata: None,
            deleted_at: None,
        };
        identities.upsert_identity(identity.clone()).await.unwrap();
        identities
            .add_device(DeviceNode {
                identity_id: identity.id,
                node_id: "peer".into(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();

        assert_eq!(
            active_identity_for_device(&identities, "peer")
                .await
                .unwrap(),
            Some(identity.clone())
        );
        assert!(active_identity_for_device(&identities, "unknown")
            .await
            .unwrap()
            .is_none());
        identities.remove_device("peer").await.unwrap();
        assert!(active_identity_for_device(&identities, "peer")
            .await
            .unwrap()
            .is_none());
        identities
            .add_device(DeviceNode {
                identity_id: identity.id,
                node_id: "peer".into(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 2,
                deleted_at: None,
            })
            .await
            .unwrap();
        identity.deleted_at = Some(3);
        identities.upsert_identity(identity).await.unwrap();
        assert!(active_identity_for_device(&identities, "peer")
            .await
            .unwrap()
            .is_none());
    }
}
