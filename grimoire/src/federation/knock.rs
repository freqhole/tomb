//! knock requests - P2P access request management
//!
//! allows unknown peers to request access by "knocking" with a username and message.
//! admins can approve or reject requests via CLI or tauri wizard.
//!
//! the knock lifecycle itself (dedup, decision log, pending/accepted/denied
//! status) lives in haruspex's `KnockStore`/`SqliteKnockStore`, backed by
//! haruspex's own database (see `database::connect_haruspex`). this module
//! adapts that shared store onto grimoire's wire types (`KnockRequest`,
//! `KnockStatus`, ...) and uses the shared account acceptance policy.

use crate::database;
use crate::error::{GrimoireError, GrimoireResult};
use crate::events::{emit, GrimoireEvent};
use crate::response::GrimoireResponse;
use crate::users::accounts::identity_id_for_user;
use haruspex::acl::Role;
use haruspex::knock::sqlite::SqliteKnockStore;
use haruspex::knock::{
    AcceptKnock, KnockManagementError, KnockRecord as HaruspexKnockRecord, KnockScope,
    KnockStatus as HaruspexKnockStatus, KnockStore as HaruspexKnockStore, ManagedKnockStore,
};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use uuid::Uuid;
use zod_gen::ZodSchema;
use zod_gen_derive::ZodSchema;

/// knock request status
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnockStatus {
    Pending,
    Accepted,
    Rejected,
}

impl ZodSchema for KnockStatus {
    fn zod_schema() -> String {
        r#"z.union([z.literal("pending"), z.literal("accepted"), z.literal("rejected")])"#
            .to_string()
    }
}

impl std::fmt::Display for KnockStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KnockStatus::Pending => write!(f, "pending"),
            KnockStatus::Accepted => write!(f, "accepted"),
            KnockStatus::Rejected => write!(f, "rejected"),
        }
    }
}

impl From<String> for KnockStatus {
    fn from(s: String) -> Self {
        match s.as_str() {
            "accepted" => KnockStatus::Accepted,
            "rejected" => KnockStatus::Rejected,
            _ => KnockStatus::Pending,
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
    /// true when this knock's `node_id` matches a peer node that has
    /// been soft-deleted (either individually or via cascade from a
    /// soft-deleted user). the admin ui surfaces this so the operator
    /// knows to restore the peer/user before accepting, rather than
    /// silently re-creating a new user account for an old device.
    /// populated by `list_knocks`; other accessors leave this `None`.
    #[serde(default)]
    pub from_deleted_peer: Option<bool>,
    /// when `from_deleted_peer` is true, the username of the
    /// soft-deleted user this peer belongs to (for ui labeling).
    #[serde(default)]
    pub deleted_user_username: Option<String>,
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

/// request to accept/process a knock
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct ProcessKnockRequest {
    /// optional username override (defaults to knock's username)
    pub username: Option<String>,
    /// role to assign: "viewer", "member", "admin"
    pub role: String,
    /// optional existing user_id to link instead of creating new user
    pub user_id: Option<String>,
}

/// response for knock status check
#[derive(Debug, Clone, Serialize, Deserialize, ZodSchema)]
pub struct KnockStatusResponse {
    pub status: KnockStatus,
    /// true if knock has been processed (accepted or rejected)
    pub processed: bool,
}

fn scope_username(scope: KnockScope) -> String {
    match scope {
        KnockScope::Account { requested_username } => requested_username.unwrap_or_default(),
        KnockScope::Browse | KnockScope::Resource { .. } => String::new(),
    }
}

fn haruspex_record_to_knock_request(record: HaruspexKnockRecord) -> KnockRequest {
    let status = match record.status {
        HaruspexKnockStatus::Pending => KnockStatus::Pending,
        HaruspexKnockStatus::Accepted => KnockStatus::Accepted,
        HaruspexKnockStatus::Denied => KnockStatus::Rejected,
    };
    KnockRequest {
        id: record.id.to_string(),
        node_id: record.node_id,
        username: scope_username(record.scope),
        message: record.message,
        status,
        created_at: record.created_at,
        processed_at: record.processed_at,
        processed_by: record.processed_by,
        from_deleted_peer: None,
        deleted_user_username: None,
    }
}

/// the failure a response carries for a refused knock operation.
fn knock_failure<T>(error: KnockManagementError, fallback: &str) -> GrimoireResponse<T> {
    let message = match &error {
        KnockManagementError::MessageTooLong => "message must be 512 characters or less",
        KnockManagementError::UsernameRequired => "username is required",
        KnockManagementError::NotFound => "knock not found",
        KnockManagementError::Store(_) => fallback,
        other => return GrimoireResponse::failure(other.to_string(), vec![]),
    };
    GrimoireResponse::failure(message, vec![])
}

fn processing_error(id: &str, error: KnockManagementError) -> GrimoireError {
    match error {
        KnockManagementError::NotFound => GrimoireError::KnockNotFound { id: id.to_string() },
        KnockManagementError::AlreadyProcessed => {
            GrimoireError::KnockAlreadyProcessed { id: id.to_string() }
        }
        KnockManagementError::DeletedPeer { username } => GrimoireError::ProcessingFailed {
            message: format!(
                "cannot accept knock: node_id is linked to a soft-deleted peer (user '{username}'). restore the user/peer first."
            ),
        },
        other => GrimoireError::ProcessingFailed {
            message: other.to_string(),
        },
    }
}

async fn knock_store() -> Result<SqliteKnockStore, String> {
    database::connect_haruspex()
        .await
        .map(SqliteKnockStore::new)
        .map_err(|error| format!("database error: {error}"))
}

/// create a knock request from a peer
/// returns existing knock if node_id already has one (any status)
pub async fn create_knock(
    node_id: &str,
    request: CreateKnockRequest,
) -> GrimoireResponse<KnockRequest> {
    let store = match knock_store().await {
        Ok(store) => store,
        Err(message) => return GrimoireResponse::failure(message, vec![]),
    };
    let now = OffsetDateTime::now_utc().unix_timestamp();
    match store
        .submit(node_id, &request.username, &request.message, now)
        .await
    {
        Ok((record, false)) => GrimoireResponse::success(
            "existing knock request",
            haruspex_record_to_knock_request(record),
        ),
        Ok((record, true)) => {
            let knock = haruspex_record_to_knock_request(record);

            // emit event for real-time notifications
            emit(GrimoireEvent::KnockCreated {
                id: knock.id.clone(),
                username: knock.username.clone(),
                node_id: knock.node_id.clone(),
                message: knock.message.clone(),
            });

            GrimoireResponse::success("knock request created", knock)
        }
        Err(error) => knock_failure(error, "failed to create knock"),
    }
}

/// get knock status for a node_id (public endpoint for clients to check)
pub async fn get_knock_status(node_id: &str) -> GrimoireResponse<KnockStatusResponse> {
    let store = match knock_store().await {
        Ok(store) => store,
        Err(message) => return GrimoireResponse::failure(message, vec![]),
    };
    match store.status_for_node(node_id).await {
        Ok(Some(status)) => {
            let status = match status {
                HaruspexKnockStatus::Pending => KnockStatus::Pending,
                HaruspexKnockStatus::Accepted => KnockStatus::Accepted,
                HaruspexKnockStatus::Denied => KnockStatus::Rejected,
            };
            let processed = status != KnockStatus::Pending;
            GrimoireResponse::success(
                "knock status found",
                KnockStatusResponse { status, processed },
            )
        }
        Ok(None) => GrimoireResponse::success(
            "no knock found",
            KnockStatusResponse {
                status: KnockStatus::Pending,
                processed: false,
            },
        ),
        Err(error) => knock_failure(error, "database error"),
    }
}

/// list knock requests (admin only)
/// by default only shows pending, use include_all to see all.
///
/// `from_deleted_peer` / `deleted_user_username` flag knocks from a node
/// that belongs to a soft-deleted device or account, so the admin restores
/// it rather than silently creating a new account for an old device.
pub async fn list_knocks(include_all: bool) -> GrimoireResponse<Vec<KnockRequest>> {
    let store = match knock_store().await {
        Ok(store) => store,
        Err(message) => return GrimoireResponse::failure(message, vec![]),
    };
    match store.list(include_all).await {
        Ok(listed) => GrimoireResponse::success(
            "knock list retrieved",
            listed
                .into_iter()
                .map(|knock| KnockRequest {
                    from_deleted_peer: Some(knock.from_deleted_peer),
                    deleted_user_username: knock.deleted_account_username,
                    ..haruspex_record_to_knock_request(knock.record)
                })
                .collect(),
        ),
        Err(error) => knock_failure(error, "database error"),
    }
}

/// get a specific knock by id
pub async fn get_knock(id: &str) -> GrimoireResponse<KnockRequest> {
    let Ok(knock_uuid) = Uuid::parse_str(id) else {
        return GrimoireResponse::failure("knock not found", vec![]);
    };
    let store = match knock_store().await {
        Ok(store) => store,
        Err(message) => return GrimoireResponse::failure(message, vec![]),
    };
    match store.get_knock(knock_uuid).await {
        Ok(Some(record)) => {
            GrimoireResponse::success("knock found", haruspex_record_to_knock_request(record))
        }
        Ok(None) => GrimoireResponse::failure("knock not found", vec![]),
        Err(e) => GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    }
}

fn knock_uuid(knock_id: &str) -> GrimoireResult<Uuid> {
    Uuid::parse_str(knock_id).map_err(|_| GrimoireError::KnockNotFound {
        id: knock_id.to_string(),
    })
}

async fn managed_knocks() -> GrimoireResult<SqliteKnockStore> {
    Ok(SqliteKnockStore::new(database::connect_haruspex().await?))
}

/// accept a knock request - creates (or links) the user and the peer mapping
pub async fn accept_knock(
    knock_id: &str,
    request: ProcessKnockRequest,
    admin_user_id: &str,
) -> GrimoireResult<KnockRequest> {
    let uuid = knock_uuid(knock_id)?;
    let link_account =
        match request.user_id {
            Some(user_id) => Some(identity_id_for_user(&user_id).ok_or_else(|| {
                GrimoireError::ProcessingFailed {
                    message: format!("user not found: {user_id}"),
                }
            })?),
            None => None,
        };
    let role = match request.role.as_str() {
        "admin" => Role::Admin,
        "viewer" => Role::Viewer,
        _ => Role::Member,
    };
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let accepted = managed_knocks()
        .await?
        .accept(
            uuid,
            &AcceptKnock {
                link_account,
                username: request.username,
                role,
            },
            admin_user_id,
            now,
        )
        .await
        .map_err(|error| processing_error(knock_id, error))?;

    let knock = haruspex_record_to_knock_request(accepted.record);
    notify_knock_accepted(knock.node_id.clone());
    Ok(knock)
}

/// fire-and-forget P2P notification to the requester
fn notify_knock_accepted(requester_node_id: String) {
    let server_name = crate::config::get_config()
        .server
        .as_ref()
        .map(|s| s.name.clone())
        .unwrap_or_else(|| "freqhole".to_string());
    let peer_addr = crate::federation::get_node_id().unwrap_or_default();
    tokio::spawn(async move {
        let payload = serde_json::json!({ "peer_addr": peer_addr, "server_name": server_name });
        let body_str = serde_json::to_string(&payload).unwrap_or_default();
        if let Err(e) = crate::federation::p2p_client::api_request(
            &requester_node_id,
            "POST",
            "/api/internal/knock-accepted",
            Some(body_str),
        )
        .await
        {
            tracing::debug!(error = %e, "could not notify requester of knock acceptance (peer may be offline)");
        }
    });
}

/// reject a knock request
pub async fn reject_knock(knock_id: &str, admin_user_id: &str) -> GrimoireResult<KnockRequest> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let rejected = managed_knocks()
        .await?
        .reject(knock_uuid(knock_id)?, admin_user_id, now)
        .await
        .map_err(|error| processing_error(knock_id, error))?;
    Ok(haruspex_record_to_knock_request(rejected))
}

/// delete a knock request (allows node to knock again)
pub async fn delete_knock(knock_id: &str) -> GrimoireResult<()> {
    managed_knocks()
        .await?
        .delete(knock_uuid(knock_id)?)
        .await
        .map_err(|_| GrimoireError::KnockNotFound {
            id: knock_id.to_string(),
        })
}

/// reject all pending knocks
pub async fn reject_all_knocks(admin_user_id: &str) -> GrimoireResult<u64> {
    let now = OffsetDateTime::now_utc().unix_timestamp();
    managed_knocks()
        .await?
        .reject_all(admin_user_id, now)
        .await
        .map_err(|error| GrimoireError::ProcessingFailed {
            message: error.to_string(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::users::{CreateUserRequest, UserRole, UserService};
    use haruspex::identity::sqlite::SqliteIdentityStore;
    use haruspex::identity::IdentityStore;

    #[tokio::test]
    #[ignore = "needs its own process: touches the real db pool singletons"]
    async fn account_knocks_require_explicit_existing_account_choice() {
        let tmp = tempfile::tempdir().unwrap();
        let config_path = tmp.path().join("config.toml");
        std::fs::write(
            &config_path,
            format!(
                "data_dir = {:?}\n[database]\nfilename = \"grimoire.db\"\n\
                 [media]\nmax_fs_file_size = 104857600\nsupported_audio_formats = [\"mp3\"]\n\
                 [musicbrainz]\nenabled = false\n[logging]\nlevel = \"warn\"\n",
                tmp.path().to_str().unwrap()
            ),
        )
        .unwrap();
        std::fs::write(tmp.path().join("grimoire.db"), b"").unwrap();
        crate::config::init_config(Some(config_path)).unwrap();
        database::run_migrations().await.unwrap();

        let users = UserService::new();
        let existing = users
            .register_user(&CreateUserRequest {
                username: "alice".into(),
                role: Some(UserRole::Member),
                invite_code: None,
            })
            .await
            .data
            .unwrap();
        let node = "test-knocking-peer";
        let knock = create_knock(
            node,
            CreateKnockRequest {
                username: "alice".into(),
                message: String::new(),
            },
        )
        .await
        .data
        .unwrap();
        let caller = crate::offal::Caller::new("admin", "admin", UserRole::Admin);
        let malformed = crate::offal::admin::knocks::accept_by_id(
            &caller,
            &knock.id,
            serde_json::json!({ "user_id": 42 }),
        )
        .await;
        assert!(!malformed.success);
        assert_eq!(malformed.errors[0].error_type, "bad_request");
        assert_eq!(
            get_knock(&knock.id).await.data.unwrap().status,
            KnockStatus::Pending
        );
        let create = ProcessKnockRequest {
            username: None,
            role: "viewer".into(),
            user_id: None,
        };
        assert!(accept_knock(&knock.id, create, "admin").await.is_err());
        assert_eq!(
            get_knock(&knock.id).await.data.unwrap().status,
            KnockStatus::Pending
        );
        let identities = SqliteIdentityStore::new(database::connect_haruspex().await.unwrap());
        assert!(identities.resolve_device(node).await.unwrap().is_none());

        let missing = ProcessKnockRequest {
            username: None,
            role: "viewer".into(),
            user_id: Some("missing-user".into()),
        };
        assert!(accept_knock(&knock.id, missing, "admin").await.is_err());
        assert_eq!(
            get_knock(&knock.id).await.data.unwrap().status,
            KnockStatus::Pending
        );

        let deleted = users
            .register_user(&CreateUserRequest {
                username: "deleted".into(),
                role: Some(UserRole::Member),
                invite_code: None,
            })
            .await
            .data
            .unwrap();
        crate::users::repository::UserRepository::new()
            .delete_user_as(&deleted.id, &deleted.id)
            .await
            .unwrap();
        let deleted_link = ProcessKnockRequest {
            username: None,
            role: "viewer".into(),
            user_id: Some(deleted.id),
        };
        assert!(accept_knock(&knock.id, deleted_link, "admin")
            .await
            .is_err());
        assert!(identities.resolve_device(node).await.unwrap().is_none());

        let link = ProcessKnockRequest {
            username: None,
            role: "viewer".into(),
            user_id: Some(existing.id.clone()),
        };
        assert_eq!(
            accept_knock(&knock.id, link, "admin").await.unwrap().status,
            KnockStatus::Accepted
        );
        let device = identities.resolve_device(node).await.unwrap().unwrap();
        let mapped_user = crate::users::accounts::user_id_for_identity(device.identity_id);
        assert_eq!(mapped_user, existing.id);
        assert_eq!(
            users.get_user(&existing.id).await.data.unwrap().role,
            UserRole::Member
        );

        let new_knock = create_knock(
            "another-knocking-peer",
            CreateKnockRequest {
                username: "bob".into(),
                message: String::new(),
            },
        )
        .await
        .data
        .unwrap();
        let create = ProcessKnockRequest {
            username: None,
            role: "viewer".into(),
            user_id: None,
        };
        assert_eq!(
            accept_knock(&new_knock.id, create, "admin")
                .await
                .unwrap()
                .status,
            KnockStatus::Accepted
        );
        assert_eq!(
            users.get_user_by_username("bob").await.data.unwrap().role,
            UserRole::Viewer
        );
    }
}
