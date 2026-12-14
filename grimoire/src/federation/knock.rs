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

use crate::cutover::haruspex::knock_accounts::GrimoireKnockAccounts;
use crate::database;
use crate::error::{GrimoireError, GrimoireResult};
use crate::events::{emit, GrimoireEvent};
use crate::response::GrimoireResponse;
use haruspex::knock::{AccountKnockChoice, AccountKnockPolicy, KnockPolicy};
use haruspex::sqlite::{SqliteIdentityStore, SqliteKnockStore};
use haruspex::stores::knock_store::{
    KnockDecision, KnockDirection, KnockRecord as HaruspexKnockRecord, KnockScope,
    KnockStatus as HaruspexKnockStatus,
};
use haruspex::stores::{IdentityStore, KnockStore as HaruspexKnockStore, Role};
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

/// create a knock request from a peer
/// returns existing knock if node_id already has one (any status)
pub async fn create_knock(
    node_id: &str,
    request: CreateKnockRequest,
) -> GrimoireResponse<KnockRequest> {
    // validate message length
    if request.message.len() > 512 {
        return GrimoireResponse::failure("message must be 512 characters or less", vec![]);
    }

    if request.username.is_empty() {
        return GrimoireResponse::failure("username is required", vec![]);
    }

    let pool = match database::connect_haruspex().await {
        Ok(p) => p,
        Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    };
    let store = SqliteKnockStore::new(pool);

    // a node_id that has ever knocked before keeps returning that same
    // knock, whatever its status.
    match store.find_by_node_id(node_id).await {
        Ok(Some(record)) => {
            return GrimoireResponse::success(
                "existing knock request",
                haruspex_record_to_knock_request(record),
            );
        }
        Ok(None) => {}
        Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    }
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let scope = KnockScope::Account {
        requested_username: Some(request.username.clone()),
    };

    match store
        .create_knock(
            node_id,
            KnockDirection::Inbound,
            scope,
            request.message.clone(),
            now,
            None,
        )
        .await
    {
        Ok(record) => {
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
        Err(e) => GrimoireResponse::failure(format!("failed to create knock: {}", e), vec![]),
    }
}

/// get knock status for a node_id (public endpoint for clients to check)
pub async fn get_knock_status(node_id: &str) -> GrimoireResponse<KnockStatusResponse> {
    let pool = match database::connect_haruspex().await {
        Ok(p) => p,
        Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    };
    let store = SqliteKnockStore::new(pool);

    match store.find_by_node_id(node_id).await {
        Ok(Some(record)) => {
            let knock = haruspex_record_to_knock_request(record);
            let processed = knock.status != KnockStatus::Pending;
            GrimoireResponse::success(
                "knock status found",
                KnockStatusResponse {
                    status: knock.status,
                    processed,
                },
            )
        }
        Ok(None) => GrimoireResponse::success(
            "no knock found",
            KnockStatusResponse {
                status: KnockStatus::Pending,
                processed: false,
            },
        ),
        Err(e) => GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    }
}

/// list knock requests (admin only)
/// by default only shows pending, use include_all to see all.
///
/// also populates `from_deleted_peer` / `deleted_user_username` so the
/// admin ui can flag knocks coming from a node_id that was previously
/// linked to a now-soft-deleted user/peer: haruspex's `IdentityStore`
/// batch-resolves node ids to identities in one call (`identities_for`),
/// `resolve_device` reports the device-level `deleted_at` haruspex's
/// identity model tracks, and the linked grimoire user's own soft-delete
/// state (haruspex has no notion of it) comes from a lookup against
/// grimoire's own user table via the existing `haruspex_bridge`/
/// `UserService`.
pub async fn list_knocks(include_all: bool) -> GrimoireResponse<Vec<KnockRequest>> {
    let pool = match database::connect_haruspex().await {
        Ok(p) => p,
        Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    };
    let store = SqliteKnockStore::new(pool.clone());
    let identities = SqliteIdentityStore::new(pool.clone());

    let mut knocks: Vec<KnockRequest> = if include_all {
        match store.list_all().await {
            Ok(records) => records
                .into_iter()
                .map(haruspex_record_to_knock_request)
                .collect(),
            Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
        }
    } else {
        match store.list_pending().await {
            Ok(records) => records
                .into_iter()
                .map(haruspex_record_to_knock_request)
                .collect(),
            Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
        }
    };
    knocks.sort_by_key(|k| std::cmp::Reverse(k.created_at));

    let node_ids: Vec<String> = knocks.iter().map(|k| k.node_id.clone()).collect();
    let identities_by_node = identities
        .identities_for(&node_ids)
        .await
        .unwrap_or_default();
    let user_service = crate::users::UserService::new();

    for knock in &mut knocks {
        let peer_deleted = identities
            .resolve_device(&knock.node_id)
            .await
            .ok()
            .flatten()
            .map(|device| device.deleted_at.is_some())
            .unwrap_or(false);

        let user_state = match identities_by_node.get(&knock.node_id) {
            Some(identity) => {
                match crate::cutover::haruspex::haruspex_bridge::grimoire_user_id_for_identity(
                    &identities,
                    identity.id,
                )
                .await
                {
                    Ok(Some(grimoire_user_id)) => user_service
                        .get_user(&grimoire_user_id)
                        .await
                        .data
                        .map(|u| (u.username, u.deleted_at.is_some())),
                    _ => None,
                }
            }
            None => None,
        };
        let user_deleted = user_state
            .as_ref()
            .map(|(_, deleted)| *deleted)
            .unwrap_or(false);

        knock.from_deleted_peer = Some(peer_deleted || user_deleted);
        knock.deleted_user_username = if peer_deleted || user_deleted {
            user_state.map(|(username, _)| username)
        } else {
            None
        };
    }

    GrimoireResponse::success("knock list retrieved", knocks)
}

/// get a specific knock by id
pub async fn get_knock(id: &str) -> GrimoireResponse<KnockRequest> {
    let Ok(knock_uuid) = Uuid::parse_str(id) else {
        return GrimoireResponse::failure("knock not found", vec![]);
    };

    let pool = match database::connect_haruspex().await {
        Ok(p) => p,
        Err(e) => return GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    };
    let store = SqliteKnockStore::new(pool);

    match store.get_knock(knock_uuid).await {
        Ok(Some(record)) => {
            GrimoireResponse::success("knock found", haruspex_record_to_knock_request(record))
        }
        Ok(None) => GrimoireResponse::failure("knock not found", vec![]),
        Err(e) => GrimoireResponse::failure(format!("database error: {}", e), vec![]),
    }
}

/// accept a knock request - creates user and peer mapping
pub async fn accept_knock(
    knock_id: &str,
    request: ProcessKnockRequest,
    admin_user_id: &str,
) -> GrimoireResult<KnockRequest> {
    let knock_uuid = Uuid::parse_str(knock_id).map_err(|_| GrimoireError::KnockNotFound {
        id: knock_id.to_string(),
    })?;

    let pool = database::connect_haruspex().await?;
    let store = SqliteKnockStore::new(pool.clone());
    let identities = SqliteIdentityStore::new(pool);

    let record = store
        .get_knock(knock_uuid)
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: e.to_string(),
        })?
        .ok_or_else(|| GrimoireError::KnockNotFound {
            id: knock_id.to_string(),
        })?;

    if record.status != HaruspexKnockStatus::Pending {
        return Err(GrimoireError::KnockAlreadyProcessed {
            id: knock_id.to_string(),
        });
    }

    // refuse if this node_id already maps to a soft-deleted peer/user.
    // the admin must explicitly restore the user/peer first so we don't
    // silently re-link an old device under a new account.
    if let Some(device) = identities
        .resolve_device(&record.node_id)
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: e.to_string(),
        })?
    {
        let grimoire_user_id =
            crate::cutover::haruspex::haruspex_bridge::grimoire_user_id_for_identity(
                &identities,
                device.identity_id,
            )
            .await
            .map_err(|e| GrimoireError::ProcessingFailed {
                message: e.to_string(),
            })?;

        if let Some(grimoire_user_id) = grimoire_user_id {
            if let Some(existing_user) = crate::users::UserService::new()
                .get_user(&grimoire_user_id)
                .await
                .data
            {
                if device.deleted_at.is_some() || existing_user.deleted_at.is_some() {
                    return Err(GrimoireError::ProcessingFailed {
                        message: format!(
                            "cannot accept knock: node_id is linked to a soft-deleted peer (user '{}'). restore the user/peer first.",
                            existing_user.username
                        ),
                    });
                }
            }
        }
    }

    let role = match request.role.as_str() {
        "admin" => Role::Admin,
        "viewer" => Role::Viewer,
        _ => Role::Member,
    };

    let choice = match request.user_id {
        Some(account_id) => AccountKnockChoice::LinkExisting { account_id },
        None => AccountKnockChoice::Create {
            username_override: request.username,
            role,
        },
    };
    let policy = AccountKnockPolicy {
        accounts: &GrimoireKnockAccounts,
        choice,
    };

    // run the account-creation side effect before advancing the knock's
    // stored status: `on_accept` only reads the record's scope/node_id/
    // created_at (not its status), so calling it while the record is
    // still pending is safe, and it means a failure (username clash, db
    // error) leaves the knock pending for the admin to retry.
    let outcome = policy
        .on_accept(&record)
        .await
        .map_err(|e| GrimoireError::ProcessingFailed { message: e.message })?;
    if outcome.status != HaruspexKnockStatus::Accepted {
        return Err(GrimoireError::ProcessingFailed {
            message: "failed to accept knock".to_string(),
        });
    }

    let now = OffsetDateTime::now_utc().unix_timestamp();
    let updated = store
        .record_decision(
            knock_uuid,
            KnockDecision {
                by_node_id: admin_user_id.to_string(),
                outcome: HaruspexKnockStatus::Accepted,
                granted_role: None,
                at: now,
            },
        )
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: e.to_string(),
        })?;

    let knock = haruspex_record_to_knock_request(updated);

    // fire-and-forget P2P notification to the requester
    let requester_node_id = knock.node_id.clone();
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

    Ok(knock)
}

/// reject a knock request
pub async fn reject_knock(knock_id: &str, admin_user_id: &str) -> GrimoireResult<KnockRequest> {
    let knock_uuid = Uuid::parse_str(knock_id).map_err(|_| GrimoireError::KnockNotFound {
        id: knock_id.to_string(),
    })?;

    let pool = database::connect_haruspex().await?;
    let store = SqliteKnockStore::new(pool);

    let record = store
        .get_knock(knock_uuid)
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: e.to_string(),
        })?
        .ok_or_else(|| GrimoireError::KnockNotFound {
            id: knock_id.to_string(),
        })?;

    if record.status != HaruspexKnockStatus::Pending {
        return Err(GrimoireError::KnockAlreadyProcessed {
            id: knock_id.to_string(),
        });
    }

    let now = OffsetDateTime::now_utc().unix_timestamp();
    let updated = store
        .record_decision(
            knock_uuid,
            KnockDecision {
                by_node_id: admin_user_id.to_string(),
                outcome: HaruspexKnockStatus::Denied,
                granted_role: None,
                at: now,
            },
        )
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: e.to_string(),
        })?;

    Ok(haruspex_record_to_knock_request(updated))
}

/// delete a knock request (allows node to knock again)
pub async fn delete_knock(knock_id: &str) -> GrimoireResult<()> {
    let knock_uuid = Uuid::parse_str(knock_id).map_err(|_| GrimoireError::KnockNotFound {
        id: knock_id.to_string(),
    })?;

    let pool = database::connect_haruspex().await?;
    let store = SqliteKnockStore::new(pool);

    store
        .delete_knock(knock_uuid)
        .await
        .map_err(|_| GrimoireError::KnockNotFound {
            id: knock_id.to_string(),
        })
}

/// reject all pending knocks
pub async fn reject_all_knocks(admin_user_id: &str) -> GrimoireResult<u64> {
    let pool = database::connect_haruspex().await?;
    let store = SqliteKnockStore::new(pool);

    let pending = store
        .list_pending()
        .await
        .map_err(|e| GrimoireError::ProcessingFailed {
            message: e.to_string(),
        })?;

    let now = OffsetDateTime::now_utc().unix_timestamp();
    let mut rejected = 0u64;
    for record in pending {
        let decision = KnockDecision {
            by_node_id: admin_user_id.to_string(),
            outcome: HaruspexKnockStatus::Denied,
            granted_role: None,
            at: now,
        };
        if store.record_decision(record.id, decision).await.is_ok() {
            rejected += 1;
        }
    }

    Ok(rejected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::users::{CreateUserRequest, UserRole, UserService};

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
        sqlx::query("UPDATE user_accountz SET deleted_at = 1 WHERE id = ?")
            .bind(&deleted.id)
            .execute(&database::connect().await.unwrap())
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
        let mapped_user = crate::cutover::haruspex::haruspex_bridge::grimoire_user_id_for_identity(
            &identities,
            device.identity_id,
        )
        .await
        .unwrap();
        assert_eq!(mapped_user.as_deref(), Some(existing.id.as_str()));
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
