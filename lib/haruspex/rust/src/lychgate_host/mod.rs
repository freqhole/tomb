//! HTTP accounts, passkeys, and group administration for a lychgate.
//!
//! mount [`router`] beside the app's other routes. the app supplies its stores
//! and host policy; this adapter must not depend on apps or storage adapters.
//! remove the mount to disable HTTP hosting without changing account data.

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Serialize;
use std::{future::Future, pin::Pin, sync::Arc};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_sessions::{cookie::SameSite, Expiry, SessionManagerLayer, SessionStore};
use webauthn_rs::{prelude::Url, WebauthnBuilder};

use crate::{
    challenge::ChallengeStore,
    credential::CredentialStore,
    error::StoreError,
    group::{GroupManagementError, ManagedGroupStore},
    identity::{Identity, IdentityCompareAndSetStore},
    invite::InviteStore,
    registration::{
        completion::{RegistrationAccountCompletion, RegistrationStore},
        RegistrationAccounts, RegistrationError,
    },
    webauthn::{WebauthnCeremony, WebauthnError},
};

mod accounts;
mod groups;

/// the HTTP and passkey policy for one lychgate.
#[non_exhaustive]
pub struct LychgateHostConfig {
    /// exact browser origins (scheme, host, and optional port); no wildcards.
    /// only the configured WebAuthn origin can use the passkey routes.
    pub allowed_origins: Vec<HeaderValue>,
    pub session_cookie_secure: bool,
    pub session_cookie_same_site: SameSite,
    pub session_cookie_expiry: Expiry,
    allowed_hosts: Vec<HeaderValue>,
    webauthn_origin: String,
    rp_id: String,
    rp_name: String,
    session_cookie_name: String,
}

impl LychgateHostConfig {
    /// `allowed_hosts` contains the exact API Host values, including ports.
    /// the WebAuthn origin is initially the only allowed browser origin.
    pub fn new(
        allowed_hosts: Vec<HeaderValue>,
        webauthn_origin: Url,
        rp_id: impl Into<String>,
        rp_name: impl Into<String>,
        session_cookie_name: impl Into<String>,
    ) -> Result<Self, WebauthnError> {
        let rp_id = rp_id.into();
        if !matches!(webauthn_origin.scheme(), "http" | "https") {
            return Err(WebauthnError::Ceremony("expected an HTTP(S) origin".into()));
        }
        WebauthnBuilder::new(&rp_id, &webauthn_origin)
            .map_err(|error| WebauthnError::Ceremony(error.to_string()))?;
        let webauthn_origin = webauthn_origin.origin().ascii_serialization();
        let allowed_origins = vec![webauthn_origin
            .parse()
            .map_err(|error| WebauthnError::Ceremony(format!("invalid origin header: {error}")))?];
        Ok(Self {
            allowed_hosts,
            allowed_origins,
            webauthn_origin,
            rp_id,
            rp_name: rp_name.into(),
            session_cookie_name: session_cookie_name.into(),
            session_cookie_secure: true,
            session_cookie_same_site: SameSite::Strict,
            session_cookie_expiry: Expiry::OnInactivity(time::Duration::hours(12)),
        })
    }
}

/// one identity store for account lookup, registration preparation and completion.
pub trait LychgateIdentityStore:
    IdentityCompareAndSetStore + RegistrationAccounts + RegistrationAccountCompletion
{
}

impl<T> LychgateIdentityStore for T where
    T: IdentityCompareAndSetStore + RegistrationAccounts + RegistrationAccountCompletion
{
}

type UsernameLookupFuture =
    Pin<Box<dyn Future<Output = Result<Option<Identity>, StoreError>> + Send>>;

/// the app's store implementations for the HTTP routes.
pub struct LychgateHostStores {
    identities: Arc<dyn LychgateIdentityStore>,
    find_by_username: Box<dyn Fn(String) -> UsernameLookupFuture + Send + Sync>,
    credentials: Box<dyn CredentialStore>,
    challenges: Box<dyn ChallengeStore>,
    invites: Box<dyn InviteStore>,
    registrations: Box<dyn RegistrationStore>,
    groups: Box<dyn ManagedGroupStore>,
}

impl LychgateHostStores {
    /// `find_by_username` resolves targeted passkey login using the same store
    /// as registration and session reads.
    pub fn new<I, F>(
        identities: I,
        credentials: impl CredentialStore + 'static,
        challenges: impl ChallengeStore + 'static,
        invites: impl InviteStore + 'static,
        registrations: impl RegistrationStore + 'static,
        groups: impl ManagedGroupStore + 'static,
        find_by_username: impl Fn(Arc<I>, String) -> F + Send + Sync + 'static,
    ) -> Self
    where
        I: LychgateIdentityStore + 'static,
        F: Future<Output = Result<Option<Identity>, StoreError>> + Send + 'static,
    {
        let identities = Arc::new(identities);
        let lookup_store = identities.clone();
        Self {
            identities,
            find_by_username: Box::new(move |name| -> UsernameLookupFuture {
                Box::pin(find_by_username(lookup_store.clone(), name))
            }),
            credentials: Box::new(credentials),
            challenges: Box::new(challenges),
            invites: Box::new(invites),
            registrations: Box::new(registrations),
            groups: Box::new(groups),
        }
    }
}

struct Host {
    config: LychgateHostConfig,
    stores: LychgateHostStores,
}

impl Host {
    fn ceremony(&self) -> WebauthnCeremony<'_> {
        WebauthnCeremony {
            rp_id: &self.config.rp_id,
            rp_name: &self.config.rp_name,
            credentials: self.stores.credentials.as_ref(),
            challenges: self.stores.challenges.as_ref(),
            identities: self.stores.identities.as_ref(),
        }
    }
}

/// build the account and group HTTP routes with their own CORS and session layers.
pub fn router(
    (stores, sessions): (LychgateHostStores, impl SessionStore + Clone),
    config: LychgateHostConfig,
) -> Router {
    let session_layer = SessionManagerLayer::new(sessions)
        .with_name(config.session_cookie_name.clone())
        .with_secure(config.session_cookie_secure)
        .with_same_site(config.session_cookie_same_site)
        .with_expiry(config.session_cookie_expiry);
    let host = Arc::new(Host { config, stores });
    let cors_host = host.clone();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin, _| {
            cors_host.config.allowed_origins.contains(origin)
        }))
        .allow_credentials(true)
        .allow_methods([Method::GET, Method::POST])
        .allow_headers([header::CONTENT_TYPE]);
    Router::new()
        .route("/api/register/start", post(accounts::register_start))
        .route("/api/register/finish", post(accounts::register_finish))
        .route("/api/login/start", post(accounts::login_start))
        .route("/api/login/finish", post(accounts::login_finish))
        .route_layer(middleware::from_fn_with_state(host.clone(), passkey_origin))
        .route("/api/whoami", get(accounts::whoami))
        .route("/api/logout", post(accounts::logout))
        .route(
            "/api/groups",
            get(groups::groups).post(groups::create_group),
        )
        .route(
            "/api/groups/{group}/members",
            get(groups::members).post(groups::change_member),
        )
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn_with_state(host.clone(), trusted_origin))
        .layer(session_layer)
        .layer(cors)
        .with_state(host)
}

type ApiResult<T> = Result<Json<Success<T>>, ApiError>;

#[derive(Serialize)]
struct Success<T> {
    success: bool,
    data: T,
}

fn success<T>(data: T) -> Json<Success<T>> {
    Json(Success {
        success: true,
        data,
    })
}

struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let message = if self.0.is_server_error() {
            tracing::error!(code = "account.request_failed", "account request failed");
            "account request failed; retry or sign in".to_string()
        } else {
            self.1
        };
        (
            self.0,
            Json(serde_json::json!({
                "success": false, "error": message, "retryable": self.0.is_server_error(),
            })),
        )
            .into_response()
    }
}

impl From<RegistrationError> for ApiError {
    fn from(error: RegistrationError) -> Self {
        let status = match &error {
            RegistrationError::AccountLookup(_) => StatusCode::INTERNAL_SERVER_ERROR,
            RegistrationError::Store(StoreError::Conflict(_)) => StatusCode::CONFLICT,
            RegistrationError::Store(_) | RegistrationError::Webauthn(WebauthnError::Store(_)) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
            _ => StatusCode::BAD_REQUEST,
        };
        Self(status, error.to_string())
    }
}

impl From<StoreError> for ApiError {
    fn from(error: StoreError) -> Self {
        RegistrationError::Store(error).into()
    }
}

impl From<WebauthnError> for ApiError {
    fn from(error: WebauthnError) -> Self {
        RegistrationError::Webauthn(error).into()
    }
}

impl From<GroupManagementError> for ApiError {
    fn from(error: GroupManagementError) -> Self {
        match error {
            GroupManagementError::Store(error) => error.into(),
            GroupManagementError::NotAuthorized => Self(StatusCode::FORBIDDEN, error.to_string()),
            _ => Self(StatusCode::BAD_REQUEST, error.to_string()),
        }
    }
}

impl From<tower_sessions::session::Error> for ApiError {
    fn from(error: tower_sessions::session::Error) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
    }
}

fn untrusted_origin() -> Response {
    ApiError(StatusCode::FORBIDDEN, "untrusted request origin".into()).into_response()
}

async fn trusted_origin(State(host): State<Arc<Host>>, req: Request, next: Next) -> Response {
    let mut hosts = req.headers().get_all(header::HOST).iter();
    let mut origins = req.headers().get_all(header::ORIGIN).iter();
    let allowed_host = hosts
        .next()
        .is_some_and(|value| host.config.allowed_hosts.contains(value));
    let allowed_origin = match origins.next() {
        Some(value) => host.config.allowed_origins.contains(value),
        None => req.method() == Method::GET,
    };
    if !allowed_host || !allowed_origin || hosts.next().is_some() || origins.next().is_some() {
        return untrusted_origin();
    }
    next.run(req).await
}

async fn passkey_origin(State(host): State<Arc<Host>>, req: Request, next: Next) -> Response {
    match req.headers().get(header::ORIGIN) {
        Some(origin) if origin == host.config.webauthn_origin.as_str() => next.run(req).await,
        _ => untrusted_origin(),
    }
}

fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

#[cfg(test)]
mod tests;
