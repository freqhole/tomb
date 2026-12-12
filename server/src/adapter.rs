//! offal HTTP adapter
//!
//! generic handler that routes requests through offal dispatch.
//! converts axum extractors <-> offal types.

use axum::{
    extract::{Extension, Request},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use grimoire::api_registry::Method as OffalMethod;
use grimoire::offal::{dispatch, Caller};
use grimoire::response::GrimoireResponse;
use serde_json::Value as JsonValue;

use crate::auth::middleware::AuthenticatedUser;

/// convert AuthenticatedUser to offal Caller
impl From<&AuthenticatedUser> for Caller {
    fn from(user: &AuthenticatedUser) -> Self {
        Caller::new(&user.user_id, &user.username, user.role)
    }
}

/// convert axum Method to offal Method
fn to_offal_method(method: &axum::http::Method) -> Option<OffalMethod> {
    match method.as_str() {
        "GET" => Some(OffalMethod::GET),
        "POST" => Some(OffalMethod::POST),
        "PATCH" => Some(OffalMethod::PATCH),
        "HEAD" => Some(OffalMethod::HEAD),
        _ => None,
    }
}

/// generic offal dispatch handler
///
/// routes the request through grimoire::offal::dispatch() and returns JSON response.
/// path params (e.g. /api/playlists/{id}) are extracted by offal dispatch itself.
pub async fn offal_handler(
    Extension(user): Extension<AuthenticatedUser>,
    request: Request,
) -> Response {
    let path = request.uri().path().to_string();
    let method = to_offal_method(request.method());

    let body: JsonValue = match extract_body(request).await {
        Ok(b) => b,
        Err(e) => {
            return error_response(StatusCode::BAD_REQUEST, "bad_request", &e);
        }
    };

    let caller = Caller::from(&user);
    let response = dispatch(&path, &caller, body, method).await;

    grimoire_to_response(response, true).await
}

/// offal handler for unauthenticated (public) routes
pub async fn offal_public_handler(request: Request) -> Response {
    let path = request.uri().path().to_string();
    let method = to_offal_method(request.method());

    let body: JsonValue = match extract_body(request).await {
        Ok(b) => b,
        Err(e) => {
            return error_response(StatusCode::BAD_REQUEST, "bad_request", &e);
        }
    };

    // public routes use anonymous caller with Viewer role (lowest privilege)
    let caller = Caller::new("anonymous", "anonymous", grimoire::users::UserRole::Viewer);
    let response = dispatch(&path, &caller, body, method).await;

    grimoire_to_response(response, false).await
}

/// extract body as JSON value
async fn extract_body(request: Request) -> Result<JsonValue, String> {
    let bytes = match axum::body::to_bytes(request.into_body(), 10 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return Err(format!("failed to read body: {}", e)),
    };

    if bytes.is_empty() {
        return Ok(JsonValue::Null);
    }

    serde_json::from_slice(&bytes).map_err(|e| format!("invalid JSON: {}", e))
}

/// convert GrimoireResponse to axum Response
async fn grimoire_to_response(resp: GrimoireResponse<JsonValue>, authenticated: bool) -> Response {
    let status = if resp.success {
        StatusCode::OK
    } else {
        error_status(&resp)
    };

    match grimoire::offal::response_json(&resp, authenticated).await {
        Ok(json) => (status, Json(json)).into_response(),
        Err(error) => {
            tracing::warn!(%error, "could not serialize API response");
            error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "serialization_error",
                &error.to_string(),
            )
        }
    }
}

/// determine HTTP status code from error response
fn error_status(resp: &GrimoireResponse<JsonValue>) -> StatusCode {
    if let Some(err) = resp.errors.first() {
        match err.error_type.as_str() {
            "unauthorized" => StatusCode::UNAUTHORIZED,
            "forbidden" | "access_denied" => StatusCode::FORBIDDEN,
            "not_found" | "route_not_found" => StatusCode::NOT_FOUND,
            "bad_request" | "validation_error" => StatusCode::BAD_REQUEST,
            "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
            "conflict" | "duplicate" => StatusCode::CONFLICT,
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    }
}

/// create JSON error response
fn error_response(status: StatusCode, error_type: &str, message: &str) -> Response {
    let body = serde_json::json!({
        "success": false,
        "message": message,
        "errors": [{
            "error_type": error_type,
            "title": error_type.replace('_', " "),
            "detail": message
        }]
    });
    (status, Json(body)).into_response()
}
