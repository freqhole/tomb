//! peer-node management handlers (list/remove/restore/allow).

use crate::admin_dispatch::helpers::{
    bad_request, decode, fetch_peer_target, map_response, parse_role, to_value,
};
use crate::admin_dispatch::types::peers::{
    AdminPeerNodeSummary, AdminPeerSummary, AdminPeersAllowRequest, AdminPeersAllowResponse,
    AdminPeersHardDeleteRequest, AdminPeersHardDeleteResponse, AdminPeersListAllRequest,
    AdminPeersListForUserRequest, AdminPeersReassignUserRequest, AdminPeersRemoveRequest,
    AdminPeersRestoreRequest,
};
use crate::error::ErrorDetail;
use crate::response::GrimoireResponse;
use crate::users::repository::UserRepository;
use crate::users::{CreateUserRequest, UserRole, UserService};
use serde_json::Value as JsonValue;

pub(in crate::admin_dispatch) async fn list_for_user(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersListForUserRequest = match decode(args) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let include_deleted = req.include_deleted.unwrap_or(false);
    let resp = UserService::new()
        .get_user_peer_nodes(&req.user_id, include_deleted)
        .await;
    to_value(map_response(resp, |peers| {
        peers
            .into_iter()
            .map(AdminPeerNodeSummary::from)
            .collect::<Vec<_>>()
    }))
}

pub(in crate::admin_dispatch) async fn list_all(args: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersListAllRequest = if args.is_null() {
        AdminPeersListAllRequest::default()
    } else {
        match decode(args) {
            Ok(v) => v,
            Err(r) => return r,
        }
    };
    let include_deleted = req.include_deleted.unwrap_or(false);
    let resp = UserService::new().get_all_peer_nodes(include_deleted).await;
    to_value(map_response(resp, |peers| {
        peers
            .into_iter()
            .map(AdminPeerSummary::from)
            .collect::<Vec<_>>()
    }))
}

pub(in crate::admin_dispatch) async fn remove(args: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersRemoveRequest = match decode(args) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let resp = UserService::new()
        .remove_peer_node(&req.user_id, &req.node_id)
        .await;
    to_value(map_response(resp, |_| ()))
}

pub(in crate::admin_dispatch) async fn restore(args: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersRestoreRequest = match decode(args) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let resp = UserService::new()
        .restore_peer_node(&req.user_id, &req.node_id)
        .await;
    to_value(map_response(resp, |_| ()))
}

pub(in crate::admin_dispatch) async fn hard_delete(args: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersHardDeleteRequest = match decode(args) {
        Ok(v) => v,
        Err(r) => return r,
    };
    let resp = UserService::new()
        .hard_delete_peer_node_by_node_id(&req.node_id)
        .await;
    to_value(map_response(resp, |deleted_rows| {
        AdminPeersHardDeleteResponse { deleted_rows }
    }))
}

pub(in crate::admin_dispatch) async fn reassign_user(
    args: JsonValue,
) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersReassignUserRequest = match decode(args) {
        Ok(v) => v,
        Err(r) => return r,
    };

    let svc = UserService::new();
    if let Err(response) = fetch_peer_target(&svc, &req.user_id).await {
        return response;
    }

    let resp = svc
        .reassign_peer_node_user(&req.node_id, &req.user_id)
        .await;
    to_value(map_response(resp, |_| ()))
}

/// allow a peer node by linking (or creating) a user with the given role.
/// args: `{ node_id, username?, role?, user_id? }`
/// - if `user_id` is set, links to that existing user
/// - otherwise reuses the active node's owner or creates a new user
///   (`username` defaults to `peer_<first8>`); names never link users
///
/// returns `{ user_id, username, node_id, created_user }` to mirror the
/// legacy `allow_peer` tauri command shape.
pub(in crate::admin_dispatch) async fn allow(args: JsonValue) -> GrimoireResponse<JsonValue> {
    let req: AdminPeersAllowRequest = match decode(args) {
        Ok(v) => v,
        Err(r) => return r,
    };

    let node_id = req.node_id;
    if node_id.len() != 64 || !node_id.chars().all(|c| c.is_ascii_hexdigit()) {
        return bad_request("invalid node_id: expected 64 hex characters");
    }

    let user_role = match req.role.as_deref() {
        None => UserRole::Viewer,
        Some(s) => match parse_role(s) {
            Ok(r) => r,
            Err(e) => return bad_request(e),
        },
    };
    if user_role == UserRole::Root {
        return bad_request("cannot allow peer with root role".to_string());
    }

    let service = UserService::new();
    let (user, created_user) = if let Some(uid) = req.user_id {
        match fetch_peer_target(&service, &uid).await {
            Ok(user) => (user, false),
            Err(response) => return response,
        }
    } else {
        let repository = UserRepository::new();
        match repository.find_user_by_node_id(&node_id).await {
            Ok(Some(user)) => match fetch_peer_target(&service, &user.id).await {
                Ok(user) => (user, false),
                Err(response) => return response,
            },
            Ok(None) => {
                match repository.peer_node_is_registered(&node_id).await {
                    Ok(true) => {
                        return GrimoireResponse::failure(
                            "peer node already registered",
                            vec![ErrorDetail::new(
                                "peer_node_already_registered",
                                "peer node already registered",
                                "restore or repair the existing peer association",
                            )],
                        );
                    }
                    Ok(false) => {}
                    Err(error) => {
                        return GrimoireResponse::failure(
                            "failed to check peer node",
                            vec![error.into()],
                        );
                    }
                }
                let create_req = CreateUserRequest {
                    username: req
                        .username
                        .unwrap_or_else(|| format!("peer_{}", &node_id[..8])),
                    role: Some(user_role),
                    invite_code: None,
                };
                match service.register_user(&create_req).await {
                    GrimoireResponse {
                        data: Some(user), ..
                    } => (user, true),
                    response => {
                        return GrimoireResponse::failure("failed to create user", response.errors);
                    }
                }
            }
            Err(error) => {
                return GrimoireResponse::failure("failed to find peer user", vec![error.into()]);
            }
        }
    };

    let peer_resp = service.upsert_peer_node(&user.id, &node_id, None).await;
    if peer_resp.data.is_none() {
        return GrimoireResponse::failure("failed to link peer node", peer_resp.errors);
    }

    let body = AdminPeersAllowResponse {
        user_id: user.id,
        username: user.username,
        node_id,
        created_user,
    };
    to_value(GrimoireResponse::success("peer node linked", body))
}
