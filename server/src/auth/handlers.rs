//! authentication route handlers

use axum::{extract::Extension, response::IntoResponse, Json};
use grimoire::users::{ApiKeyRegenerateResponse, RedeemInviteRequest, UserService, WhoAmIResponse};
use tower_sessions::Session;

use crate::{
    auth::middleware::AuthenticatedUser, auth::session, error::ApiError, error::ApiResult,
};

// Re-export webauthn handlers when feature is enabled
#[cfg(feature = "webauthn")]
pub use crate::auth::freq_webauthn::{login_finish, login_start, register_finish, register_start};

/// whoami handler - returns current authenticated user
///
/// requires authentication middleware
pub async fn whoami(Extension(user): Extension<AuthenticatedUser>) -> ApiResult<impl IntoResponse> {
    let response = WhoAmIResponse {
        user_id: user.user_id,
        username: user.username,
        role: user.role.to_string(),
    };
    Ok(Json(response))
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
    let service = UserService::new();

    let response = service.api_key_status(&user.user_id).await;
    if !response.is_success() {
        if response
            .errors
            .iter()
            .any(|error| error.error_type == "user_not_found")
        {
            return Err(ApiError::Unauthorized);
        }
        return Err(ApiError::Internal(response.message));
    }
    let status = response
        .data
        .ok_or_else(|| ApiError::Internal("api key status missing".to_string()))?;
    Ok(Json(status))
}

/// regenerate api key - generate new api key for current user
///
/// requires authentication middleware
pub async fn regenerate_api_key(
    Extension(user): Extension<AuthenticatedUser>,
) -> ApiResult<impl IntoResponse> {
    let service = UserService::new();

    let api_key_response = service.generate_api_key(&user.user_id).await;
    if !api_key_response.is_success() {
        return Err(ApiError::Internal(format!(
            "Failed to generate API key: {}",
            api_key_response.message
        )));
    }

    let updated_user = api_key_response.data.ok_or_else(|| {
        ApiError::Internal("User data missing after API key generation".to_string())
    })?;

    let api_key = updated_user
        .api_key
        .ok_or_else(|| ApiError::Internal("API key not generated".to_string()))?;

    let response = ApiKeyRegenerateResponse {
        api_key: api_key.clone(),
        message:
            "API key regenerated successfully. Save this key securely - it won't be shown again."
                .to_string(),
    };

    Ok(Json(response))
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

    let response = UserService::new()
        .redeem_invite(&request.invite_code, request.username.as_deref(), None)
        .await;
    if !response.is_success() {
        if response
            .errors
            .iter()
            .any(|error| error.error_type == "database_error")
        {
            tracing::error!(errors = ?response.errors, "invite redemption failed");
            return Err(ApiError::Internal(response.message));
        }
        return Err(ApiError::BadRequest(response.message));
    }
    let message = response.message;
    let redeemed = response
        .data
        .ok_or_else(|| ApiError::Internal("redeemed invite missing".to_string()))?;
    let user = redeemed.user;

    session::save_session(&session, &user.id, &user.username, &user.role.to_string()).await?;

    Ok(Json(serde_json::json!({
        "message": message,
        "user": {
            "id": user.id,
            "username": user.username,
            "role": user.role.to_string(),
        }
    })))
}
