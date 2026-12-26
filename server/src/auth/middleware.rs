//! authentication middleware

use axum::{
    extract::{Extension, Request},
    http::HeaderMap,
    middleware::Next,
    response::Response,
};
use tower_sessions::Session;
use uuid::Uuid;

use haruspex::auth::sqlite::SqliteAuthStore;
use haruspex::auth::{AuthFailure, AuthResolver};

use crate::{auth::session, error::ApiError, state::AppState};

/// validated webauthn origin config extracted from request
///
/// middleware validates the request Origin header against config.allowed_origins
/// and injects this into request extensions for webauthn handlers to use
#[derive(Debug, Clone)]
pub struct ValidatedOrigin(pub String);

/// authenticated user extracted from session/api key
///
/// injected into request extensions by auth middleware
#[derive(Debug, Clone)]
pub struct AuthenticatedUser {
    pub user_id: String,
    pub username: String,
    pub role: grimoire::users::UserRole,
}

impl From<grimoire::users::User> for AuthenticatedUser {
    fn from(user: grimoire::users::User) -> Self {
        Self {
            user_id: user.id,
            username: user.username,
            role: user.role,
        }
    }
}

/// the api keys a request presents, in the order they are tried: the
/// Authorization header, then the query string.
///
/// the query form exists because <audio> / <img> elements can't set headers
/// (charnel's loopback media server).
fn request_api_keys(request: &Request) -> Vec<String> {
    let bearer = request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::to_string);
    bearer
        .into_iter()
        .chain(extract_api_key_from_query(request.uri().query()))
        .collect()
}

/// the active user behind a request's credentials: the session (read fresh,
/// so a role change or deletion applies at once), then its api keys. whether
/// an account is active is haruspex's call; this only finds the credential.
async fn request_user(
    session: &Session,
    api_keys: Vec<String>,
) -> Result<Option<AuthenticatedUser>, ApiError> {
    if let Some(session_data) = session::load_session(session).await? {
        if let Ok(account_id) = Uuid::parse_str(&session_data.user_id) {
            let pool = grimoire::database::connect_haruspex()
                .await
                .map_err(|error| ApiError::Internal(error.to_string()))?;
            match SqliteAuthStore::new(pool).by_account(account_id).await {
                Ok(account) => {
                    return Ok(Some(AuthenticatedUser {
                        user_id: account.id.simple().to_string(),
                        username: account.username,
                        role: account.role,
                    }))
                }
                Err(AuthFailure::Store(error)) => {
                    return Err(ApiError::Internal(error.to_string()))
                }
                Err(_) => {}
            }
        }
    }
    for api_key in api_keys {
        let response = grimoire::users::find_user_by_api_key(&api_key).await;
        if let Some(user) = response.data {
            return Ok(Some(user.into()));
        }
    }
    Ok(None)
}

/// require authentication middleware
///
/// validates session cookie or api key
/// injects AuthenticatedUser into request extensions
pub async fn require_auth(
    session: Session,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let user = request_user(&session, request_api_keys(&request))
        .await?
        .ok_or(ApiError::Unauthorized)?;
    request.extensions_mut().insert(user);
    Ok(next.run(request).await)
}

/// optional authentication middleware
///
/// similar to require_auth but allows requests to proceed without auth
/// injects AuthenticatedUser only if valid auth provided
pub async fn optional_auth(session: Session, mut request: Request, next: Next) -> Response {
    match request_user(&session, request_api_keys(&request)).await {
        Ok(Some(user)) => {
            request.extensions_mut().insert(user);
        }
        Ok(None) => {}
        Err(error) => tracing::warn!(%error, "failed to authenticate request"),
    }
    next.run(request).await
}

/// extract `api_key` from a query string.
///
/// returns the value of the FIRST `api_key=...` pair, or `None` if absent.
/// also accepts the alias `apiKey` (camelCase) for js-friendliness. no
/// percent-decoding: our api keys are 64-char hex strings that never need
/// escaping, and we control all callers (loopback embedded server only).
fn extract_api_key_from_query(query: Option<&str>) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        let v = it.next().unwrap_or("");
        if k == "api_key" || k == "apiKey" {
            return Some(v.to_string());
        }
    }
    None
}

/// validate origin middleware
///
/// validates request Origin header against config.auth.allowed_origins
/// injects ValidatedOrigin into request extensions for webauthn handlers
///
/// this allows supporting multiple origins (prod, staging, localhost) at runtime
/// also supports "any" in allowed_origins to accept any origin
pub async fn validate_origin(
    Extension(state): Extension<AppState>,
    headers: HeaderMap,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    // Extract Origin header
    let origin = headers
        .get("origin")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| ApiError::BadRequest("missing or invalid origin header".to_string()))?;

    // Check if webauthn is enabled
    let server_config = state
        .config
        .server
        .as_ref()
        .ok_or_else(|| ApiError::Internal("server config missing".to_string()))?;

    if !server_config.auth.webauthn_enabled {
        return Err(ApiError::BadRequest("webauthn not enabled".to_string()));
    }

    // Check if origin matches any configured origin (or "any" is configured)
    if server_config.auth.is_origin_allowed(origin) {
        // Valid origin - inject into extensions for handler use
        request
            .extensions_mut()
            .insert(ValidatedOrigin(origin.to_string()));
        Ok(next.run(request).await)
    } else {
        Err(ApiError::BadRequest(format!(
            "origin '{}' not allowed for webauthn",
            origin
        )))
    }
}
