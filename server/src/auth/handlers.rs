//! authentication route handlers: the session and cookie edges; the work is
//! grimoire's offal handlers over haruspex's `ProfileApi`.

use axum::{extract::Extension, response::IntoResponse, Json};
use grimoire::offal::{auth::users as profile, Caller};
use grimoire::response::GrimoireResponse;
use grimoire::users::{RedeemInviteRequest, WhoAmIResponse};
use serde_json::Value;
use tower_sessions::Session;

use crate::{
    auth::middleware::AuthenticatedUser, auth::session, error::ApiError, error::ApiResult,
};

// Re-export webauthn handlers when feature is enabled
#[cfg(feature = "webauthn")]
pub use crate::auth::freq_webauthn::{login_finish, login_start, register_finish, register_start};

fn caller(user: &AuthenticatedUser) -> Caller {
    Caller::new(user.user_id.clone(), user.username.clone(), user.role)
}

/// a response's data, or the http error its failure maps to: for a signed-in
/// caller an unknown account is unauthorized; a storage failure is ours;
/// anything else the caller's.
fn data_or_error(response: GrimoireResponse<Value>, signed_in: bool) -> ApiResult<Value> {
    let has = |kinds: &[&str]| {
        response
            .errors
            .iter()
            .any(|error| kinds.contains(&error.error_type.as_str()))
    };
    if response.success {
        return Ok(response.data.unwrap_or(Value::Null));
    }
    if signed_in && has(&["account_not_found", "user_not_found"]) {
        return Err(ApiError::Unauthorized);
    }
    if has(&["database_error", "api_key_store_failed"]) {
        tracing::error!(errors = ?response.errors, "auth request failed");
        return Err(ApiError::Internal(response.message));
    }
    Err(ApiError::BadRequest(response.message))
}

/// whoami handler - returns current authenticated user
///
/// requires authentication middleware
pub async fn whoami(Extension(user): Extension<AuthenticatedUser>) -> ApiResult<impl IntoResponse> {
    Ok(Json(WhoAmIResponse {
        user_id: user.user_id,
        username: user.username,
        role: user.role.to_string(),
    }))
}

/// logout handler - destroys current session
///
/// requires authentication middleware
pub async fn logout(session: Session) -> ApiResult<impl IntoResponse> {
    session::delete_session(&session).await?;
    Ok(Json(serde_json::json!({
        "message": "logged out successfully"
    })))
}

/// get api key status - check if current user has an api key
///
/// requires authentication middleware
pub async fn api_key_status(
    Extension(user): Extension<AuthenticatedUser>,
) -> ApiResult<impl IntoResponse> {
    let response = profile::api_key_status(&caller(&user), Value::Null).await;
    data_or_error(response, true).map(Json)
}

/// regenerate api key - generate new api key for current user
///
/// requires authentication middleware
pub async fn regenerate_api_key(
    Extension(user): Extension<AuthenticatedUser>,
) -> ApiResult<impl IntoResponse> {
    let response = profile::regenerate_api_key(&caller(&user), Value::Null).await;
    data_or_error(response, true).map(Json)
}

/// redeem invite handler - creates session from invite code
///
/// for regular invite codes: creates a new user and session (requires username)
/// for account-link codes: creates a session for the existing linked user (no username needed)
/// does not require authentication
pub async fn redeem_invite(
    headers: axum::http::HeaderMap,
    session: Session,
    Json(request): Json<RedeemInviteRequest>,
) -> Result<impl IntoResponse, ApiError> {
    if headers.contains_key("X-Peer-Node-Id") || request.node_id.is_some() {
        return Err(ApiError::BadRequest(
            "HTTP invite redemption cannot verify a peer node; use the P2P connection".to_string(),
        ));
    }

    let guest = Caller::new("", "", grimoire::users::UserRole::least_privileged());
    let body = serde_json::to_value(&request)
        .map_err(|error| ApiError::Internal(format!("failed to encode request: {error}")))?;
    let redeemed = data_or_error(profile::redeem_invite(&guest, body).await, false)?;

    let user = &redeemed["user"];
    let field = |name: &str| user[name].as_str().unwrap_or_default().to_string();
    session::save_session(&session, &field("id"), &field("username"), &field("role")).await?;
    Ok(Json(redeemed))
}
