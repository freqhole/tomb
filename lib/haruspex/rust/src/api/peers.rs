//! admin device (peer node) commands: list, assign, allow, reassign, remove,
//! restore and delete.
//!
//! wire types and handlers over [`ManagedDeviceStore`]. like the store, these
//! take no actor: the admin command that reaches them was already authorized.

use super::support::caller::wire_id;
use super::support::helpers::{decode, decode_or_default, parse_role, to_value, JsonResponse};
use super::support::response::Respond;
use crate::acl::Role;
use crate::device::{
    AllowDevice, AllowTarget, DeviceManagementError, DeviceWithAccount, ManagedDeviceStore,
};
use crate::identity::DeviceNode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

/// a device joined with its account (response for `peers_list_all`).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeerSummary {
    pub user_id: String,
    pub node_id: String,
    pub instance_name: Option<String>,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub username: String,
    /// lowercase role string ("root"|"admin"|"member"|"viewer")
    pub role: String,
    /// soft-delete timestamp on the device itself.
    pub deleted_at: Option<i64>,
    /// soft-delete timestamp on its account.
    pub user_deleted_at: Option<i64>,
}

impl From<DeviceWithAccount> for AdminPeerSummary {
    fn from(row: DeviceWithAccount) -> Self {
        Self {
            user_id: wire_id(row.device.identity_id),
            node_id: row.device.node_id,
            instance_name: row.device.instance_name,
            created_at: row.device.created_at,
            last_seen_at: Some(row.device.last_seen_at),
            username: row.username,
            role: row.role.to_string(),
            deleted_at: row.device.deleted_at,
            user_deleted_at: row.account_deleted_at,
        }
    }
}

/// per-account device listing (response for `peers_list_for_user`).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeerNodeSummary {
    pub user_id: String,
    pub node_id: String,
    pub instance_name: Option<String>,
    pub created_at: i64,
    pub last_seen_at: Option<i64>,
    pub deleted_at: Option<i64>,
}

impl From<DeviceNode> for AdminPeerNodeSummary {
    fn from(device: DeviceNode) -> Self {
        Self {
            user_id: wire_id(device.identity_id),
            node_id: device.node_id,
            instance_name: device.instance_name,
            created_at: device.created_at,
            last_seen_at: Some(device.last_seen_at),
            deleted_at: device.deleted_at,
        }
    }
}

/// request for `peers_list_all`. when `include_deleted` is true,
/// soft-deleted devices and devices of deleted accounts are returned.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersListAllRequest {
    pub include_deleted: Option<bool>,
}

/// request for `peers_list_for_user`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersListForUserRequest {
    pub user_id: String,
    pub include_deleted: Option<bool>,
}

/// request for `peers_remove` (soft-delete).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersRemoveRequest {
    pub user_id: String,
    pub node_id: String,
}

/// request for `peers_restore` (clear `deleted_at` on a device).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersRestoreRequest {
    pub user_id: String,
    pub node_id: String,
}

/// request for `peers_hard_delete` (permanent delete by node id).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersHardDeleteRequest {
    pub node_id: String,
}

/// response for `peers_hard_delete`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersHardDeleteResponse {
    pub deleted_rows: u64,
}

/// request for `peers_reassign_user`: moves a device to a different account
/// and clears its soft-delete state.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersReassignUserRequest {
    pub node_id: String,
    pub user_id: String,
}

/// request for `peers_allow`. if `user_id` is set, links to that account;
/// otherwise reuses the node's active owner or creates an account. matching
/// names never link.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersAllowRequest {
    pub node_id: String,
    pub user_id: Option<String>,
    pub username: Option<String>,
    /// "admin"|"member"|"viewer" (the least privileged role when absent)
    pub role: Option<String>,
}

/// response for `peers_allow`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminPeersAllowResponse {
    pub user_id: String,
    pub username: String,
    pub node_id: String,
    pub created_user: bool,
}

/// request for `users_add_peer_node`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersAddPeerNodeRequest {
    pub user_id: String,
    pub node_id: String,
    pub instance_name: Option<String>,
}

/// request for `users_remove_peer_node`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersRemovePeerNodeRequest {
    pub user_id: String,
    pub node_id: String,
}

/// request for `users_hard_delete_peer_node`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AdminUsersHardDeletePeerNodeRequest {
    pub user_id: String,
    pub node_id: String,
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

/// a client's user id names an account only when it is an id.
fn account(user_id: &str) -> Result<Uuid, DeviceManagementError> {
    Uuid::parse_str(user_id).map_err(|_| DeviceManagementError::AccountNotFound)
}

pub struct PeerAdmin<'a, D> {
    pub devices: &'a D,
}

impl<D: ManagedDeviceStore> PeerAdmin<'_, D> {
    pub async fn list_for_user(&self, args: Value) -> JsonResponse {
        let request: AdminPeersListForUserRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        // an id that names no account has no devices
        let devices = match Uuid::parse_str(&request.user_id) {
            Ok(id) => {
                self.devices
                    .list_for_account(id, request.include_deleted.unwrap_or(false))
                    .await
            }
            Err(_) => Ok(Vec::new()),
        };
        to_value(
            devices
                .map(|devices| {
                    devices
                        .into_iter()
                        .map(AdminPeerNodeSummary::from)
                        .collect::<Vec<_>>()
                })
                .respond("Peer nodes retrieved"),
        )
    }

    pub async fn list_all(&self, args: Value) -> JsonResponse {
        let request: AdminPeersListAllRequest = match decode_or_default(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        to_value(
            self.devices
                .list_all(request.include_deleted.unwrap_or(false))
                .await
                .map(|rows| {
                    rows.into_iter()
                        .map(AdminPeerSummary::from)
                        .collect::<Vec<_>>()
                })
                .respond("Peer nodes retrieved"),
        )
    }

    /// soft-delete a device. `users_remove_peer_node` and `peers_remove`
    /// share it.
    pub async fn remove(&self, args: Value) -> JsonResponse {
        let request: AdminPeersRemoveRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let removed = match account(&request.user_id) {
            Ok(id) => {
                self.devices
                    .remove_device(id, &request.node_id, now())
                    .await
            }
            Err(error) => Err(error),
        };
        to_value(removed.respond("Peer node removed"))
    }

    pub async fn restore(&self, args: Value) -> JsonResponse {
        let request: AdminPeersRestoreRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let restored = match account(&request.user_id) {
            Ok(id) => self.devices.restore_device(id, &request.node_id).await,
            Err(error) => Err(error),
        };
        to_value(restored.respond("Peer node restored"))
    }

    /// permanently delete a node, whoever holds it.
    pub async fn hard_delete(&self, args: Value) -> JsonResponse {
        let request: AdminPeersHardDeleteRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        to_value(
            self.devices
                .delete_node(&request.node_id)
                .await
                .map(|deleted_rows| AdminPeersHardDeleteResponse { deleted_rows })
                .respond("Peer node hard-deleted"),
        )
    }

    /// permanently delete a device the account holds.
    pub async fn hard_delete_for_user(&self, args: Value) -> JsonResponse {
        let request: AdminUsersHardDeletePeerNodeRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let deleted = match account(&request.user_id) {
            Ok(id) => self.devices.delete_device(id, &request.node_id).await,
            Err(error) => Err(error),
        };
        to_value(deleted.respond("Peer node hard-deleted"))
    }

    pub async fn reassign_user(&self, args: Value) -> JsonResponse {
        let request: AdminPeersReassignUserRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let moved = match account(&request.user_id) {
            Ok(id) => self.devices.reassign_device(&request.node_id, id).await,
            Err(error) => Err(error),
        };
        to_value(moved.respond("Peer node reassigned"))
    }

    /// link a device to an account, or bring back one it already held.
    pub async fn add_for_user(&self, args: Value) -> JsonResponse {
        let request: AdminUsersAddPeerNodeRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let assigned = match account(&request.user_id) {
            Ok(id) => {
                self.devices
                    .assign_device(
                        id,
                        &request.node_id,
                        request.instance_name.as_deref(),
                        now(),
                    )
                    .await
            }
            Err(error) => Err(error),
        };
        to_value(
            assigned
                .map(AdminPeerNodeSummary::from)
                .respond("Peer node assigned"),
        )
    }

    /// allow a device by linking (or creating) an account with the given role.
    pub async fn allow(&self, args: Value) -> JsonResponse {
        let request: AdminPeersAllowRequest = match decode(args) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let role = match request.role.as_deref().map(parse_role).transpose() {
            Ok(role) => role.unwrap_or_else(Role::least_privileged),
            Err(refused) => return refused,
        };
        let target = match request.user_id.as_deref().map(account).transpose() {
            Ok(Some(id)) => AllowTarget::Account(id),
            Ok(None) => AllowTarget::OwnerOrNew {
                username: request.username.clone(),
            },
            Err(error) => return to_value(Err::<(), _>(error).respond("")),
        };
        let allowed = self
            .devices
            .allow_device(
                &AllowDevice {
                    node_id: request.node_id.clone(),
                    target,
                    role,
                },
                now(),
            )
            .await;
        to_value(
            allowed
                .map(|allowed| AdminPeersAllowResponse {
                    user_id: wire_id(allowed.account.id),
                    username: allowed.account.username,
                    node_id: request.node_id,
                    created_user: allowed.created_account,
                })
                .respond("peer node linked"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::sqlite::SqliteAccountStore;
    use crate::account::{AccountStore, ManagedAccountStore};
    use crate::api::Caller;
    use crate::device::sqlite::SqliteDeviceStore;
    use serde_json::json;

    const NODE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    async fn world() -> (SqliteDeviceStore, String, String) {
        let pool = crate::sqlite::test_pool().await;
        let accounts = SqliteAccountStore::new(pool.clone());
        accounts.bootstrap_root("freqroot", 1).await.unwrap();
        let alice = accounts
            .create_account("alice", Role::Member, 2)
            .await
            .unwrap();
        let root = accounts.first_root().await.unwrap().unwrap();
        let _ = Caller::new(wire_id(root.id), "freqroot", Role::Root);
        (
            SqliteDeviceStore::new(pool),
            wire_id(alice.id),
            wire_id(root.id),
        )
    }

    #[tokio::test]
    async fn a_device_is_assigned_listed_removed_restored_and_deleted() {
        let (devices, alice, root) = world().await;
        let api = PeerAdmin { devices: &devices };

        let assigned = api
            .add_for_user(json!({ "user_id": alice, "node_id": NODE, "instance_name": "phone" }))
            .await;
        assert!(assigned.success, "{assigned:?}");
        assert_eq!(assigned.data.unwrap()["user_id"], alice.as_str());

        let all = api.list_all(Value::Null).await.data.unwrap();
        assert_eq!(all[0]["username"], "alice");
        assert_eq!(all[0]["role"], "member");

        let args = json!({ "user_id": alice, "node_id": NODE });
        assert!(api.remove(args.clone()).await.success);
        assert!(api
            .list_all(Value::Null)
            .await
            .data
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty());
        let shown = api
            .list_for_user(json!({ "user_id": alice, "include_deleted": true }))
            .await;
        assert!(shown.data.unwrap()[0]["deleted_at"].is_number());
        assert!(api.restore(args).await.success);

        let root_refused = api
            .add_for_user(json!({ "user_id": root, "node_id": NODE }))
            .await;
        assert_eq!(root_refused.errors[0].error_type, "root_protected");

        let deleted = api.hard_delete(json!({ "node_id": NODE })).await;
        assert_eq!(deleted.data.unwrap()["deleted_rows"], 1);
    }

    #[tokio::test]
    async fn allow_creates_an_account_with_the_least_privileged_role_by_default() {
        let (devices, _, _) = world().await;
        let api = PeerAdmin { devices: &devices };

        let allowed = api
            .allow(json!({ "node_id": NODE, "username": "pi" }))
            .await;
        let data = allowed.data.unwrap();
        assert_eq!(data["username"], "pi");
        assert_eq!(data["created_user"], true);

        let again = api.allow(json!({ "node_id": NODE })).await.data.unwrap();
        assert_eq!(again["created_user"], false);
        assert_eq!(again["username"], "pi");

        assert_eq!(
            api.allow(json!({ "node_id": "short" })).await.errors[0].error_type,
            "invalid_node_id"
        );
        assert_eq!(
            api.list_for_user(json!({ "user_id": "nobody" }))
                .await
                .data
                .unwrap(),
            json!([])
        );
    }
}
