//! role grants for the acl evaluator (PHASE_4_HARUSPEX_RUST.md, "grants +
//! acl: the unified model").
//!
//! the sqlite implementation lives at `crate::acl::sqlite` and the
//! evaluation logic (`effective_role`, resource ancestry, the `RoleResolver`
//! seam, `Caller`, the `on_access_changed` hook) lives in `crate::acl` - this
//! module owns the entity shapes and the store trait only.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::StoreError;

/// who may send a resource-qualified knock to this app.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ResourceKnockPolicy {
    Friends,
    Anyone,
    Off,
}

/// who may hand this resource's relay new items.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ResourceRelayHoldFor {
    #[default]
    Members,
    Nobody,
}

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
#[non_exhaustive]
pub struct ResourceRelayPolicy {
    pub hold_for: ResourceRelayHoldFor,
}

/// authority-local, versioned admission and relay settings for one resource.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResourcePolicy {
    pub v: u8,
    pub knock: ResourceKnockPolicy,
    pub member_invites: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<ResourceRelayPolicy>,
}

impl Default for ResourcePolicy {
    fn default() -> Self {
        Self {
            v: 1,
            knock: ResourceKnockPolicy::Friends,
            member_invites: false,
            relay: None,
        }
    }
}

impl ResourcePolicy {
    pub fn validate(&self) -> Result<(), StoreError> {
        if self.v != 1 {
            return Err(StoreError::Conflict(format!(
                "unsupported resource policy version: {}",
                self.v
            )));
        }
        Ok(())
    }
}

/// the grantable role hierarchy. `Root` sits above `Admin` per
/// PHASE_4_HARUSPEX_RUST.md's "freqhole adds root above admin as a
/// constant" - the doc describes the grantable role table itself as
/// admin/member/viewer (app-parameterizable), so `Root` is not meant to be
/// stored as a `RoleGrant::role` value in practice (an app assigns root
/// structurally, e.g. tomb's instance owner, never through a grant). it
/// lives on this same enum rather than a second parallel type so
/// `Caller::has_privilege`/`is_admin` can compare against one derived `Ord`
/// hierarchy (root > admin > member > viewer) without a conversion step.
///
/// `Blocked` sits below everything and is never an access level: it is only
/// stored on a direct identity row, and the evaluator turns it into "no role"
/// before any union, so it can never be returned as an effective role.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Blocked,
    Viewer,
    Member,
    Admin,
    Root,
}

impl zod_gen::ZodSchema for Role {
    fn zod_schema() -> String {
        let roles: Vec<&str> = Self::ALL.iter().map(Self::as_str).collect();
        zod_gen::zod_enum(&roles)
    }
}

impl Role {
    pub fn as_str(&self) -> &'static str {
        match self {
            Role::Blocked => "blocked",
            Role::Viewer => "viewer",
            Role::Member => "member",
            Role::Admin => "admin",
            Role::Root => "root",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "blocked" => Some(Role::Blocked),
            "viewer" => Some(Role::Viewer),
            "member" => Some(Role::Member),
            "admin" => Some(Role::Admin),
            "root" => Some(Role::Root),
            _ => None,
        }
    }

    /// every role, from least to most privileged. adding a variant means
    /// adding it here; `every_role_is_listed` fails to compile until you do.
    pub const ALL: [Role; 5] = [
        Role::Blocked,
        Role::Viewer,
        Role::Member,
        Role::Admin,
        Role::Root,
    ];

    /// the roles an invite, knock, share or admin role change may hand out.
    /// root is structural and blocked is a standing, not an access level.
    pub const ASSIGNABLE: [Role; 3] = [Role::Viewer, Role::Member, Role::Admin];

    pub fn is_assignable(&self) -> bool {
        Role::ASSIGNABLE.contains(self)
    }

    /// the lowest role that grants access. what an account gets when neither
    /// a request nor configuration names a role, so a missing or mistyped
    /// role never grants more than this.
    pub fn least_privileged() -> Role {
        Role::Viewer
    }

    /// true for root and admin.
    pub fn is_admin(&self) -> bool {
        *self >= Role::Admin
    }

    /// true iff this role is at least `required`.
    pub fn has_privilege(&self, required: Role) -> bool {
        *self >= required
    }
}

impl std::str::FromStr for Role {
    type Err = String;

    /// strict, case-insensitive: an unknown name is an error.
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Role::parse(&s.to_lowercase()).ok_or_else(|| format!("unknown role '{s}'"))
    }
}

impl std::fmt::Display for Role {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// who a grant applies to: a single identity, every live member of a group,
/// or every caller (`Everyone`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum Subject {
    Identity { identity_id: Uuid },
    Group { group_id: Uuid },
    Everyone,
}

/// a grantable thing: instance | doc | blob | collection | route-class, plus
/// its id. resource *ancestry* (a collection covering the docs in it, the
/// instance covering every route-class) is deliberately not modeled here -
/// haruspex does not own that membership data (an app's doc index does), so
/// `crate::acl::AclEvaluator::effective_role` takes ancestors as a caller-
/// supplied argument instead of looking them up itself.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct Resource {
    pub kind: String,
    pub id: String,
}

impl Resource {
    /// the singleton instance resource (tomb's instance-wide role table).
    /// its id is always empty - there is exactly one per haruspex deployment.
    pub fn instance() -> Self {
        Self {
            kind: "instance".to_string(),
            id: String::new(),
        }
    }

    pub fn app(id: impl Into<String>) -> Self {
        Self {
            kind: "app".to_string(),
            id: id.into(),
        }
    }

    pub fn doc(id: impl Into<String>) -> Self {
        Self {
            kind: "doc".to_string(),
            id: id.into(),
        }
    }

    pub fn blob(id: impl Into<String>) -> Self {
        Self {
            kind: "blob".to_string(),
            id: id.into(),
        }
    }

    pub fn collection(id: impl Into<String>) -> Self {
        Self {
            kind: "collection".to_string(),
            id: id.into(),
        }
    }

    pub fn route_class(id: impl Into<String>) -> Self {
        Self {
            kind: "route_class".to_string(),
            id: id.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RoleGrant {
    pub subject: Subject,
    pub resource: Resource,
    pub role: Role,
    pub granted_by: String,
    pub granted_at: i64,
    pub expires_at: Option<i64>,
    /// set when an admin removed this identity from the resource. the row is
    /// kept (so a block or a removal survives a re-knock) but grants nothing.
    /// only identity rows carry it.
    #[serde(default)]
    pub removed_at: Option<i64>,
}

/// decision fields supplied when a resource grant and its knock receipt commit together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionReceipt {
    pub knock_id: Uuid,
    pub by_node_id: String,
    pub at: i64,
}

/// one signed join or access request at this authority, as the dedupe ledger sees it. the
/// signing device is not part of the key; `fingerprint` is the signed request without it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionClaim {
    pub app: String,
    pub applicant: crate::identity::PeerKey,
    /// `knock` or `redeem`.
    pub op: &'static str,
    pub request_id: String,
    pub fingerprint: String,
    /// whether this copy carried the full text (a direct request always does).
    pub full: bool,
    pub deadline_ms: i64,
}

/// the saved disposition of one request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionEntry {
    pub fingerprint: String,
    pub full: bool,
    /// the saved answer, as JSON.
    pub outcome: String,
}

/// one generation of this authority's sealing key for a hosted app, with the one relay hub
/// it delegates holding to. the private key never leaves this store and the sealing path.
#[derive(Clone, PartialEq, Eq)]
pub struct AdmissionHostKey {
    pub app: String,
    pub generation: i64,
    pub suite: String,
    pub public_key: Vec<u8>,
    pub private_key: Vec<u8>,
    pub relay_app: Option<String>,
    pub relay_key: Option<crate::identity::PeerKey>,
    pub created_at_ms: i64,
    pub valid_until_ms: i64,
}

impl std::fmt::Debug for AdmissionHostKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AdmissionHostKey")
            .field("app", &self.app)
            .field("generation", &self.generation)
            .field("suite", &self.suite)
            .field("relay_app", &self.relay_app)
            .field("relay_key", &self.relay_key)
            .field("valid_until_ms", &self.valid_until_ms)
            .finish_non_exhaustive()
    }
}

#[async_trait]
pub trait ResourceHost: Send + Sync {
    /// authority-local notifications, only while the reader remains an admin.
    async fn invite_join_notifications(
        &self,
        _reader: &crate::identity::PeerKey,
        _now: i64,
    ) -> Result<Vec<crate::invite::InviteJoinNotification>, StoreError> {
        Ok(Vec::new())
    }

    /// returns `NotFound` when the resource is not registered at this authority.
    async fn policy(&self, resource: &Resource) -> Result<ResourcePolicy, StoreError>;

    /// the exact direct identity row, including blocked and removed standings.
    async fn standing(
        &self,
        resource: &Resource,
        identity: &crate::identity::PeerKey,
    ) -> Result<Option<RoleGrant>, StoreError>;

    /// record a verified app requester without giving them any access.
    async fn register_app_requester(
        &self,
        _resource: &Resource,
        _identity: &crate::identity::PeerKey,
        _device: &crate::identity::PeerKey,
        _now: i64,
    ) -> Result<bool, StoreError> {
        Ok(false)
    }

    /// the live identity role on this exact resource, with no ancestor or friend fallback.
    async fn live_role(
        &self,
        resource: &Resource,
        identity: &crate::identity::PeerKey,
        now: i64,
    ) -> Result<Option<Role>, StoreError> {
        match self.standing(resource, identity).await {
            Ok(standing) => Ok(standing
                .filter(|grant| {
                    grant.role >= Role::Viewer
                        && grant.removed_at.is_none()
                        && grant.expires_at.is_none_or(|expires| expires > now)
                })
                .map(|grant| grant.role)),
            Err(StoreError::NotFound) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// atomically writes the app grant and finalizes its inbound knock receipt.
    async fn admit(
        &self,
        resource: &Resource,
        identity: &crate::identity::PeerKey,
        role: Role,
        expires_at: Option<i64>,
        receipt: AdmissionReceipt,
    ) -> Result<RoleGrant, StoreError>;

    /// like `admit`, but rechecks the authenticated actor at commit. callers
    /// must verify operation-bound proof before requesting an admin grant.
    async fn admit_as_admin(
        &self,
        _resource: &Resource,
        _identity: &crate::identity::PeerKey,
        _role: Role,
        _expires_at: Option<i64>,
        _receipt: AdmissionReceipt,
        _actor: Uuid,
    ) -> Result<RoleGrant, StoreError> {
        Err(StoreError::NotFound)
    }

    /// read-only: where an app-membership code stands for `caller`, a
    /// transport-authenticated identity. never consumes a use or writes.
    async fn inspect_invite(
        &self,
        _resource: &Resource,
        _code: &str,
        _caller: &crate::identity::PeerKey,
        _now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        Ok(crate::invite::AppInviteAnswer::unavailable())
    }

    /// redeem an app-membership code for `caller` in one transaction: consume
    /// one use, write the checked grant and resolve the caller's pending knock
    /// on the resource together, or change nothing. an already admitted caller
    /// gets `joined` without a new use.
    async fn redeem_invite(
        &self,
        _resource: &Resource,
        _code: &str,
        _caller: &crate::identity::PeerKey,
        _now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        Ok(crate::invite::AppInviteAnswer::unavailable())
    }

    /// like `redeem_invite`, atomically including the verified device binding.
    async fn redeem_invite_for_device(
        &self,
        _resource: &Resource,
        _code: &str,
        _caller: &crate::identity::PeerKey,
        _device: &crate::identity::PeerKey,
        _now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        Ok(crate::invite::AppInviteAnswer::unavailable())
    }

    /// the saved disposition of a signed request, if this authority decided it before.
    async fn admission_entry(
        &self,
        _claim: &AdmissionClaim,
    ) -> Result<Option<AdmissionEntry>, StoreError> {
        Ok(None)
    }

    /// saves the disposition of a newly decided request, or marks a saved one full. never
    /// replaces a saved outcome or a different request under the same key.
    async fn record_admission(
        &self,
        _claim: &AdmissionClaim,
        _outcome: &str,
        _now_ms: i64,
    ) -> Result<(), StoreError> {
        Ok(())
    }

    /// redeem under a signed request: the ledger row and the redemption commit together, a
    /// copy of a decided request gets its saved answer after a current-access recheck, and a
    /// different request under the same key or a request past its deadline is unavailable.
    #[allow(clippy::too_many_arguments)]
    async fn redeem_invite_once(
        &self,
        resource: &Resource,
        code: &str,
        caller: &crate::identity::PeerKey,
        device: Option<&crate::identity::PeerKey>,
        profile: Option<&crate::social::ContactProfile>,
        _claim: &AdmissionClaim,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        self.redeem_invite_with_profile(resource, code, caller, device, profile, now)
            .await
    }

    /// the current sealing key for a hosted app, if this authority has one.
    async fn admission_key(&self, _app: &str) -> Result<Option<AdmissionHostKey>, StoreError> {
        Ok(None)
    }

    /// makes `key` the current generation for its app and retires the previous one. refused
    /// as a conflict unless `key.generation` is above every earlier generation for the app.
    async fn rotate_admission_key(
        &self,
        _key: &AdmissionHostKey,
        _now_ms: i64,
    ) -> Result<(), StoreError> {
        Err(StoreError::NotFound)
    }

    /// redeem as an authenticated caller; the optional card is receipt data only.
    async fn redeem_invite_with_profile(
        &self,
        resource: &Resource,
        code: &str,
        caller: &crate::identity::PeerKey,
        device: Option<&crate::identity::PeerKey>,
        _profile: Option<&crate::social::ContactProfile>,
        now: i64,
    ) -> Result<crate::invite::AppInviteAnswer, StoreError> {
        match device {
            Some(device) => {
                self.redeem_invite_for_device(resource, code, caller, device, now)
                    .await
            }
            None => self.redeem_invite(resource, code, caller, now).await,
        }
    }
}

/// role-grant crud. one grant per (subject, resource) pair - granting again
/// updates the existing row (role/granted_by/granted_at/expires_at/removed_at) rather
/// than creating a second one, matching the upsert convention the other
/// stores in this crate use.
#[async_trait]
pub trait GrantStore: Send + Sync {
    async fn grant(&self, grant: RoleGrant) -> Result<RoleGrant, StoreError>;
    /// delete the grant for exactly this (subject, resource) pair, if any.
    /// a no-op (not an error) if none exists.
    async fn revoke(&self, subject: Subject, resource: Resource) -> Result<(), StoreError>;
    async fn grants_for(&self, subject: Subject) -> Result<Vec<RoleGrant>, StoreError>;
    async fn grants_on(&self, resource: Resource) -> Result<Vec<RoleGrant>, StoreError>;
}

#[cfg(test)]
mod role_tests {
    use super::{ResourceKnockPolicy, ResourcePolicy, Role};

    #[test]
    fn roles_order_from_viewer_up_to_root() {
        assert!(
            Role::Root > Role::Admin && Role::Admin > Role::Member && Role::Member > Role::Viewer
        );
        assert!(Role::Root.is_admin() && Role::Admin.is_admin());
        assert!(!Role::Member.is_admin() && !Role::Viewer.is_admin());
        assert!(Role::Member.has_privilege(Role::Viewer));
        assert!(!Role::Viewer.has_privilege(Role::Member));
    }

    #[test]
    fn display_and_case_insensitive_parsing() {
        assert_eq!(Role::Admin.to_string(), "admin");
        assert_eq!("ADMIN".parse::<Role>(), Ok(Role::Admin));
        assert_eq!("Viewer".parse::<Role>(), Ok(Role::Viewer));
        assert!("unknown".parse::<Role>().is_err());
        assert_eq!("blocked".parse::<Role>(), Ok(Role::Blocked));
        assert!(Role::least_privileged().is_assignable());
        assert!(Role::ALL
            .iter()
            .filter(|role| role.is_assignable())
            .all(|role| *role >= Role::least_privileged()));
        assert!(!Role::Blocked.is_assignable() && !Role::Root.is_assignable());
    }

    #[test]
    fn resource_admission_policy_defaults_and_versions_fail_closed() {
        let defaults = ResourcePolicy::default();
        assert_eq!(defaults.knock, ResourceKnockPolicy::Friends);
        assert!(!defaults.member_invites);
        defaults.validate().unwrap();

        let unknown: ResourcePolicy =
            serde_json::from_str(r#"{"v":2,"knock":"anyone","memberInvites":true}"#).unwrap();
        assert!(unknown.validate().is_err());
    }

    /// a new variant makes this match non-exhaustive, pointing at `Role::ALL`.
    #[test]
    fn every_role_is_listed() {
        for role in Role::ALL {
            match role {
                Role::Blocked | Role::Viewer | Role::Member | Role::Admin | Role::Root => {}
            }
        }
        let mut sorted = Role::ALL;
        sorted.sort();
        assert_eq!(sorted, Role::ALL, "ALL is ordered least to most privileged");
    }
}
