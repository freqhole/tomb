//! knock request handlers: public endpoints for P2P access requests.

use crate::api_registry::{Domain, Method, RouteAuth, RouteInfo};
use crate::federation::knock;
use crate::response::GrimoireResponse;
use serde_json::Value as JsonValue;

/// route metadata for knock requests
pub const ROUTES: &[RouteInfo] = &[
    RouteInfo {
        name: "create_knock_public",
        path: "/api/knock",
        method: Method::POST,
        domain: Domain::Admin,
        request_type: "CreateKnockRequest",
        response_type: "KnockRequest",
        auth: RouteAuth::Public,
    },
    RouteInfo {
        name: "get_knock_status_public",
        path: "/api/knock/status",
        method: Method::GET,
        domain: Domain::Admin,
        request_type: "String",
        response_type: "KnockStatusResponse",
        auth: RouteAuth::Public,
    },
];

/// path: POST /api/knock
pub async fn create(body: JsonValue) -> GrimoireResponse<JsonValue> {
    knock::create_json(body).await
}

/// path: POST /api/knock/status
pub async fn status(body: JsonValue) -> GrimoireResponse<JsonValue> {
    knock::status_json(body).await
}
