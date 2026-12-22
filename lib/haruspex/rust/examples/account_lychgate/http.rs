use axum::{
    extract::{DefaultBodyLimit, Path, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use haruspex::{
    challenge::sqlite::SqliteChallengeStore,
    credential::sqlite::SqliteCredentialStore,
    group::{
        sqlite::SqliteGroupStore, store::ManagedGroupMember, Group, GroupManagementError,
        GroupStore, ManagedGroupStore,
    },
    identity::{sqlite::SqliteIdentityStore, Identity, IdentityStore},
    invite::sqlite::SqliteInviteStore,
    registration::{
        completion::{finish_registration, FinishRegistrationArgs},
        prepare_registration,
        sqlite::SqliteRegistrationStore,
        RegistrationError,
    },
    webauthn::{RegisterStartArgs, WebauthnCeremony, WebauthnError},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::SqlitePool;
use std::sync::Arc;
use tower_sessions::Session;
use uuid::Uuid;

struct Hub {
    origin: String,
    rp_id: String,
    port: u16,
    credentials: SqliteCredentialStore,
    challenges: SqliteChallengeStore,
    identities: SqliteIdentityStore,
    invites: SqliteInviteStore,
    registrations: SqliteRegistrationStore,
    groups: SqliteGroupStore,
}
impl Hub {
    fn ceremony(&self) -> WebauthnCeremony<'_> {
        WebauthnCeremony {
            rp_id: &self.rp_id,
            rp_name: "haruspex",
            credentials: &self.credentials,
            challenges: &self.challenges,
            identities: &self.identities,
        }
    }
}
pub fn router(pool: SqlitePool, origin: String, rp_id: String, port: u16) -> Router {
    let hub = Arc::new(Hub {
        origin,
        rp_id,
        port,
        credentials: SqliteCredentialStore::new(pool.clone()),
        challenges: SqliteChallengeStore::new(pool.clone()),
        identities: SqliteIdentityStore::new(pool.clone()),
        invites: SqliteInviteStore::new(pool.clone()),
        registrations: SqliteRegistrationStore::new(pool.clone()),
        groups: SqliteGroupStore::new(pool),
    });
    Router::new()
        .route("/api/register/start", post(register_start))
        .route("/api/register/finish", post(register_finish))
        .route("/api/login/start", post(login_start))
        .route("/api/login/finish", post(login_finish))
        .route("/api/whoami", get(whoami))
        .route("/api/logout", post(logout))
        .route("/api/groups", get(groups).post(create_group))
        .route(
            "/api/groups/{group}/members",
            get(members).post(change_member),
        )
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn_with_state(hub.clone(), trusted_origin))
        .with_state(hub)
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
            tracing::error!(error = %self.1, "account request failed");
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
            RegistrationError::Store(haruspex::error::StoreError::Conflict(_)) => {
                StatusCode::CONFLICT
            }
            RegistrationError::Store(_) | RegistrationError::Webauthn(WebauthnError::Store(_)) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
            _ => StatusCode::BAD_REQUEST,
        };
        Self(status, error.to_string())
    }
}
impl From<haruspex::error::StoreError> for ApiError {
    fn from(error: haruspex::error::StoreError) -> Self {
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
async fn trusted_origin(State(hub): State<Arc<Hub>>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get("host")
        .and_then(|host| host.to_str().ok());
    let localhost = format!("localhost:{}", hub.port);
    let loopback = format!("127.0.0.1:{}", hub.port);
    let origin = req
        .headers()
        .get("origin")
        .and_then(|value| value.to_str().ok());
    if !matches!(host, Some(host) if host == localhost || host == loopback)
        || origin.is_some_and(|origin| origin != hub.origin)
        || (req.method() != axum::http::Method::GET && origin != Some(hub.origin.as_str()))
    {
        return ApiError(
            StatusCode::FORBIDDEN,
            "untrusted request origin".to_string(),
        )
        .into_response();
    }
    next.run(req).await
}
fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}
fn unauthorized() -> ApiError {
    ApiError(
        StatusCode::UNAUTHORIZED,
        "authentication required".to_string(),
    )
}
async fn actor(hub: &Hub, session: &Session) -> Result<Identity, ApiError> {
    let id: Uuid = session.get("identity").await?.ok_or_else(unauthorized)?;
    hub.identities
        .get_identity(id)
        .await?
        .filter(|account| account.deleted_at.is_none() && account.username.is_some())
        .ok_or_else(unauthorized)
}
async fn sign_in(session: &Session, identity: Uuid) -> Result<(), ApiError> {
    session.cycle_id().await?;
    session.insert("identity", identity).await?;
    Ok(())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Start {
    username: Option<String>,
    invite_code: Option<String>,
}
#[derive(Deserialize)]
struct Finish {
    nonce: String,
    credential: Value,
}
#[derive(Serialize)]
struct Challenge {
    nonce: String,
    challenge: Value,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    authenticated: bool,
    user_id: Uuid,
    username: String,
}
async fn account(hub: &Hub, id: Uuid) -> Result<Account, ApiError> {
    let identity = hub
        .identities
        .get_identity(id)
        .await?
        .filter(|account| account.deleted_at.is_none())
        .ok_or_else(unauthorized)?;
    Ok(Account {
        authenticated: true,
        user_id: id,
        username: identity.username.ok_or_else(unauthorized)?,
    })
}
async fn register_start(
    State(hub): State<Arc<Hub>>,
    Json(req): Json<Start>,
) -> ApiResult<Challenge> {
    let username = req
        .username
        .as_deref()
        .ok_or_else(|| ApiError(StatusCode::BAD_REQUEST, "username required".to_string()))?;
    let prepared = prepare_registration(
        &hub.identities,
        &hub.invites,
        &hub.identities,
        username,
        req.invite_code.as_deref(),
        now(),
    )
    .await?;
    let (challenge, nonce) = hub
        .ceremony()
        .register_start(
            &hub.origin,
            RegisterStartArgs {
                identity_id: prepared.identity_id,
                username,
                is_account_link: prepared.is_account_link,
                invite_code: req.invite_code.as_deref(),
                now: now(),
                challenge_ttl_secs: 300,
            },
        )
        .await?;
    Ok(success(Challenge { nonce, challenge }))
}
async fn register_finish(
    State(hub): State<Arc<Hub>>,
    session: Session,
    Json(req): Json<Finish>,
) -> ApiResult<Account> {
    let saved = finish_registration(
        &hub.ceremony(),
        &hub.registrations,
        &hub.invites,
        &hub.identities,
        FinishRegistrationArgs {
            origin: &hub.origin,
            nonce: &req.nonce,
            response: req.credential,
            node_id: None,
            now: now(),
            retry_ttl_secs: 300,
        },
    )
    .await?;
    let account = account(&hub, saved.identity_id).await?;
    sign_in(&session, saved.identity_id).await?;
    Ok(success(account))
}
async fn login_start(State(hub): State<Arc<Hub>>, Json(req): Json<Start>) -> ApiResult<Challenge> {
    let identity = match req.username.as_deref().filter(|name| !name.is_empty()) {
        Some(name) => Some(
            hub.identities
                .find_by_username(name)
                .await?
                .filter(|identity| identity.deleted_at.is_none())
                .ok_or_else(|| {
                    ApiError(
                        StatusCode::BAD_REQUEST,
                        "passkey authentication failed".to_string(),
                    )
                })?,
        ),
        None => None,
    };
    let targeted = identity
        .as_ref()
        .and_then(|identity| identity.username.as_deref().map(|name| (identity.id, name)));
    let (challenge, nonce) = hub
        .ceremony()
        .login_start(&hub.origin, targeted, now(), 300)
        .await?;
    Ok(success(Challenge { nonce, challenge }))
}
async fn login_finish(
    State(hub): State<Arc<Hub>>,
    session: Session,
    Json(req): Json<Finish>,
) -> ApiResult<Account> {
    let result = hub
        .ceremony()
        .login_finish(&hub.origin, &req.nonce, req.credential, None, now())
        .await?;
    let account = account(&hub, result.identity_id).await?;
    sign_in(&session, result.identity_id).await?;
    Ok(success(account))
}
async fn whoami(State(hub): State<Arc<Hub>>, session: Session) -> ApiResult<Account> {
    let identity = actor(&hub, &session).await?;
    Ok(success(account(&hub, identity.id).await?))
}
async fn logout(session: Session) -> ApiResult<()> {
    session.flush().await?;
    Ok(success(()))
}
#[derive(Deserialize)]
struct CreateGroup {
    name: String,
}
#[derive(Serialize)]
struct GroupSummary {
    #[serde(flatten)]
    group: Group,
    is_admin: bool,
}
async fn groups(State(hub): State<Arc<Hub>>, session: Session) -> ApiResult<Vec<GroupSummary>> {
    let actor = actor(&hub, &session).await?;
    let mut result = Vec::new();
    for id in hub.groups.groups_for(actor.id).await? {
        if let Some(group) = hub.groups.get_group(id).await? {
            let is_admin = hub.groups.admins_of(id).await?.contains(&actor.id);
            result.push(GroupSummary { group, is_admin });
        }
    }
    Ok(success(result))
}
async fn create_group(
    State(hub): State<Arc<Hub>>,
    session: Session,
    Json(req): Json<CreateGroup>,
) -> ApiResult<Group> {
    let actor = actor(&hub, &session).await?;
    let group = hub
        .groups
        .create_group_as(
            actor.id,
            Group {
                id: Uuid::new_v4(),
                name: req.name,
                color: None,
                created_at: now(),
            },
        )
        .await?;
    Ok(success(group))
}
async fn members(
    State(hub): State<Arc<Hub>>,
    session: Session,
    Path(group): Path<Uuid>,
) -> ApiResult<Vec<ManagedGroupMember>> {
    let actor = actor(&hub, &session).await?;
    Ok(success(hub.groups.members_as(actor.id, group).await?))
}
#[derive(Deserialize)]
struct ChangeMember {
    identity_id: Uuid,
    action: MemberAction,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum MemberAction {
    Add,
    Remove,
    Promote,
    Demote,
}
async fn change_member(
    State(hub): State<Arc<Hub>>,
    session: Session,
    Path(group): Path<Uuid>,
    Json(req): Json<ChangeMember>,
) -> ApiResult<()> {
    let actor = actor(&hub, &session).await?;
    match req.action {
        MemberAction::Add => {
            hub.groups
                .add_member_as(actor.id, group, req.identity_id, now())
                .await?;
        }
        MemberAction::Remove => {
            hub.groups
                .remove_member_as(actor.id, group, req.identity_id)
                .await?
        }
        MemberAction::Promote | MemberAction::Demote => {
            hub.groups
                .set_admin_as(
                    actor.id,
                    group,
                    req.identity_id,
                    matches!(req.action, MemberAction::Promote),
                )
                .await?
        }
    }
    Ok(success(()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use tower::ServiceExt;
    use tower_sessions::{MemoryStore, SessionManagerLayer};
    async fn app() -> Router {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        haruspex::sqlite::migrate(&pool).await.unwrap();
        router(
            pool,
            "http://localhost:4176".to_string(),
            "localhost".to_string(),
            4177,
        )
        .layer(SessionManagerLayer::new(MemoryStore::default()).with_secure(false))
    }
    #[tokio::test]
    async fn anonymous_account_and_group_reads_are_denied() {
        for path in [
            "/api/whoami",
            "/api/groups",
            "/api/groups/00000000-0000-4000-8000-000000000000/members",
        ] {
            let response = app()
                .await
                .oneshot(
                    axum::http::Request::builder()
                        .uri(path)
                        .header("host", "localhost:4177")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
    }
    #[tokio::test]
    async fn wrong_origin_and_rebound_host_cannot_start_registration() {
        for (host, origin) in [
            ("localhost:4177", "https://untrusted.example"),
            ("untrusted.example", "http://localhost:4176"),
        ] {
            let response = app()
                .await
                .oneshot(
                    axum::http::Request::builder()
                        .method("POST")
                        .uri("/api/register/start")
                        .header("host", host)
                        .header("origin", origin)
                        .header("content-type", "application/json")
                        .body(Body::from(r#"{"username":"alice"}"#))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
        }
    }
}
