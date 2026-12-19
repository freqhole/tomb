//! knock admin handlers: route metadata and scope checks; haruspex does the work.

use crate::acl_bridge::require_scope;
use crate::api_registry::{Domain, Method, RouteAuth, RouteInfo};
use crate::federation::knock;
use crate::offal::caller::Caller;
use crate::response::GrimoireResponse;
use crate::users::UserRole;
use serde_json::Value as JsonValue;

pub use haruspex::api::knocks::{
    AcceptKnockRequest, DeleteKnockRequest, GetKnockRequest, RejectKnockRequest,
};

const fn admin_route(
    name: &'static str,
    path: &'static str,
    method: Method,
    request_type: &'static str,
    response_type: &'static str,
) -> RouteInfo {
    RouteInfo {
        name,
        path,
        method,
        domain: Domain::Admin,
        request_type,
        response_type,
        auth: RouteAuth::Role(UserRole::Admin),
    }
}

/// route metadata for knock admin
pub const ROUTES: &[RouteInfo] = &[
    admin_route(
        "list_knocks",
        "/api/admin/knocks",
        Method::GET,
        "String",
        "Vec<KnockRequest>",
    ),
    admin_route(
        "list_all_knocks",
        "/api/admin/knocks/all",
        Method::GET,
        "String",
        "Vec<KnockRequest>",
    ),
    admin_route(
        "get_knock",
        "/api/admin/knocks/get",
        Method::POST,
        "GetKnockRequest",
        "KnockRequest",
    ),
    admin_route(
        "accept_knock",
        "/api/admin/knocks/accept",
        Method::POST,
        "AcceptKnockRequest",
        "KnockRequest",
    ),
    admin_route(
        "reject_knock",
        "/api/admin/knocks/reject",
        Method::POST,
        "RejectKnockRequest",
        "KnockRequest",
    ),
    admin_route(
        "delete_knock",
        "/api/admin/knocks/delete",
        Method::POST,
        "DeleteKnockRequest",
        "EmptyResponse",
    ),
];

/// path: GET /api/admin/knocks
pub async fn list(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match require_scope(caller, "list_knocks").await {
        Ok(_) => knock::list_json(body, false).await,
        Err(refused) => refused,
    }
}

/// path: GET /api/admin/knocks/all
pub async fn list_all(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match require_scope(caller, "list_all_knocks").await {
        Ok(_) => knock::list_json(body, true).await,
        Err(refused) => refused,
    }
}

/// path: POST /api/admin/knocks/get
pub async fn get(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match require_scope(caller, "get_knock").await {
        Ok(_) => knock::get_json(body).await,
        Err(refused) => refused,
    }
}

/// path: POST /api/admin/knocks/accept
pub async fn accept(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match require_scope(caller, "accept_knock").await {
        Ok(_) => knock::accept_json(caller, body).await,
        Err(refused) => refused,
    }
}

/// path: POST /api/admin/knocks/reject
pub async fn reject(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match require_scope(caller, "reject_knock").await {
        Ok(_) => knock::reject_json(caller, body).await,
        Err(refused) => refused,
    }
}

/// path: POST /api/admin/knocks/delete
pub async fn delete(caller: &Caller, body: JsonValue) -> GrimoireResponse<JsonValue> {
    match require_scope(caller, "delete_knock").await {
        Ok(_) => knock::delete_json(body).await,
        Err(refused) => refused,
    }
}
