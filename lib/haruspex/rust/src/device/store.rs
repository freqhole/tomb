//! checked device operations: contracts and errors.

use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

use crate::account::{Account, AccountManagementError};
use crate::acl::Role;
use crate::error::StoreError;
use crate::identity::DeviceNode;

/// a device with the account that holds it.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceWithAccount {
    pub device: DeviceNode,
    pub username: String,
    pub role: Role,
    pub account_deleted_at: Option<i64>,
}

/// who an allowed node should belong to.
#[derive(Debug, Clone)]
pub enum AllowTarget {
    /// link to this existing account.
    Account(Uuid),
    /// reuse the account that already holds the node, or create one.
    OwnerOrNew { username: Option<String> },
}

#[derive(Debug, Clone)]
pub struct AllowDevice {
    pub node_id: String,
    pub target: AllowTarget,
    /// role for an account created by this call; never `Root`.
    pub role: Role,
}

#[derive(Debug, Clone)]
pub struct AllowedDevice {
    pub account: Account,
    pub device: DeviceNode,
    pub created_account: bool,
}

/// why a checked device operation was refused. `error_type` is a stable
/// snake_case code and `message_key` names the Fluent message for a person.
#[derive(Debug, Error)]
pub enum DeviceManagementError {
    /// the account does not exist.
    #[error("account not found")]
    AccountNotFound,
    /// the account exists but is deleted.
    #[error("account is deleted")]
    AccountDeleted,
    #[error("devices cannot be assigned to the root account")]
    RootProtected,
    #[error("a new account cannot have the root role")]
    RootNotGrantable,
    #[error("a node id is 64 hexadecimal characters")]
    InvalidNodeId,
    #[error("device not found")]
    DeviceNotFound,
    /// the node is already held by another account, or by a deleted device
    /// that must be restored or removed first.
    #[error("this node is already registered")]
    NodeAlreadyRegistered,
    #[error(transparent)]
    Account(#[from] AccountManagementError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl DeviceManagementError {
    pub fn error_type(&self) -> &'static str {
        match self {
            Self::AccountNotFound => "account_not_found",
            Self::AccountDeleted => "account_deleted",
            Self::RootProtected => "root_protected",
            Self::RootNotGrantable => "root_not_grantable",
            Self::InvalidNodeId => "invalid_node_id",
            Self::DeviceNotFound => "device_not_found",
            Self::NodeAlreadyRegistered => "node_already_registered",
            Self::Account(error) => error.error_type(),
            Self::Store(_) => "device_store_failed",
        }
    }

    pub fn message_key(&self) -> &'static str {
        match self {
            Self::AccountNotFound => "error-account-not-found",
            Self::AccountDeleted => "error-account-deleted",
            Self::RootProtected => "error-device-root-protected",
            Self::RootNotGrantable => "error-root-not-grantable",
            Self::InvalidNodeId => "error-invalid-node-id",
            Self::DeviceNotFound => "error-device-not-found",
            Self::NodeAlreadyRegistered => "error-node-already-registered",
            Self::Account(error) => error.message_key(),
            Self::Store(_) => "error-device-store-failed",
        }
    }
}

/// checked device operations. none of them takes an actor: callers authorize
/// the request (an admin command, a transport-authenticated node, a trusted
/// flow) and these enforce what is true of devices whoever asks.
#[async_trait]
pub trait ManagedDeviceStore: Send + Sync {
    /// link a node to an active account, or refresh a node it already holds
    /// (clearing a soft deletion). a node held by another account is
    /// `NodeAlreadyRegistered`.
    async fn link_device(
        &self,
        account: Uuid,
        node_id: &str,
        instance_name: Option<&str>,
        now: i64,
    ) -> Result<DeviceNode, DeviceManagementError>;
    /// `link_device` for an admin assigning a node: the root account is
    /// refused.
    async fn assign_device(
        &self,
        account: Uuid,
        node_id: &str,
        instance_name: Option<&str>,
        now: i64,
    ) -> Result<DeviceNode, DeviceManagementError>;
    /// move an existing node to another active, non-root account and clear
    /// its soft deletion.
    async fn reassign_device(
        &self,
        node_id: &str,
        account: Uuid,
    ) -> Result<(), DeviceManagementError>;
    /// admin "allow this node": validate the node id, then link it to the
    /// target account, creating the account when asked to, all in one
    /// transaction so a failed link never leaves a new account behind.
    async fn allow_device(
        &self,
        request: &AllowDevice,
        now: i64,
    ) -> Result<AllowedDevice, DeviceManagementError>;
    /// the devices of one account, most recently seen first.
    async fn list_for_account(
        &self,
        account: Uuid,
        include_deleted: bool,
    ) -> Result<Vec<DeviceNode>, DeviceManagementError>;
    /// every device with its account, most recently seen first. without
    /// `include_deleted`, deleted devices and devices of deleted accounts are
    /// left out.
    async fn list_all(
        &self,
        include_deleted: bool,
    ) -> Result<Vec<DeviceWithAccount>, DeviceManagementError>;
    /// whether any active device belongs to an active account.
    async fn has_active_devices(&self) -> Result<bool, DeviceManagementError>;
    /// soft-delete an account's device. its node id stays reserved, and
    /// nothing happens if the account does not hold it.
    async fn remove_device(
        &self,
        account: Uuid,
        node_id: &str,
        now: i64,
    ) -> Result<(), DeviceManagementError>;
    /// bring back a soft-deleted device the account holds.
    async fn restore_device(
        &self,
        account: Uuid,
        node_id: &str,
    ) -> Result<(), DeviceManagementError>;
    /// permanently delete a device the account holds, freeing its node id.
    async fn delete_device(
        &self,
        account: Uuid,
        node_id: &str,
    ) -> Result<(), DeviceManagementError>;
    /// permanently delete a node whoever holds it; returns rows deleted.
    async fn delete_node(&self, node_id: &str) -> Result<u64, DeviceManagementError>;
    /// record that an active device was just seen.
    async fn touch_device(&self, node_id: &str, now: i64) -> Result<(), DeviceManagementError>;
}
