//! knock requests: haruspex's `KnockApi` over grimoire's store.
//!
//! a peer "knocks" with a username and a message; an admin accepts or
//! rejects. the lifecycle and the wire types live in haruspex; this module
//! opens the store and reacts to the two events grimoire cares about: a new
//! knock (tell connected admins) and an accepted one (tell the requester).

use crate::database;
use crate::events::{emit, GrimoireEvent};
use crate::offal::Caller;
use crate::response::GrimoireResponse;
use haruspex::api::knocks::{KnockApi, KnockEvents};
use haruspex::knock::sqlite::SqliteKnockStore;
use serde_json::Value as JsonValue;

pub use haruspex::api::knocks::{
    CreateKnockRequest, DeviceLinkedCallbackRequest, KnockAcceptedCallbackRequest, KnockRequest,
    KnockStatus, KnockStatusResponse, KnocksRejectAllResponse, ProcessKnockRequest,
};

struct Events;

impl KnockEvents for Events {
    fn created(&self, knock: &KnockRequest) {
        emit(GrimoireEvent::KnockCreated {
            id: knock.id.clone(),
            username: knock.username.clone(),
            node_id: knock.node_id.clone(),
            message: knock.message.clone(),
        });
    }

    fn accepted(&self, knock: &KnockRequest) {
        notify_knock_accepted(knock.node_id.clone());
    }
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

/// run one knock operation against a freshly opened store.
macro_rules! knocks {
    ($api:ident => $call:expr) => {{
        let store = match database::connect_haruspex().await {
            Ok(pool) => SqliteKnockStore::new(pool),
            Err(error) => {
                return GrimoireResponse::failure(format!("database error: {error}"), vec![])
            }
        };
        let $api = KnockApi {
            knocks: &store,
            default_role: crate::users::default_role(),
            events: &Events,
            retry_after_seconds: 86_400,
        };
        $call.await
    }};
}

/// create a knock request from a peer; a node that already knocked gets its
/// knock back.
pub async fn create_knock(
    node_id: &str,
    request: CreateKnockRequest,
) -> GrimoireResponse<KnockRequest> {
    knocks!(api => api.create(node_id, request))
}

pub async fn get_knock_status(node_id: &str) -> GrimoireResponse<KnockStatusResponse> {
    knocks!(api => api.status(node_id))
}

/// pending knocks, or all of them, flagging knocks from a deleted device.
pub async fn list_knocks(include_all: bool) -> GrimoireResponse<Vec<KnockRequest>> {
    knocks!(api => api.list(include_all))
}

pub async fn get_knock(id: &str) -> GrimoireResponse<KnockRequest> {
    knocks!(api => api.get(id))
}

/// accept a knock: create (or link) the account and the device.
pub async fn accept_knock(
    knock_id: &str,
    request: ProcessKnockRequest,
    admin_user_id: &str,
) -> GrimoireResponse<KnockRequest> {
    knocks!(api => api.accept(knock_id, request, admin_user_id))
}

pub async fn reject_knock(knock_id: &str, admin_user_id: &str) -> GrimoireResponse<KnockRequest> {
    knocks!(api => api.reject(knock_id, admin_user_id))
}

/// delete a knock request (allows the node to knock again)
pub async fn delete_knock(knock_id: &str) -> GrimoireResponse<()> {
    knocks!(api => api.delete(knock_id))
}

pub async fn reject_all_knocks(admin_user_id: &str) -> GrimoireResponse<KnocksRejectAllResponse> {
    knocks!(api => api.reject_all(admin_user_id))
}

pub async fn create_json(body: JsonValue) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.create_json(body))
}

pub async fn status_json(body: JsonValue) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.status_json(body))
}

pub async fn list_json(body: JsonValue, include_all: bool) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.list_json(body, include_all))
}

pub async fn get_json(body: JsonValue) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.get_json(body))
}

pub async fn accept_json(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.accept_json(caller, body))
}

pub async fn reject_json(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.reject_json(caller, body))
}

pub async fn delete_json(body: JsonValue) -> GrimoireResponse<JsonValue> {
    knocks!(api => api.delete_json(body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::users::{CreateUserRequest, UserRole};
    use haruspex::identity::sqlite::SqliteIdentityStore;
    use haruspex::identity::IdentityStore;

    fn process(role: &str, user_id: Option<String>) -> ProcessKnockRequest {
        ProcessKnockRequest {
            username: None,
            role: role.into(),
            user_id,
        }
    }

    async fn status(id: &str) -> KnockStatus {
        get_knock(id).await.data.unwrap().status
    }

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

        let register = |name: &str| CreateUserRequest {
            username: name.into(),
            role: Some(UserRole::Member),
            invite_code: None,
        };
        let existing = crate::users::provision::register_user(&register("alice"))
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
        let caller = Caller::new("admin", "admin", UserRole::Admin);
        let malformed = crate::offal::admin::knocks::accept(
            &caller,
            serde_json::json!({ "id": knock.id, "user_id": 42 }),
        )
        .await;
        assert!(!malformed.success);
        assert_eq!(malformed.errors[0].error_type, "bad_request");
        assert_eq!(status(&knock.id).await, KnockStatus::Pending);

        // an account knock must name an existing account
        assert!(
            !accept_knock(&knock.id, process("viewer", None), "admin")
                .await
                .success
        );
        assert_eq!(status(&knock.id).await, KnockStatus::Pending);
        let identities = SqliteIdentityStore::new(database::connect_haruspex().await.unwrap());
        assert!(identities.resolve_device(node).await.unwrap().is_none());

        let missing = process("viewer", Some("missing-user".into()));
        assert!(!accept_knock(&knock.id, missing, "admin").await.success);
        assert_eq!(status(&knock.id).await, KnockStatus::Pending);

        let deleted = crate::users::provision::register_user(&register("deleted"))
            .await
            .data
            .unwrap();
        let id = uuid::Uuid::parse_str(&deleted.id).unwrap();
        haruspex::account::ManagedAccountStore::delete_as(
            &haruspex::account::sqlite::SqliteAccountStore::new(
                database::connect_haruspex().await.unwrap(),
            ),
            id,
            id,
            1_000,
        )
        .await
        .unwrap();
        let deleted_link = process("viewer", Some(deleted.id));
        assert!(!accept_knock(&knock.id, deleted_link, "admin").await.success);
        assert!(identities.resolve_device(node).await.unwrap().is_none());

        let link = process("viewer", Some(existing.id.clone()));
        let accepted = accept_knock(&knock.id, link, "admin").await;
        assert_eq!(accepted.data.unwrap().status, KnockStatus::Accepted);
        let device = identities.resolve_device(node).await.unwrap().unwrap();
        let mapped_user = haruspex::api::wire_id(device.identity_id);
        assert_eq!(mapped_user, existing.id);
        assert_eq!(
            crate::users::lookup::get_user(&existing.id)
                .await
                .data
                .unwrap()
                .role,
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
        let created = accept_knock(&new_knock.id, process("viewer", None), "admin").await;
        assert_eq!(created.data.unwrap().status, KnockStatus::Accepted);
        assert_eq!(
            crate::users::lookup::get_user_by_username("bob")
                .await
                .data
                .unwrap()
                .role,
            UserRole::Viewer
        );
    }
}
