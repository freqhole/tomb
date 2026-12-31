use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;
use zod_gen_derive::ZodSchema;

use crate::{
    acl::{Resource, Role},
    identity::PeerKey,
    invite::{
        code::generate_token_code, AppInviteStatus, InviteCode, InviteCodeType, ManagedInviteStore,
        NewInvite, NewResourceInvite,
    },
    knock::StrongAssertion,
};

use super::{check_role, invite_error, AdminError, AdminResourceKind, PeerAdmin};

#[derive(Clone, Serialize, ZodSchema)]
pub struct AdminInvite {
    pub code: String,
    pub role: Role,
    pub active: bool,
    #[serde(rename = "expiresAt", skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    /// app invites only: redemptions so far.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses: Option<i64>,
    /// app invites only: the cap, `0` for no limit.
    #[serde(rename = "maxUses", skip_serializing_if = "Option::is_none")]
    pub max_uses: Option<i64>,
    /// app invites only: the canonical identity key a bound invite is for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    /// app invites only: the app id the invite admits to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
    /// app invites only: available, expired, used_up or revoked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<AppInviteStatus>,
}

impl std::fmt::Debug for AdminInvite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdminInvite")
            .field("code", &"[redacted]")
            .field("role", &self.role)
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Deserialize, ZodSchema)]
#[serde(deny_unknown_fields)]
pub struct AdminInviteOptions {
    pub role: Role,
    pub count: Option<u32>,
    /// hub invites only.
    #[serde(rename = "wordCount")]
    pub word_count: Option<u32>,
    #[serde(rename = "expiresHours")]
    pub expires_hours: Option<u32>,
    /// app invites only: how many times each code can be used, `0` for no
    /// limit; default one. a bound invite always has one use.
    #[serde(default)]
    pub uses: Option<u32>,
    /// app invites only: bind the invite to this canonical identity key.
    #[serde(default)]
    pub recipient: Option<String>,
}

#[derive(Serialize, ZodSchema)]
#[serde(tag = "kind")]
#[non_exhaustive]
pub enum AdminInvitePayload {
    #[serde(rename = "invite")]
    Invite {
        #[serde(rename = "nodeId")]
        node_id: PeerKey,
        #[serde(rename = "resourceId")]
        resource_id: String,
        code: String,
        title: String,
        #[serde(rename = "relayHints")]
        relay_hints: Vec<PeerKey>,
        inviter: AdminInviterCard,
        /// the authority's sealing evidence for this app, when it has a live key.
        #[serde(skip_serializing_if = "Option::is_none")]
        admission: Option<String>,
    },
}

#[derive(Serialize, ZodSchema)]
#[non_exhaustive]
pub struct AdminInviterCard {
    pub name: String,
    pub key: PeerKey,
}

/// the most uses an app invite can be given short of no limit.
const MAX_APP_INVITE_USES: u32 = 1000;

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

fn app_invite(row: InviteCode, now: i64) -> AdminInvite {
    let status = AppInviteStatus::from(row.availability(now));
    AdminInvite {
        active: status == AppInviteStatus::Available,
        expires_at: row.link_expires_at.map(|at| at.saturating_mul(1000)),
        uses: Some(row.use_count),
        max_uses: Some(row.max_uses.max(0)),
        recipient: row.recipient,
        resource: row.resource.map(|resource| resource.id),
        status: Some(status),
        code: row.code,
        role: row.grants_role,
    }
}

/// an app invite grants viewer or member, never admin, root or blocked.
fn check_app_role(role: Role) -> Result<(), AdminError> {
    check_role(role)?;
    if role.is_admin() {
        return Err(AdminError::InvalidRole);
    }
    Ok(())
}

impl PeerAdmin<'_> {
    fn is_app(&self) -> bool {
        self.resource.kind == AdminResourceKind::App
    }

    fn app_resource(&self) -> Resource {
        Resource::app(&self.resource.id)
    }

    async fn find_app(
        &self,
        invites: &dyn ManagedInviteStore,
        actor: Uuid,
        code: &str,
    ) -> Result<InviteCode, AdminError> {
        invites
            .list_for_resource_as(actor, &self.app_resource(), self.now_seconds())
            .await
            .map_err(invite_error)?
            .into_iter()
            .find(|row| row.code == code)
            .ok_or(AdminError::NotFound)
    }

    async fn generate_app_invites(
        &self,
        invites: &dyn ManagedInviteStore,
        actor: Uuid,
        options: AdminInviteOptions,
    ) -> Result<Vec<String>, AdminError> {
        let AdminInviteOptions {
            role,
            count,
            word_count,
            expires_hours,
            uses,
            recipient,
        } = options;
        check_app_role(role)?;
        let count = count.unwrap_or(1);
        if word_count.is_some()
            || !(1..=100).contains(&count)
            || expires_hours == Some(0)
            || uses.is_some_and(|n| n > MAX_APP_INVITE_USES)
            || (recipient.is_some() && (count != 1 || uses.is_some_and(|n| n != 1)))
        {
            return Err(AdminError::InvalidOptions);
        }
        let codes = (0..count)
            .map(|_| generate_token_code().ok_or(AdminError::Failed))
            .collect::<Result<Vec<_>, _>>()?;
        let invite = NewResourceInvite {
            grants_role: role,
            expires_hours: expires_hours.map(i64::from),
            max_uses: i64::from(uses.unwrap_or(1)),
            recipient,
        };
        let created = invites
            .create_for_resource_as(
                actor,
                &self.app_resource(),
                &invite,
                &codes,
                self.now_seconds(),
            )
            .await
            .map_err(|error| match error {
                crate::invite::InviteManagementError::InvalidLinkTarget => {
                    AdminError::InvalidOptions
                }
                error => invite_error(error),
            })?;
        Ok(created.into_iter().map(|row| row.code).collect())
    }

    fn check_hub_invites(&self) -> Result<(), AdminError> {
        if self.resource.kind != AdminResourceKind::Hub {
            return Err(AdminError::NotImplemented);
        }
        Ok(())
    }

    pub async fn list_invites(&self, active_only: bool) -> Result<Vec<AdminInvite>, AdminError> {
        let (session, caller, _directory) = self.authorize().await?;
        if self.is_app() {
            let now = self.now_seconds();
            let rows = session
                .invites()
                .list_for_resource_as(caller.identity_id.unwrap(), &self.app_resource(), now)
                .await
                .map_err(invite_error)?;
            return Ok(rows
                .into_iter()
                .map(|row| app_invite(row, now))
                .filter(|invite| !active_only || invite.active)
                .collect());
        }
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
                    uses: None,
                    max_uses: None,
                    recipient: None,
                    resource: None,
                    status: None,
                })
            })
            .collect())
    }

    pub async fn generate_invites(
        &self,
        options: AdminInviteOptions,
        proof: Option<&StrongAssertion>,
    ) -> Result<Vec<String>, AdminError> {
        let (session, caller, _directory) = self.authorize().await?;
        if self.is_app() {
            return self
                .generate_app_invites(session.invites(), caller.identity_id.unwrap(), options)
                .await;
        }
        self.check_hub_invites()?;
        let AdminInviteOptions {
            role,
            count,
            word_count,
            expires_hours,
            uses,
            recipient,
        } = options;
        check_role(role)?;
        if uses.is_some() || recipient.is_some() {
            return Err(AdminError::InvalidOptions);
        }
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
        let (session, caller, _directory) = self.authorize().await?;
        let invites = session.invites();
        let actor = caller.identity_id.unwrap();
        if self.is_app() {
            return invites
                .deactivate_for_resource_as(actor, &self.app_resource(), code, self.now_seconds())
                .await
                .map_err(invite_error);
        }
        self.check_hub_invites()?;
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
        let (session, caller, _directory) = self.authorize().await?;
        let invites = session.invites();
        let actor = caller.identity_id.unwrap();
        if self.is_app() {
            check_app_role(role)?;
            let updated = invites
                .update_role_for_resource_as(
                    actor,
                    &self.app_resource(),
                    code,
                    role,
                    self.now_seconds(),
                )
                .await
                .map_err(invite_error)?;
            if updated.grants_role != role {
                return Err(AdminError::NotFound);
            }
            return Ok(());
        }
        self.check_hub_invites()?;
        check_role(role)?;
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
        let (session, caller, _directory) = self.authorize().await?;
        if self.is_app() {
            let row = self
                .find_app(session.invites(), caller.identity_id.unwrap(), code)
                .await?;
            if AppInviteStatus::from(row.availability(self.now_seconds()))
                != AppInviteStatus::Available
            {
                return Err(AdminError::NotFound);
            }
            return Ok(row.code);
        }
        self.check_hub_invites()?;
        let row = find(session.invites(), caller.identity_id.unwrap(), code).await?;
        if !active(&row, self.now_seconds()) {
            return Err(AdminError::NotFound);
        }
        Ok(row.code)
    }

    pub async fn invite_payload(&self, code: &str) -> Result<AdminInvitePayload, AdminError> {
        let (session, caller, _directory) = self.authorize().await?;
        if !self.is_app() {
            return Err(AdminError::NotImplemented);
        }
        let row = self
            .find_app(session.invites(), caller.identity_id.unwrap(), code)
            .await?;
        if AppInviteStatus::from(row.availability(self.now_seconds())) != AppInviteStatus::Available
        {
            return Err(AdminError::NotFound);
        }
        let access = self.access.as_ref().ok_or(AdminError::NotImplemented)?;
        access
            .admin_invite_payload(&self.resource.id, row.code)
            .await
    }
}
