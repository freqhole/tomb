use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{
    acl::{Caller, Role},
    api::{
        knocks::{KnockRequest, KnockStatus, ProcessKnockRequest},
        wire_id,
    },
    knock::{KnockDirection, KnockScope, StrongAssertion},
};

use super::{check_role, knock_result, AdminError, LocalAdminSession, PeerAdmin};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminRequest {
    pub id: String,
    pub name: String,
    pub message: String,
    pub status: KnockStatus,
    pub created_at: i64,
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
    fn check(self) -> Result<(), AdminError> {
        match self {
            Self::Accept { role, expires_at } => {
                check_role(role)?;
                if expires_at.is_some() {
                    return Err(AdminError::NotImplemented);
                }
            }
            Self::Ignore => return Err(AdminError::NotImplemented),
            Self::Deny => {}
        }
        Ok(())
    }
}

async fn list(
    session: &dyn LocalAdminSession,
    include_resolved: bool,
) -> Result<Vec<KnockRequest>, AdminError> {
    let rows = session
        .knocks()
        .knocks
        .list(include_resolved)
        .await
        .map_err(|_| AdminError::Failed)?;
    // the managed account decision API is not a resource-grant or outgoing-knock API.
    Ok(rows
        .into_iter()
        .map(|row| row.record)
        .filter(|row| {
            row.direction == KnockDirection::Inbound
                && matches!(row.scope, KnockScope::Account { .. })
        })
        .map(KnockRequest::from)
        .collect())
}

impl PeerAdmin {
    pub async fn list_requests(
        &self,
        include_resolved: bool,
    ) -> Result<Vec<AdminRequest>, AdminError> {
        let (session, _) = self.authorize().await?;
        let rows = list(session.as_ref(), include_resolved).await?;
        Ok(rows
            .into_iter()
            .filter(|row| include_resolved || row.status == KnockStatus::Pending)
            .map(|row| AdminRequest {
                id: row.id,
                name: row.username,
                message: row.message,
                status: row.status,
                created_at: row.created_at.saturating_mul(1000),
            })
            .collect())
    }

    pub async fn decide_request(
        &self,
        id: &str,
        decision: AdminRequestDecision,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let (session, caller) = self.authorize().await?;
        decision.check()?;
        let id = Uuid::parse_str(id)
            .map_err(|_| AdminError::NotFound)?
            .to_string();
        let rows = list(session.as_ref(), false).await?;
        let row = rows
            .into_iter()
            .find(|row| row.id == id && row.status == KnockStatus::Pending)
            .ok_or(AdminError::NotFound)?;
        self.decide_pending(session.as_ref(), &caller, &row, decision, proof)
            .await
    }

    pub async fn decide_requests(
        &self,
        filter: AdminRequestFilter,
        decision: AdminRequestDecision,
    ) -> Result<Vec<AdminRequestOutcome>, AdminError> {
        let (session, caller) = self.authorize().await?;
        decision.check()?;
        if matches!(
            decision,
            AdminRequestDecision::Accept {
                role: Role::Admin,
                ..
            }
        ) {
            return Err(AdminError::StrongRequired);
        }
        let rows = list(session.as_ref(), false).await?;
        let mut outcomes = Vec::new();
        for row in rows {
            let at = row.created_at.saturating_mul(1000);
            if row.status != KnockStatus::Pending
                || filter.created_before.is_some_and(|before| at >= before)
                || filter.created_at_or_after.is_some_and(|from| at < from)
            {
                continue;
            }
            let reason = self
                .decide_pending(session.as_ref(), &caller, &row, decision, None)
                .await
                .err();
            outcomes.push(AdminRequestOutcome {
                id: row.id,
                ok: reason.is_none(),
                reason,
            });
        }
        Ok(outcomes)
    }

    async fn decide_pending(
        &self,
        session: &dyn LocalAdminSession,
        caller: &Caller,
        row: &KnockRequest,
        decision: AdminRequestDecision,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let admin = wire_id(caller.identity_id.unwrap());
        let api = session.knocks();
        match decision {
            AdminRequestDecision::Accept { role, .. } => {
                if role == Role::Admin {
                    let operation = [
                        json!("request"),
                        json!("accept"),
                        json!(row.id),
                        json!(role),
                    ];
                    self.strong(session, caller, &operation, proof).await?;
                }
                let request = ProcessKnockRequest {
                    username: None,
                    role: role.to_string(),
                    user_id: None,
                };
                knock_result(api.accept(&row.id, request, &admin).await)?;
            }
            AdminRequestDecision::Deny => {
                knock_result(api.reject(&row.id, &admin).await)?;
            }
            AdminRequestDecision::Ignore => return Err(AdminError::NotImplemented),
        }
        Ok(())
    }
}
