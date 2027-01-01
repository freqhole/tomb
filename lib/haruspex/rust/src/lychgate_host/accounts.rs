use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use tower_sessions::Session;
use uuid::Uuid;

use crate::{
    identity::Identity,
    registration::{
        completion::{finish_registration, FinishRegistrationArgs},
        prepare_registration,
    },
    webauthn::RegisterStartArgs,
};

use super::{now, success, ApiError, ApiResult, Host};

fn unauthorized() -> ApiError {
    ApiError(
        StatusCode::UNAUTHORIZED,
        "authentication required".to_string(),
    )
}

pub(super) async fn actor(host: &Host, session: &Session) -> Result<Identity, ApiError> {
    let id: Uuid = session.get("identity").await?.ok_or_else(unauthorized)?;
    host.stores
        .identities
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
pub(super) struct Start {
    username: Option<String>,
    invite_code: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Finish {
    nonce: String,
    credential: Value,
}

#[derive(Serialize)]
pub(super) struct Challenge {
    nonce: String,
    challenge: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Account {
    authenticated: bool,
    user_id: Uuid,
    username: String,
}

async fn account(host: &Host, id: Uuid) -> Result<Account, ApiError> {
    let identity = host
        .stores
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

pub(super) async fn register_start(
    State(host): State<Arc<Host>>,
    Json(req): Json<Start>,
) -> ApiResult<Challenge> {
    let username = req
        .username
        .as_deref()
        .ok_or_else(|| ApiError(StatusCode::BAD_REQUEST, "username required".to_string()))?;
    let prepared = prepare_registration(
        host.stores.identities.as_ref(),
        host.stores.invites.as_ref(),
        host.stores.identities.as_ref(),
        username,
        req.invite_code.as_deref(),
        now(),
    )
    .await?;
    let (challenge, nonce) = host
        .ceremony()
        .register_start(
            &host.config.webauthn_origin,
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

pub(super) async fn register_finish(
    State(host): State<Arc<Host>>,
    session: Session,
    Json(req): Json<Finish>,
) -> ApiResult<Account> {
    let saved = finish_registration(
        &host.ceremony(),
        host.stores.registrations.as_ref(),
        host.stores.invites.as_ref(),
        host.stores.identities.as_ref(),
        FinishRegistrationArgs {
            origin: &host.config.webauthn_origin,
            nonce: &req.nonce,
            response: req.credential,
            node_id: None,
            now: now(),
            retry_ttl_secs: 300,
        },
    )
    .await?;
    let account = account(&host, saved.identity_id).await?;
    sign_in(&session, saved.identity_id).await?;
    Ok(success(account))
}

pub(super) async fn login_start(
    State(host): State<Arc<Host>>,
    Json(req): Json<Start>,
) -> ApiResult<Challenge> {
    let identity = match req.username.as_deref().filter(|name| !name.is_empty()) {
        Some(name) => Some(
            (host.stores.find_by_username)(name.to_string())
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
    let (challenge, nonce) = host
        .ceremony()
        .login_start(&host.config.webauthn_origin, targeted, now(), 300)
        .await?;
    Ok(success(Challenge { nonce, challenge }))
}

pub(super) async fn login_finish(
    State(host): State<Arc<Host>>,
    session: Session,
    Json(req): Json<Finish>,
) -> ApiResult<Account> {
    let result = host
        .ceremony()
        .login_finish(
            &host.config.webauthn_origin,
            &req.nonce,
            req.credential,
            None,
            now(),
        )
        .await?;
    let account = account(&host, result.identity_id).await?;
    sign_in(&session, result.identity_id).await?;
    Ok(success(account))
}

pub(super) async fn whoami(State(host): State<Arc<Host>>, session: Session) -> ApiResult<Account> {
    let identity = actor(&host, &session).await?;
    Ok(success(account(&host, identity.id).await?))
}

pub(super) async fn logout(session: Session) -> ApiResult<()> {
    session.flush().await?;
    Ok(success(()))
}
