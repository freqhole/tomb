//! freq_webauthn - webauthn http handlers
//!
//! drive haruspex's `Ceremony` (through grimoire's `webauthn_ceremony`, which
//! supplies the origin rules and the store) for the four passkey routes. the
//! session carries only the ceremony's nonce between a start and finish call;
//! the challenge state lives in haruspex's own sqlite-backed challenge store,
//! keyed by that nonce.
//!
//! this module is only compiled when the `webauthn` feature is enabled.

use axum::{extract::Extension, response::IntoResponse, Json};
use tower_sessions::Session;

use crate::{auth::middleware::ValidatedOrigin, auth::session, error::ApiError, state::AppState};
use grimoire::users::webauthn_ceremony::{self, user_from_account, CeremonyError};
use grimoire::users::{RegisterStartRequest, StartLoginRequest};

impl From<CeremonyError> for ApiError {
    fn from(err: CeremonyError) -> Self {
        match err {
            CeremonyError::BadRequest(msg) => ApiError::BadRequest(msg),
            CeremonyError::Forbidden(msg) => ApiError::BadRequest(msg),
            CeremonyError::Internal(msg) => ApiError::Internal(msg),
        }
    }
}

/// session key for the nonce carried between register_start and
/// register_finish. separate from `LOGIN_NONCE_KEY` so a session with a
/// registration in progress doesn't collide with a concurrent login.
const REGISTER_NONCE_KEY: &str = "webauthn_register_nonce";
/// session key for the nonce carried between login_start and login_finish
/// (covers both the targeted and discoverable flows).
const LOGIN_NONCE_KEY: &str = "webauthn_login_nonce";

/// the nonce a start call stored in the session.
async fn stored_nonce(session: &Session, key: &str, missing: &str) -> Result<String, ApiError> {
    session
        .get(key)
        .await
        .map_err(|e| ApiError::Internal(format!("failed to get session: {}", e)))?
        .ok_or_else(|| ApiError::BadRequest(missing.to_string()))
}

async fn store_nonce(session: &Session, key: &str, nonce: String) -> Result<(), ApiError> {
    session
        .insert(key, nonce)
        .await
        .map_err(|e| ApiError::Internal(format!("failed to save session: {}", e)))
}

/// start webauthn registration - create challenge for new credential
pub async fn register_start(
    Extension(_state): Extension<AppState>,
    Extension(origin): Extension<ValidatedOrigin>,
    session: Session,
    Json(request): Json<RegisterStartRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let (challenge, nonce) = webauthn_ceremony::open(false)
        .await?
        .api()
        .register_start(
            &origin.0,
            &request.username,
            request.invite_code.as_deref(),
            None,
        )
        .await?;
    store_nonce(&session, REGISTER_NONCE_KEY, nonce).await?;
    Ok(Json(challenge))
}

/// finish webauthn registration - validate credential and create user
pub async fn register_finish(
    Extension(_state): Extension<AppState>,
    Extension(origin): Extension<ValidatedOrigin>,
    session: Session,
    Json(credential): Json<serde_json::Value>,
) -> Result<impl IntoResponse, ApiError> {
    let nonce = stored_nonce(&session, REGISTER_NONCE_KEY, "no registration in progress").await?;
    let account = webauthn_ceremony::open(false)
        .await?
        .api()
        .register_finish(&origin.0, &nonce, credential, None)
        .await?;
    let user = user_from_account(account);

    // create session to auto-login
    session::save_session(&session, &user.id, &user.username, &user.role.to_string()).await?;
    session
        .remove_value(REGISTER_NONCE_KEY)
        .await
        .map_err(|error| {
            ApiError::Internal(format!("failed to clear registration session: {error}"))
        })?;

    Ok(Json(serde_json::json!({
        "success": true,
        "message": "Registration successful",
        "user": {
            "id": user.id,
            "username": user.username,
            "role": user.role.to_string(),
        }
    })))
}

/// start webauthn authentication - create challenge
///
/// if `username` is omitted, issues a discoverable-credential challenge
/// (empty allowCredentials); the user is identified during finish.
pub async fn login_start(
    Extension(_state): Extension<AppState>,
    Extension(origin): Extension<ValidatedOrigin>,
    session: Session,
    Json(request): Json<StartLoginRequest>,
) -> Result<impl IntoResponse, ApiError> {
    let (challenge, nonce) = webauthn_ceremony::open(false)
        .await?
        .api()
        .login_start(&origin.0, request.username.as_deref())
        .await?;
    store_nonce(&session, LOGIN_NONCE_KEY, nonce).await?;
    Ok(Json(challenge))
}

/// finish webauthn authentication - validate and create session
pub async fn login_finish(
    Extension(_state): Extension<AppState>,
    Extension(origin): Extension<ValidatedOrigin>,
    session: Session,
    Json(credential): Json<serde_json::Value>,
) -> Result<impl IntoResponse, ApiError> {
    let nonce = stored_nonce(&session, LOGIN_NONCE_KEY, "no authentication in progress").await?;
    let _ = session.remove_value(LOGIN_NONCE_KEY).await;

    let account = webauthn_ceremony::open(false)
        .await?
        .api()
        .login_finish(&origin.0, &nonce, credential, None)
        .await?;
    let user = user_from_account(account);

    session::save_session(&session, &user.id, &user.username, &user.role.to_string()).await?;

    Ok(Json(serde_json::json!({
        "success": true,
        "message": "Login successful",
        "user": {
            "id": user.id,
            "username": user.username,
            "role": user.role.to_string(),
        }
    })))
}
