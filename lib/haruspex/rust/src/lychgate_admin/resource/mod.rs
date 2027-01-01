//! host-local, identity-level resource administration. the legacy lychgate
//! request dispatcher takes a precomputed role and is not used as an authority.

use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    account::{AccountManagementError, ManagedAccountStore},
    acl::{AdmissionReceipt, Caller, Resource, Role},
    api::{knocks::KnockApi, ApiResponse},
    identity::PeerKey,
    invite::{InviteManagementError, ManagedInviteStore},
    knock::{KnockDecision, KnockStore, ManagedKnockStore, StrongAssertion, StrongAuthorizer},
    peer::Clock,
};

mod invites;
mod members;
mod requests;
pub use invites::{AdminInvite, AdminInviteOptions, AdminInvitePayload, AdminInviterCard};
pub use members::{AdminMember, AdminMemberEdit, AdminMemberListOptions, AdminMemberStatus};
pub(crate) use requests::request_store_error;
pub use requests::{
    AdminRequest, AdminRequestDecision, AdminRequestExpiry, AdminRequestFilter,
    AdminRequestOutcome, AdminRequestTrust, AdminSharedApp,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AdminResourceKind {
    App,
    Hub,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AdminResource {
    pub kind: AdminResourceKind,
    pub id: String,
}

impl AdminResource {
    pub(crate) fn matches_knock(&self, row: &crate::knock::KnockRecord) -> bool {
        match self.kind {
            AdminResourceKind::Hub => row.account_request(),
            AdminResourceKind::App => row.app_request(&self.id),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum AdminError {
    #[error("admin role required on this local resource")]
    NotAdmin,
    #[error("operation is not implemented on this resource")]
    NotImplemented,
    #[error("resource entry not found")]
    NotFound,
    #[error("role cannot be granted by this operation")]
    InvalidRole,
    #[error("invalid administration options")]
    InvalidOptions,
    #[error("root is structural")]
    RootProtected,
    #[error("cannot remove or demote the last active admin")]
    LastAdmin,
    #[error("operation requires strong authorization")]
    StrongRequired,
    #[error("administration operation failed")]
    Failed,
}

impl AdminError {
    pub(crate) const fn code(self) -> &'static str {
        match self {
            Self::NotAdmin => "not_admin",
            Self::NotImplemented => "not_implemented",
            Self::NotFound => "not_found",
            Self::InvalidRole => "invalid_role",
            Self::InvalidOptions => "invalid_options",
            Self::RootProtected => "root_protected",
            Self::LastAdmin => "last_admin",
            Self::StrongRequired => "strong_required",
            Self::Failed => "failed",
        }
    }
}

pub trait AdminKnockStore: KnockStore + ManagedKnockStore {}
impl<T: KnockStore + ManagedKnockStore> AdminKnockStore for T {}

/// a live, host-authenticated lease for exactly one resource. its lifetime
/// must serialize reads and writes here against other administration, ACL,
/// and invite changes on that resource, including writes via legacy APIs.
/// the member accounts and `role_of` must reflect the same resource ACL.
/// all three stores must be scoped to this resource by the host; the facade
/// cannot partition instance-wide account, knock, or invite tables for it.
#[async_trait]
pub trait LocalAdminSession: Send + Sync {
    fn identity(&self) -> &PeerKey;
    fn resource_kind(&self) -> AdminResourceKind {
        AdminResourceKind::Hub
    }
    fn account_id(&self) -> Uuid;
    async fn role_of(&self, identity: &PeerKey) -> Result<Option<Role>, AdminError>;
    fn accounts(&self) -> &dyn ManagedAccountStore;
    async fn members(
        &self,
        query: &crate::account::AccountQuery,
    ) -> Result<Vec<crate::account::Account>, AdminError> {
        if self.resource_kind() != AdminResourceKind::Hub {
            return Err(AdminError::NotImplemented);
        }
        self.accounts()
            .list_as(self.account_id(), query)
            .await
            .map_err(account_error)
    }
    async fn member(&self, id: Uuid) -> Result<Option<crate::account::Account>, AdminError> {
        if self.resource_kind() != AdminResourceKind::Hub {
            return Err(AdminError::NotImplemented);
        }
        self.accounts()
            .get(id)
            .await
            .map_err(|_| AdminError::Failed)
    }
    async fn edit_member(
        &self,
        target: &crate::account::Account,
        edit: AdminMemberEdit,
        now: i64,
    ) -> Result<(), AdminError> {
        if self.resource_kind() != AdminResourceKind::Hub {
            return Err(AdminError::NotImplemented);
        }
        let actor = self.account_id();
        let accounts = self.accounts();
        match edit {
            AdminMemberEdit::ChangeRole(role) => {
                accounts.set_member_role_as(actor, target.id, role).await
            }
            AdminMemberEdit::Remove => accounts.delete_as(actor, target.id, now).await,
            AdminMemberEdit::Restore => accounts.restore_as(actor, target.id).await,
        }
        .map_err(account_error)?;
        Ok(())
    }
    /// removes only this authenticated session's own direct app grant.
    /// implementations must recheck the live binding and protected roles at commit.
    async fn leave_app(&self, _now: i64) -> Result<(), AdminError> {
        Err(AdminError::NotImplemented)
    }
    fn resource_host(&self) -> Option<&dyn crate::acl::ResourceHost> {
        None
    }
    async fn admit_app_request(
        &self,
        resource: &Resource,
        requester: &PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
    ) -> Result<(), AdminError> {
        self.resource_host()
            .ok_or(AdminError::NotImplemented)?
            .admit_as_admin(
                resource,
                requester,
                role,
                expires_at,
                receipt,
                self.account_id(),
            )
            .await
            .map(|_| ())
            .map_err(requests::request_store_error)
    }
    async fn deny_app_request(&self, id: Uuid, decision: KnockDecision) -> Result<(), AdminError> {
        self.knocks()
            .knocks
            .reject_decision(id, decision)
            .await
            .map_err(request_store_error)?
            .ok_or(AdminError::NotFound)?;
        Ok(())
    }
    fn knocks(&self) -> KnockApi<'_, dyn AdminKnockStore + '_>;
    fn invites(&self) -> &dyn ManagedInviteStore;
    /// opt in only if this exact app's admin knock approvals accept an absolute
    /// expiry and the host enforces it on the resulting grant.
    fn request_expiry(&self) -> Result<AdminRequestExpiry, AdminError> {
        Err(AdminError::NotImplemented)
    }
    /// live direct memberships on other apps administered by this session's actor.
    /// `None` means the host cannot establish the requester's membership.
    async fn shared_apps(
        &self,
        _identity: &PeerKey,
    ) -> Result<Option<Vec<AdminSharedApp>>, AdminError> {
        Ok(None)
    }
    fn new_invite_codes(&self, word_count: usize, count: u32) -> Result<Vec<String>, AdminError>;
    fn strong_authorizer(&self) -> Option<&dyn StrongAuthorizer> {
        None
    }
}

/// trusted host composition only. never look up authority in app
/// registration metadata or forward to a remote peer. return `None` for
/// an unowned resource or a peer without an active authenticated identity.
#[async_trait]
pub trait LocalAdminAuthority: Send + Sync {
    fn resources(&self) -> &[AdminResource] {
        &[]
    }

    async fn acquire(
        &self,
        resource: &AdminResource,
        actor: &PeerKey,
    ) -> Result<Option<Box<dyn LocalAdminSession + '_>>, AdminError>;

    /// `identity` comes from the host's signed device history, not request data.
    /// the returned session still authenticates `device` as the actor.
    async fn acquire_for_identity(
        &self,
        resource: &AdminResource,
        device: &PeerKey,
        identity: &PeerKey,
    ) -> Result<Option<Box<dyn LocalAdminSession + '_>>, AdminError> {
        if device != identity {
            return Ok(None);
        }
        self.acquire(resource, device).await
    }
}

type AdminLease<'a> = (
    Box<dyn LocalAdminSession + 'a>,
    Caller,
    Option<tokio::sync::MutexGuard<'a, ()>>,
);

pub struct PeerAdmin<'a> {
    authority: Arc<dyn LocalAdminAuthority>,
    actor: PeerKey,
    clock: Arc<dyn Clock>,
    resource: AdminResource,
    access: Option<crate::peer::PeerAccess<'a>>,
}

impl<'a> PeerAdmin<'a> {
    pub(crate) async fn open(
        authority: Arc<dyn LocalAdminAuthority>,
        actor: PeerKey,
        clock: Arc<dyn Clock>,
        resource: AdminResource,
        access: Option<crate::peer::PeerAccess<'a>>,
    ) -> Result<Self, AdminError> {
        let handle = Self {
            authority,
            actor,
            clock,
            resource,
            access,
        };
        drop(handle.authorize().await?);
        Ok(handle)
    }

    async fn authorize(&self) -> Result<AdminLease<'_>, AdminError> {
        if self.resource.id.is_empty() {
            return Err(AdminError::NotAdmin);
        }
        // device changes take the same gate; keep it until the host operation commits.
        let binding = match &self.access {
            Some(access) => Some(access.admin_binding(&self.actor).await?),
            None => None,
        };
        let identity = binding
            .as_ref()
            .map_or(&self.actor, |(identity, _)| identity);
        let session = self
            .authority
            .acquire_for_identity(&self.resource, &self.actor, identity)
            .await?
            .ok_or(AdminError::NotAdmin)?;
        let caller = self.check_session(session.as_ref()).await?;
        Ok((session, caller, binding.map(|(_, gate)| gate)))
    }

    async fn check_session(&self, session: &dyn LocalAdminSession) -> Result<Caller, AdminError> {
        if session.identity() != &self.actor || session.resource_kind() != self.resource.kind {
            return Err(AdminError::NotAdmin);
        }
        let role = session
            .role_of(&self.actor)
            .await?
            .filter(|role| role.is_admin())
            .ok_or(AdminError::NotAdmin)?;
        let account_id = session.account_id();
        let member = session.member(account_id).await?;
        if !member.is_some_and(|row| row.deleted_at.is_none() && row.role == role) {
            return Err(AdminError::NotAdmin);
        }
        let node = self
            .actor
            .canonical_text()
            .map_err(|_| AdminError::NotAdmin)?;
        Ok(Caller::new(node, role).with_identity(account_id))
    }

    async fn strong(
        &self,
        session: &dyn LocalAdminSession,
        caller: &Caller,
        operation: &[Value],
        assertion: Option<&StrongAssertion>,
    ) -> Result<(), AdminError> {
        let mut parts = vec![
            "peer.admin".into(),
            serde_json::json!(self.resource.kind),
            self.resource.id.clone().into(),
        ];
        parts.extend_from_slice(operation);
        let bound = Value::Array(parts).to_string();
        let assertion = assertion
            .filter(|assertion| !assertion.proof.is_empty())
            .ok_or(AdminError::StrongRequired)?;
        let authorizer = session
            .strong_authorizer()
            .ok_or(AdminError::StrongRequired)?;
        let proof = authorizer
            .require_strong(caller, &bound, Some(assertion))
            .await
            .map_err(|_| AdminError::StrongRequired)?;
        if proof.operation != bound {
            return Err(AdminError::StrongRequired);
        }
        Ok(())
    }

    fn now_seconds(&self) -> i64 {
        self.clock.now().get().div_euclid(1000)
    }
}

fn check_role(role: Role) -> Result<(), AdminError> {
    if !role.is_assignable() {
        Err(AdminError::InvalidRole)
    } else {
        Ok(())
    }
}

pub(crate) fn account_error(error: AccountManagementError) -> AdminError {
    match error {
        AccountManagementError::NotAuthorized => AdminError::NotAdmin,
        AccountManagementError::NotFound => AdminError::NotFound,
        AccountManagementError::RootProtected => AdminError::RootProtected,
        AccountManagementError::LastAdmin => AdminError::LastAdmin,
        AccountManagementError::RootNotGrantable => AdminError::InvalidRole,
        _ => AdminError::Failed,
    }
}

fn invite_error(error: InviteManagementError) -> AdminError {
    match error {
        InviteManagementError::NotAuthorized => AdminError::NotAdmin,
        InviteManagementError::InviteNotFound | InviteManagementError::Unavailable(_) => {
            AdminError::NotFound
        }
        InviteManagementError::RootNotGrantable => AdminError::InvalidRole,
        InviteManagementError::Account(error) => account_error(error),
        _ => AdminError::Failed,
    }
}

fn knock_result<T>(result: ApiResponse<T>) -> Result<T, AdminError> {
    result.data.filter(|_| result.success).ok_or_else(|| {
        match result.errors.first().map(|error| error.error_type.as_str()) {
            Some("knock_not_found" | "knock_already_processed") => AdminError::NotFound,
            Some("forbidden") => AdminError::NotAdmin,
            _ => AdminError::Failed,
        }
    })
}

#[cfg(test)]
mod invite_tests;
#[cfg(test)]
mod tests;
