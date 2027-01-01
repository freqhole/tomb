//! knock commands: a peer asks for access, an admin decides.
//!
//! wire types and handlers over [`crate::knock::ManagedKnockStore`]. an app supplies the
//! store, its default role, and what to do when a knock is created or
//! accepted (notify admins, tell the requester).

mod handlers;

use crate::acl::Role;
use crate::knock::{KnockRecord, KnockScope, KnockStatus as StoreStatus};
use serde::{Deserialize, Serialize};
use zod_gen::ZodSchema as ZodSchemaTrait;
use zod_gen_derive::ZodSchema;

/// knock request status
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnockStatus {
    Pending,
    Accepted,
    Rejected,
}

impl ZodSchemaTrait for KnockStatus {
    fn zod_schema() -> String {
        r#"z.union([z.literal("pending"), z.literal("accepted"), z.literal("rejected")])"#
            .to_string()
    }
}

impl std::fmt::Display for KnockStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            KnockStatus::Pending => "pending",
            KnockStatus::Accepted => "accepted",
            KnockStatus::Rejected => "rejected",
        })
    }
}

impl From<StoreStatus> for KnockStatus {
    fn from(status: StoreStatus) -> Self {
        match status {
            StoreStatus::Pending => KnockStatus::Pending,
            StoreStatus::Accepted => KnockStatus::Accepted,
            StoreStatus::Denied => KnockStatus::Rejected,
        }
    }
}

/// knock request for API responses
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnockRequest {
    pub id: String,
    pub node_id: String,
    pub username: String,
    pub message: String,
    pub status: KnockStatus,
    pub created_at: i64,
    pub processed_at: Option<i64>,
    pub processed_by: Option<String>,
    /// true when this knock's `node_id` belongs to a device that has been
    /// soft-deleted (alone, or with its account). the admin ui surfaces this
    /// so the operator restores the device or account before accepting,
    /// rather than silently creating a new account for an old device.
    /// populated by `list`; other accessors leave it `None`.
    #[serde(default)]
    pub from_deleted_peer: Option<bool>,
    /// when `from_deleted_peer` is true, the username of the soft-deleted
    /// account the device belongs to.
    #[serde(default)]
    pub deleted_user_username: Option<String>,
}

impl From<KnockRecord> for KnockRequest {
    fn from(record: KnockRecord) -> Self {
        let username = match record.scope {
            KnockScope::Account { requested_username } => requested_username.unwrap_or_default(),
            KnockScope::Browse | KnockScope::Resource { .. } => String::new(),
        };
        Self {
            id: record.id.to_string(),
            node_id: record.node_id,
            username,
            message: record.message,
            status: record.status.into(),
            created_at: record.created_at,
            processed_at: record.processed_at,
            processed_by: record.processed_by,
            from_deleted_peer: None,
            deleted_user_username: None,
        }
    }
}

/// payload sent by a remote peer when a device link completes
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct DeviceLinkedCallbackRequest {
    pub peer_addr: String,
    pub server_name: String,
}

/// payload sent by a remote peer when a knock request is accepted
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnockAcceptedCallbackRequest {
    pub peer_addr: String,
    pub server_name: String,
}

/// request to create a knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct CreateKnockRequest {
    pub username: String,
    pub message: String,
}

/// request to accept a knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ProcessKnockRequest {
    /// optional username override (defaults to the knock's username)
    pub username: Option<String>,
    /// role to assign: "viewer", "member", "admin"
    pub role: String,
    /// optional existing user_id to link instead of creating a new account
    pub user_id: Option<String>,
}

/// response for knock status check
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnockStatusResponse {
    pub status: KnockStatus,
    /// true if the knock has been processed (accepted or rejected)
    pub processed: bool,
}

/// the public knock a peer makes: `POST /api/knock`.
#[derive(Debug, Clone, Deserialize)]
struct KnockBody {
    node_id: String,
    username: String,
    message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct NodeBody {
    node_id: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct ListBody {
    include_all: Option<bool>,
}

/// get a specific knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct GetKnockRequest {
    pub id: String,
}

/// accept a knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct AcceptKnockRequest {
    pub id: String,
    pub username: Option<String>,
    pub role: Option<String>,
    pub user_id: Option<String>,
}

/// reject a knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct RejectKnockRequest {
    pub id: String,
}

/// delete a knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct DeleteKnockRequest {
    pub id: String,
}

/// request for `knocks_accept` (the admin command; `knock_id` matches the
/// wire format charnel already sends).
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnocksAcceptRequest {
    pub knock_id: String,
    /// role to assign: "viewer", "member", or "admin"
    pub role: String,
    /// optional username override (defaults to the knock's username)
    pub username: Option<String>,
    /// optional existing user_id to link instead of creating a new account
    pub user_id: Option<String>,
}

/// request for `knocks_reject`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnocksRejectRequest {
    pub knock_id: String,
}

/// request for `knocks_delete`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnocksDeleteRequest {
    pub knock_id: String,
}

/// response for `knocks_reject_all`.
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnocksRejectAllResponse {
    pub rejected: u32,
}

/// what an app does when a knock is made or accepted.
pub trait KnockEvents: Send + Sync {
    /// a new knock was recorded (not a repeat of an existing one).
    fn created(&self, knock: &KnockRequest);
    /// a knock was accepted: tell the requester.
    fn accepted(&self, knock: &KnockRequest);
}

/// the app's side of knock handling.
pub struct KnockApi<'a, K: ?Sized> {
    pub knocks: &'a K,
    /// the role an accepted knock gets when the admin names none or an
    /// unknown one
    pub default_role: Role,
    pub events: &'a dyn KnockEvents,
    /// app-owned account-knock retry interval in seconds.
    pub retry_after_seconds: i64,
}
