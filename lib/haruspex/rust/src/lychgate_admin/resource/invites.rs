use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::{
    acl::Role,
    invite::{InviteCode, InviteCodeType, ManagedInviteStore, NewInvite},
    knock::StrongAssertion,
};

use super::{check_role, invite_error, AdminError, AdminResourceKind, PeerAdmin};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminInvite {
    pub code: String,
    pub role: Role,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AdminInviteOptions {
    pub role: Role,
    pub count: Option<u32>,
    pub word_count: Option<u32>,
    pub expires_hours: Option<u32>,
}

fn visible(code: &InviteCode) -> bool {
    code.code_type == InviteCodeType::Invite && code.grants_role.is_assignable()
}

fn active(code: &InviteCode, now: i64) -> bool {
    code.used_at.is_none() && code.use_count == 0 && code.is_valid_for_use(now)
}

async fn find(
    invites: &dyn ManagedInviteStore,
    actor: Uuid,
    code: &str,
) -> Result<InviteCode, AdminError> {
    invites
        .list_as(actor, false)
        .await
        .map_err(invite_error)?
        .into_iter()
        .find(|row| row.code == code && visible(row))
        .ok_or(AdminError::NotFound)
}

impl PeerAdmin<'_> {
    fn check_hub_invites(&self) -> Result<(), AdminError> {
        if self.resource.kind != AdminResourceKind::Hub {
            return Err(AdminError::NotImplemented);
        }
        Ok(())
    }

    pub async fn list_invites(&self, active_only: bool) -> Result<Vec<AdminInvite>, AdminError> {
        let (session, caller) = self.authorize().await?;
        self.check_hub_invites()?;
        let rows = session
            .invites()
            .list_as(caller.identity_id.unwrap(), false)
            .await
            .map_err(invite_error)?;
        let now = self.now_seconds();
        Ok(rows
            .into_iter()
            .filter(visible)
            .filter_map(|row| {
                let active = active(&row, now);
                (!active_only || active).then_some(AdminInvite {
                    code: row.code,
                    role: row.grants_role,
                    active,
                    expires_at: row.link_expires_at.map(|at| at.saturating_mul(1000)),
                })
            })
            .collect())
    }

    pub async fn generate_invites(
        &self,
        options: AdminInviteOptions,
        proof: Option<&StrongAssertion>,
    ) -> Result<Vec<String>, AdminError> {
        let (session, caller) = self.authorize().await?;
        self.check_hub_invites()?;
        let AdminInviteOptions {
            role,
            count,
            word_count,
            expires_hours,
        } = options;
        check_role(role)?;
        if count.is_some_and(|n| !(1..=100).contains(&n))
            || word_count.is_some_and(|n| !(1..=16).contains(&n))
            || expires_hours == Some(0)
        {
            return Err(AdminError::InvalidOptions);
        }
        if role == Role::Admin {
            let operation = [
                json!("invite"),
                json!("generate"),
                json!(role),
                json!(count),
                json!(word_count),
                json!(expires_hours),
            ];
            self.strong(session.as_ref(), &caller, &operation, proof)
                .await?;
        }
        let count = count.unwrap_or(1);
        let codes = session.new_invite_codes(word_count.unwrap_or(3) as usize, count)?;
        if codes.len() != count as usize || codes.iter().any(|code| code.is_empty()) {
            return Err(AdminError::Failed);
        }
        let invite = NewInvite {
            code_type: InviteCodeType::Invite,
            grants_role: role,
            link_for_user_id: None,
            expires_hours: expires_hours.map(i64::from),
            max_uses: 1,
        };
        let created = session
            .invites()
            .create_as(
                caller.identity_id.unwrap(),
                &invite,
                &codes,
                self.now_seconds(),
            )
            .await
            .map_err(invite_error)?;
        Ok(created.into_iter().map(|row| row.code).collect())
    }

    pub async fn revoke_invite(
        &self,
        code: &str,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let (session, caller) = self.authorize().await?;
        self.check_hub_invites()?;
        let invites = session.invites();
        let actor = caller.identity_id.unwrap();
        let row = find(invites, actor, code).await?;
        if row.grants_role == Role::Admin {
            self.strong(
                session.as_ref(),
                &caller,
                &[json!("invite"), json!("revoke"), json!(code)],
                proof,
            )
            .await?;
        }
        invites
            .deactivate_as(actor, code)
            .await
            .map_err(invite_error)
    }

    pub async fn change_invite_role(
        &self,
        code: &str,
        role: Role,
        proof: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let (session, caller) = self.authorize().await?;
        self.check_hub_invites()?;
        check_role(role)?;
        let invites = session.invites();
        let actor = caller.identity_id.unwrap();
        let row = find(invites, actor, code).await?;
        if !active(&row, self.now_seconds()) {
            return Err(AdminError::NotFound);
        }
        if row.grants_role == role {
            return Ok(());
        }
        if role == Role::Admin || row.grants_role == Role::Admin {
            let operation = [
                json!("invite"),
                json!("change-role"),
                json!(code),
                json!(role),
            ];
            self.strong(session.as_ref(), &caller, &operation, proof)
                .await?;
        }
        let updated = invites
            .update_role_as(actor, code, role)
            .await
            .map_err(invite_error)?;
        if updated.grants_role != role {
            return Err(AdminError::NotFound);
        }
        Ok(())
    }

    pub async fn share_invite_text(&self, code: &str) -> Result<String, AdminError> {
        let (session, caller) = self.authorize().await?;
        self.check_hub_invites()?;
        let row = find(session.invites(), caller.identity_id.unwrap(), code).await?;
        if !active(&row, self.now_seconds()) {
            return Err(AdminError::NotFound);
        }
        Ok(row.code)
    }
}
