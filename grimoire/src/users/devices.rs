use crate::database;
use crate::response::{GrimoireResponse, Respond};
use crate::users::accounts::identity_id_for_user;
use crate::users::models::UserPeerNode;
use haruspex::device::{DeviceManagementError, ManagedDeviceStore};
use haruspex::error::StoreError;
use time::OffsetDateTime;
use uuid::Uuid;

/// open the haruspex device store.
pub(crate) async fn managed_devices(
) -> Result<haruspex::device::sqlite::SqliteDeviceStore, DeviceManagementError> {
    let pool = database::connect_haruspex().await.map_err(|error| {
        DeviceManagementError::Store(StoreError::Conflict(format!(
            "failed to open the device store: {error}"
        )))
    })?;
    Ok(haruspex::device::sqlite::SqliteDeviceStore::new(pool))
}

fn device_account_id(user_id: &str) -> Result<Uuid, DeviceManagementError> {
    identity_id_for_user(user_id).ok_or(DeviceManagementError::AccountNotFound)
}

/// haruspex has no separate device creation timestamp; `last_seen_at` is exact
/// for a new device and drifts only after it has been touched.
fn device_to_peer_node(device: haruspex::identity::DeviceNode, user_id: &str) -> UserPeerNode {
    UserPeerNode {
        user_id: user_id.to_string(),
        node_id: device.node_id,
        instance_name: device.instance_name,
        metadata: None,
        created_at: device.last_seen_at,
        last_seen_at: Some(device.last_seen_at),
        deleted_at: device.deleted_at,
    }
}

/// link a node to an active account.
pub async fn upsert_peer_node(
    user_id: &str,
    node_id: &str,
    instance_name: Option<&str>,
) -> GrimoireResponse<UserPeerNode> {
    let result = async {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        let device = managed_devices()
            .await?
            .link_device(device_account_id(user_id)?, node_id, instance_name, now)
            .await?;
        Ok::<_, DeviceManagementError>(device_to_peer_node(device, user_id))
    }
    .await;
    result.respond("Peer node upserted")
}

/// add or update a peer node for p2p authentication.
pub async fn add_peer_node(
    user_id: &str,
    node_id: &str,
    instance_name: Option<&str>,
) -> GrimoireResponse<UserPeerNode> {
    upsert_peer_node(user_id, node_id, instance_name).await
}

/// soft-delete a peer node; its node id remains reserved.
pub async fn remove_peer_node(user_id: &str, node_id: &str) -> GrimoireResponse<()> {
    let result = async {
        let now = OffsetDateTime::now_utc().unix_timestamp();
        managed_devices()
            .await?
            .remove_device(device_account_id(user_id)?, node_id, now)
            .await
    }
    .await;
    result.respond("Peer node removed")
}
