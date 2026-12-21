//! knock commands: a peer asks for access, an admin decides.
//!
//! wire types and handlers over [`ManagedKnockStore`]. an app supplies the
//! store, its default role, and what to do when a knock is created or
//! accepted (notify admins, tell the requester).

use super::support::caller::Caller;
use super::support::helpers::{decode, decode_or_default, to_value, JsonResponse};
use super::support::response::{ApiResponse, Respond};
use crate::account::AccountManagementError;
use crate::acl::Role;
use crate::knock::{
    AcceptKnock, KnockManagementError, KnockRecord, KnockScope, KnockStatus as StoreStatus,
    KnockStore, ManagedKnockStore,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;
use uuid::Uuid;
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
pub struct KnockApi<'a, K> {
    pub knocks: &'a K,
    /// the role an accepted knock gets when the admin names none or an
    /// unknown one
    pub default_role: Role,
    pub events: &'a dyn KnockEvents,
    /// app-owned account-knock retry interval in seconds.
    pub retry_after_seconds: i64,
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn knock_id(id: &str) -> Result<Uuid, KnockManagementError> {
    Uuid::parse_str(id).map_err(|_| KnockManagementError::NotFound)
}

impl<K: ManagedKnockStore + KnockStore> KnockApi<'_, K> {
    /// a knock from a peer; a node that already knocked gets its knock back.
    pub async fn create(
        &self,
        node_id: &str,
        request: CreateKnockRequest,
    ) -> ApiResponse<KnockRequest> {
        match self
            .knocks
            .submit_with_retry(
                node_id,
                &request.username,
                &request.message,
                now(),
                self.retry_after_seconds,
            )
            .await
        {
            Ok((record, false)) => ApiResponse::success("existing knock request", record.into()),
            Ok((record, true)) => {
                let knock = KnockRequest::from(record);
                self.events.created(&knock);
                ApiResponse::success("knock request created", knock)
            }
            Err(error) => Err::<KnockRequest, _>(error).respond(""),
        }
    }

    /// the status of the knock a node made (pending when it made none).
    pub async fn status(&self, node_id: &str) -> ApiResponse<KnockStatusResponse> {
        let status = self.knocks.status_for_node(node_id).await;
        match status {
            Ok(Some(status)) => {
                let status = KnockStatus::from(status);
                ApiResponse::success(
                    "knock status found",
                    KnockStatusResponse {
                        status,
                        processed: status != KnockStatus::Pending,
                    },
                )
            }
            Ok(None) => ApiResponse::success(
                "no knock found",
                KnockStatusResponse {
                    status: KnockStatus::Pending,
                    processed: false,
                },
            ),
            Err(error) => Err::<KnockStatusResponse, _>(error).respond(""),
        }
    }

    /// pending knocks, or all of them, flagged when from a deleted device.
    pub async fn list(&self, include_all: bool) -> ApiResponse<Vec<KnockRequest>> {
        self.knocks
            .list(include_all)
            .await
            .map(|listed| {
                listed
                    .into_iter()
                    .map(|knock| KnockRequest {
                        from_deleted_peer: Some(knock.from_deleted_peer),
                        deleted_user_username: knock.deleted_account_username,
                        ..KnockRequest::from(knock.record)
                    })
                    .collect()
            })
            .respond("knock list retrieved")
    }

    pub async fn get(&self, id: &str) -> ApiResponse<KnockRequest> {
        let found = match knock_id(id) {
            Ok(id) => self
                .knocks
                .get_knock(id)
                .await
                .map_err(KnockManagementError::from),
            Err(error) => Err(error),
        };
        found
            .and_then(|record| record.ok_or(KnockManagementError::NotFound))
            .map(KnockRequest::from)
            .respond("knock found")
    }

    /// accept a pending knock: create or link the account and the device.
    pub async fn accept(
        &self,
        id: &str,
        request: ProcessKnockRequest,
        admin: &str,
    ) -> ApiResponse<KnockRequest> {
        let prepared = knock_id(id).and_then(|id| {
            let link_account = request
                .user_id
                .as_deref()
                .map(|user_id| {
                    Uuid::parse_str(user_id).map_err(|_| {
                        KnockManagementError::Account(AccountManagementError::NotFound)
                    })
                })
                .transpose()?;
            Ok((id, link_account))
        });
        let accepted = match prepared {
            Ok((id, link_account)) => {
                self.knocks
                    .accept(
                        id,
                        &AcceptKnock {
                            link_account,
                            username: request.username,
                            role: request.role.parse().unwrap_or(self.default_role),
                        },
                        admin,
                        now(),
                    )
                    .await
            }
            Err(error) => Err(error),
        };
        accepted
            .map(|accepted| KnockRequest::from(accepted.record))
            .inspect(|knock| self.events.accepted(knock))
            .respond("knock accepted")
    }

    pub async fn reject(&self, id: &str, admin: &str) -> ApiResponse<KnockRequest> {
        let rejected = match knock_id(id) {
            Ok(id) => self.knocks.reject(id, admin, now()).await,
            Err(error) => Err(error),
        };
        rejected.map(KnockRequest::from).respond("knock rejected")
    }

    /// delete a knock, which lets its node knock again.
    pub async fn delete(&self, id: &str) -> ApiResponse<()> {
        let deleted = match knock_id(id) {
            Ok(id) => self.knocks.delete(id).await,
            Err(error) => Err(error),
        };
        deleted.respond("knock deleted")
    }

    /// reject every pending knock.
    pub async fn reject_all(&self, admin: &str) -> ApiResponse<KnocksRejectAllResponse> {
        self.knocks
            .reject_all(admin, now())
            .await
            .map(|rejected| KnocksRejectAllResponse {
                rejected: rejected as u32,
            })
            .respond_with(|all| format!("rejected {} knocks", all.rejected))
    }

    pub async fn create_json(&self, body: Value) -> JsonResponse {
        let request: KnockBody = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let create = CreateKnockRequest {
            username: request.username,
            message: request.message.unwrap_or_default(),
        };
        to_value(self.create(&request.node_id, create).await)
    }

    pub async fn status_json(&self, body: Value) -> JsonResponse {
        match decode::<NodeBody>(body) {
            Ok(request) => to_value(self.status(&request.node_id).await),
            Err(refused) => refused,
        }
    }

    pub async fn list_json(&self, body: Value, include_all: bool) -> JsonResponse {
        let request: ListBody = decode_or_default(body).unwrap_or_default();
        to_value(
            self.list(include_all || request.include_all.unwrap_or(false))
                .await,
        )
    }

    pub async fn get_json(&self, body: Value) -> JsonResponse {
        match decode::<GetKnockRequest>(body) {
            Ok(request) => to_value(self.get(&request.id).await),
            Err(refused) => refused,
        }
    }

    pub async fn accept_json(&self, caller: &Caller, body: Value) -> JsonResponse {
        let request: AcceptKnockRequest = match decode(body) {
            Ok(request) => request,
            Err(refused) => return refused,
        };
        let process = ProcessKnockRequest {
            username: request.username,
            role: request
                .role
                .unwrap_or_else(|| self.default_role.to_string()),
            user_id: request.user_id,
        };
        to_value(self.accept(&request.id, process, &caller.user_id).await)
    }

    pub async fn reject_json(&self, caller: &Caller, body: Value) -> JsonResponse {
        match decode::<RejectKnockRequest>(body) {
            Ok(request) => to_value(self.reject(&request.id, &caller.user_id).await),
            Err(refused) => refused,
        }
    }

    pub async fn delete_json(&self, body: Value) -> JsonResponse {
        match decode::<DeleteKnockRequest>(body) {
            Ok(request) => to_value(self.delete(&request.id).await),
            Err(refused) => refused,
        }
    }
}
