use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

use crate::{
    acl::{AdmissionReceipt, Caller, Resource, Role},
    api::{
        knocks::{KnockRequest, KnockStatus, ProcessKnockRequest},
        wire_id,
    },
    error::StoreError,
    identity::PeerKey,
    knock::{KnockDecision, KnockRecord, StrongAssertion},
    peer::KnockErrorCode,
    social::ContactProfile,
};

use super::{
    check_role, knock_result, AdminError, AdminResource, AdminResourceKind, LocalAdminSession,
    PeerAdmin,
};

#[derive(Debug, Clone, Serialize, ZodSchema)]
pub struct AdminRequest {
    pub id: String,
    pub name: String,
    pub message: String,
    pub status: KnockStatus,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "nodeId")]
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trust: Option<AdminRequestTrust>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<ContactProfile>,
}

#[derive(Debug, Clone, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct AdminRequestTrust {
    #[serde(rename = "requesterIdentity")]
    pub requester_identity: PeerKey,
    pub friend: bool,
    #[serde(rename = "otherApps")]
    pub other_apps: Vec<AdminSharedApp>,
    #[serde(rename = "newIdentity")]
    pub new_identity: bool,
    /// friends of the authority who said they know the requester; own devices only.
    #[serde(rename = "mutualFriends", default)]
    pub mutual_friends: Vec<String>,
    /// whether the requester uses another app on this host.
    #[serde(rename = "otherApp", default)]
    pub other_app: bool,
    /// a second admin's view: only "new" or "also uses another app", no friendship details.
    #[serde(default)]
    pub limited: bool,
}

#[derive(Debug, Clone, Serialize, ZodSchema)]
#[non_exhaustive]
pub struct AdminSharedApp {
    pub app: String,
    pub role: Role,
}

impl AdminSharedApp {
    pub fn new(app: String, role: Role) -> Self {
        Self { app, role }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AdminRequestDecision {
    Accept { role: Role, expires_at: Option<i64> },
    Deny,
    Ignore,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ZodSchema)]
#[non_exhaustive]
pub enum AdminRequestExpiry {
    #[serde(rename = "absolute")]
    Absolute,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdminRequestFilter {
    pub created_before: Option<i64>,
    pub created_at_or_after: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AdminRequestOutcome {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<AdminError>,
}

impl AdminRequestDecision {
    fn check(self, resource: &AdminResource, now: i64) -> Result<(), AdminError> {
        match self {
            Self::Accept { role, expires_at } => {
                check_role(role)?;
                if expires_at.is_some() && resource.kind == AdminResourceKind::Hub {
                    return Err(AdminError::NotImplemented);
                }
                if expires_at.is_some_and(|at| at.div_euclid(1000) <= now || role.is_admin()) {
                    return Err(AdminError::InvalidOptions);
                }
            }
            Self::Ignore | Self::Deny => {}
        }
        Ok(())
    }
}

async fn list(
    resource: &AdminResource,
    session: &dyn LocalAdminSession,
    include_resolved: bool,
) -> Result<Vec<KnockRecord>, AdminError> {
    let api = session.knocks();
    let rows = if include_resolved {
        api.knocks.list_all().await
    } else {
        api.knocks.list_pending().await
    }
    .map_err(|_error| {
        tracing::warn!(
            code = "admin.requests_list_failed",
            "could not list resource requests"
        );
        AdminError::Failed
    })?;
    Ok(rows
        .into_iter()
        .filter(|row| resource.matches_knock(row))
        .collect())
}

impl PeerAdmin<'_> {
    /// read the live capability of the authorized app, not a grant or an
    /// assurance that a particular role or deadline can be approved.
    pub async fn request_expiry(&self) -> Result<AdminRequestExpiry, AdminError> {
        let (session, _, _directory) = self.authorize().await?;
        if self.resource.kind != AdminResourceKind::App {
            return Err(AdminError::NotImplemented);
        }
        session.request_expiry()
    }

    pub async fn list_requests(
        &self,
        include_resolved: bool,
    ) -> Result<Vec<AdminRequest>, AdminError> {
        Ok(self
            .request_rows(include_resolved, usize::MAX)
            .await?
            .into_iter()
            .map(|(row, trust)| {
                let profile = row.requester_profile();
                let row = KnockRequest::from(row);
                AdminRequest {
                    id: row.id,
                    name: profile
                        .as_ref()
                        .map(|card| &card.name)
                        .filter(|name| !name.is_empty())
                        .cloned()
                        .unwrap_or(row.username),
                    message: row.message,
                    status: row.status,
                    created_at: row.created_at.saturating_mul(1000),
                    node_id: row.node_id,
                    trust,
                    profile,
                }
            })
            .collect())
    }

    pub(crate) async fn request_rows(
        &self,
        include_resolved: bool,
        limit: usize,
    ) -> Result<Vec<(KnockRecord, Option<AdminRequestTrust>)>, AdminError> {
        let (session, _, _directory) = self.authorize().await?;
        let rows = list(&self.resource, session.as_ref(), include_resolved).await?;
        let mut projected = Vec::with_capacity(rows.len().min(limit));
        for row in rows
            .into_iter()
            .filter(|row| include_resolved || row.status == crate::knock::KnockStatus::Pending)
            .take(limit)
        {
            let trust = self.request_trust(session.as_ref(), &row).await?;
            projected.push((row, trust));
        }
        Ok(projected)
    }

    async fn request_trust(
        &self,
        session: &dyn LocalAdminSession,
        row: &KnockRecord,
    ) -> Result<Option<AdminRequestTrust>, AdminError> {
        let Some(access) = &self.access else {
            return Ok(None);
        };
        let Some((requester_identity, has_edge, friend)) =
            access.admin_request_identity(row).await?
        else {
            return Ok(None);
        };
        let other_apps = session.shared_apps(&requester_identity).await?;
        let other_app = other_apps.as_ref().is_some_and(|apps| !apps.is_empty());
        if !access.own_admin_device(&self.actor).await? {
            return Ok(Some(AdminRequestTrust {
                requester_identity,
                friend: false,
                other_apps: Vec::new(),
                new_identity: false,
                mutual_friends: Vec::new(),
                other_app,
                limited: true,
            }));
        }
        Ok(Some(AdminRequestTrust {
            requester_identity,
            friend,
            new_identity: !has_edge && other_apps.as_ref().is_some_and(Vec::is_empty),
            other_apps: other_apps.unwrap_or_default(),
            mutual_friends: access.knock_mutual_friends(&row.id).await?,
            other_app,
            limited: false,
        }))
    }

    pub async fn decide_request(
        &self,
        id: &str,
        decision: AdminRequestDecision,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let knocks = self.lock_for_ignore(decision).await;
        let (session, caller, directory) = self.authorize().await?;
        decision.check(&self.resource, self.now_seconds())?;
        let id = Uuid::parse_str(id).map_err(|_| AdminError::NotFound)?;
        let rows = list(&self.resource, session.as_ref(), false).await?;
        let row = rows
            .into_iter()
            .find(|row| row.id == id && row.status == crate::knock::KnockStatus::Pending)
            .ok_or(AdminError::NotFound)?;
        let publish = self
            .decide_pending(session.as_ref(), &caller, &row, decision, proof)
            .await?;
        drop((session, directory, knocks));
        if publish {
            self.publish_app_decision(row.id).await;
        }
        Ok(())
    }

    pub async fn decide_requests(
        &self,
        filter: AdminRequestFilter,
        decision: AdminRequestDecision,
    ) -> Result<Vec<AdminRequestOutcome>, AdminError> {
        let knocks = self.lock_for_ignore(decision).await;
        let (session, caller, directory) = self.authorize().await?;
        decision.check(&self.resource, self.now_seconds())?;
        if matches!(
            decision,
            AdminRequestDecision::Accept {
                role: Role::Admin,
                ..
            }
        ) {
            return Err(AdminError::StrongRequired);
        }
        let rows = list(&self.resource, session.as_ref(), false).await?;
        let mut outcomes = Vec::new();
        let mut published = Vec::new();
        for row in rows {
            let at = row.created_at.saturating_mul(1000);
            if row.status != crate::knock::KnockStatus::Pending
                || filter.created_before.is_some_and(|before| at >= before)
                || filter.created_at_or_after.is_some_and(|from| at < from)
            {
                continue;
            }
            let result = match self.check_session(session.as_ref()).await {
                Ok(live) if live.identity_id == caller.identity_id => {
                    self.decide_pending(session.as_ref(), &live, &row, decision, None)
                        .await
                }
                Ok(_) => Err(AdminError::NotAdmin),
                Err(error) => Err(error),
            };
            if matches!(result, Ok(true)) {
                published.push(row.id);
            }
            outcomes.push(AdminRequestOutcome {
                id: row.id.to_string(),
                ok: result.is_ok(),
                reason: result.err(),
            });
        }
        drop((session, directory, knocks));
        for id in published {
            self.publish_app_decision(id).await;
        }
        Ok(outcomes)
    }

    async fn lock_for_ignore(
        &self,
        decision: AdminRequestDecision,
    ) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        if !matches!(decision, AdminRequestDecision::Ignore) {
            return None;
        }
        // inbound knocks take the knock lock before the directory gate.
        Some(self.access.as_ref()?.lock_admin_knocks().await)
    }

    async fn decide_pending(
        &self,
        session: &dyn LocalAdminSession,
        caller: &Caller,
        row: &KnockRecord,
        decision: AdminRequestDecision,
        proof: Option<&StrongAssertion>,
    ) -> Result<bool, AdminError> {
        let admin = wire_id(caller.identity_id.unwrap());
        let api = session.knocks();
        let id = row.id.to_string();
        decision.check(&self.resource, self.now_seconds())?;
        match decision {
            AdminRequestDecision::Accept { role, expires_at } => {
                if role == Role::Admin {
                    let operation = [
                        json!("request"),
                        json!("accept"),
                        json!(row.id),
                        json!(role),
                        json!(expires_at),
                    ];
                    self.strong(session, caller, &operation, proof).await?;
                }
                if self.resource.kind == AdminResourceKind::App {
                    let identity = row
                        .metadata
                        .as_ref()
                        .and_then(|metadata| metadata["identity"].as_str())
                        .and_then(|text| PeerKey::parse(text).ok())
                        .ok_or(AdminError::NotFound)?;
                    session
                        .admit_app_request(
                            &Resource::app(&self.resource.id),
                            &identity,
                            role,
                            expires_at.map(|at| at.div_euclid(1000)),
                            AdmissionReceipt {
                                knock_id: row.id,
                                by_node_id: caller.node_id.clone(),
                                at: self.now_seconds(),
                            },
                        )
                        .await?;
                    return Ok(true);
                }
                let request = ProcessKnockRequest {
                    username: None,
                    role: role.to_string(),
                    user_id: None,
                };
                knock_result(api.accept(&id, request, &admin).await)?;
            }
            AdminRequestDecision::Deny => {
                if self.resource.kind == AdminResourceKind::Hub {
                    knock_result(api.reject(&id, &admin).await)?;
                } else {
                    session
                        .deny_app_request(
                            row.id,
                            KnockDecision {
                                by_node_id: caller.node_id.clone(),
                                outcome: crate::knock::KnockStatus::Denied,
                                granted_role: None,
                                at: self.now_seconds(),
                            },
                        )
                        .await?;
                    return Ok(true);
                }
            }
            AdminRequestDecision::Ignore => {
                self.check_session(session).await?;
                let access = self.access.as_ref().ok_or(AdminError::NotImplemented)?;
                access
                    .ignore_admin_knock(row.id, &self.resource)
                    .await
                    .map_err(|error| match error.reason {
                        KnockErrorCode::NotFound => AdminError::NotFound,
                        KnockErrorCode::Unavailable => AdminError::NotImplemented,
                        _ => {
                            tracing::warn!(
                                code = "admin.request_ignore_failed",
                                "could not ignore resource request"
                            );
                            AdminError::Failed
                        }
                    })?;
            }
        }
        Ok(false)
    }

    async fn publish_app_decision(&self, id: Uuid) {
        if let Some(access) = &self.access {
            if let Err(_error) = access.publish_knock_decision(id).await {
                tracing::warn!(
                    code = "admin.request_publish_failed",
                    "could not publish committed request decision"
                );
            }
        }
    }
}

pub(crate) fn request_store_error(error: StoreError) -> AdminError {
    match error {
        StoreError::NotFound => AdminError::NotFound,
        _error => {
            tracing::warn!(
                code = "admin.request_decide_failed",
                "could not decide resource request"
            );
            AdminError::Failed
        }
    }
}
