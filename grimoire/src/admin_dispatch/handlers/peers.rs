//! peer-node management handlers (list/remove/restore/allow).

use crate::admin_dispatch::helpers::{bad_request, decode, map_response, parse_role, to_value};
use crate::admin_dispatch::types::peers::{
    AdminPeerNodeSummary, AdminPeerSummary, AdminPeersAllowRequest, AdminPeersAllowResponse,
    AdminPeersHardDeleteRequest, AdminPeersHardDeleteResponse, AdminPeersListAllRequest,
    AdminPeersListForUserRequest, AdminPeersReassignUserRequest, AdminPeersRemoveRequest,
    AdminPeersRestoreRequest,
};
use crate::response::GrimoireResponse;
use crate::users::{UserRole, UserService};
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
    let resp = UserService::new()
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
    let role = match req.role.as_deref() {
        None => UserRole::Viewer,
        Some(s) => match parse_role(s) {
            Ok(r) => r,
            Err(e) => return bad_request(e),
        },
    };
    let response = UserService::new()
        .allow_peer_node(
            &req.node_id,
            req.user_id.as_deref(),
            req.username.as_deref(),
            role,
        )
        .await;
    let Some((user, created_user)) = response.data.filter(|_| response.success) else {
        return GrimoireResponse::failure(&response.message, response.errors);
    };
    to_value(GrimoireResponse::success(
        "peer node linked",
        AdminPeersAllowResponse {
            user_id: user.id,
            username: user.username,
            node_id: req.node_id,
            created_user,
        },
    ))
}
