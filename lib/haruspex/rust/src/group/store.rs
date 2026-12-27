//! groups + live membership for the acl evaluator.
//!
//! a seventh store trait, not folded into `GrantStore` (PHASE_4_HARUSPEX_RUST.md
//! leaves the choice to the implementer). kept separate because `Group`/
//! `Membership` are a distinct lifecycle from `RoleGrant`: a group can exist
//! with members and zero grants (the north-star "groups become real
//! access-control objects" only needs membership to be queryable, not
//! grant-bearing), and the evaluator's `subjects(identity)` computation
//! (`crate::acl::AclEvaluator`) needs `groups_for` on its own, independent of
//! any grants-table join. folding membership into `GrantStore` would force
//! every membership read through the grants schema for no benefit.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

use crate::acl::Resource;
use crate::error::StoreError;
use crate::social::ScopedVerb;

/// the most (scope, verb) pairs one access group may carry.
pub const MAX_GROUP_SCOPES: usize = 32;

/// `resource` absent is the existing group kind. present, the group is a
/// private access group owned by that exact resource: it only carries
/// `scopes` (possibly none) for its live members on that resource, is never
/// listed in the group directory, has no group-local admins and can never be
/// the subject of a role grant.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Group {
    pub id: Uuid,
    pub name: String,
    pub color: Option<String>,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<Resource>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scopes: Vec<ScopedVerb>,
}

/// live, revocable group membership. removing a row is what makes
/// `AclEvaluator::effective_role` stop counting a group's grants toward an
/// identity on the very next evaluation - there is no separate revocation
/// step beyond deleting this row (see `crate::acl` module docs).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Membership {
    pub group_id: Uuid,
    pub identity_id: Uuid,
    pub added_at: i64,
}

#[async_trait]
pub trait GroupStore: Send + Sync {
    async fn create_group(&self, group: Group) -> Result<Group, StoreError>;
    async fn get_group(&self, group_id: Uuid) -> Result<Option<Group>, StoreError>;
    /// every group of the existing kind. access groups are never listed.
    async fn list_groups(&self) -> Result<Vec<Group>, StoreError>;
    /// deletes the group and every membership row referencing it (cascade).
    async fn delete_group(&self, group_id: Uuid) -> Result<(), StoreError>;

    /// adds a membership row. idempotent: adding an identity that is
    /// already a member updates `added_at` rather than erroring.
    async fn add_member(
        &self,
        group_id: Uuid,
        identity_id: Uuid,
        added_at: i64,
    ) -> Result<Membership, StoreError>;
    /// removes a membership row. a no-op (not an error) if the identity was
    /// not a member.
    async fn remove_member(&self, group_id: Uuid, identity_id: Uuid) -> Result<(), StoreError>;
    async fn members_of(&self, group_id: Uuid) -> Result<Vec<Uuid>, StoreError>;
    /// every group of the existing kind `identity_id` is a LIVE member of -
    /// the evaluator's `subjects(identity)` computation calls this directly.
    /// access groups are excluded, so a role grant naming one never applies.
    async fn groups_for(&self, identity_id: Uuid) -> Result<Vec<Uuid>, StoreError>;
    /// the access groups of exactly `resource` that `identity_id` is a member
    /// of, read afresh. membership alone grants nothing: its scopes count only
    /// while the identity holds a live role on the resource.
    async fn access_groups_for(
        &self,
        identity_id: Uuid,
        resource: &Resource,
    ) -> Result<Vec<Group>, StoreError>;
}

#[derive(Debug, Error)]
pub enum GroupManagementError {
    #[error("not authorized to manage this group")]
    NotAuthorized,
    #[error("group name cannot be empty")]
    InvalidName,
    #[error("target must be an existing active account")]
    InvalidMember,
    #[error("target is not a group member")]
    NotMember,
    #[error("cannot remove or demote the last active group administrator")]
    LastAdmin,
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// checked group operations. the transport supplies the authenticated actor;
/// implementations check live account/admin state in the mutation transaction.
/// these rights are group-local, not app roles or service admission grants.
#[async_trait]
pub trait ManagedGroupStore: GroupStore {
    async fn members_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
    ) -> Result<Vec<ManagedGroupMember>, GroupManagementError>;
    async fn create_group_as(
        &self,
        actor: Uuid,
        group: Group,
    ) -> Result<Group, GroupManagementError>;
    async fn add_member_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
        identity_id: Uuid,
        now: i64,
    ) -> Result<Membership, GroupManagementError>;
    async fn set_admin_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
        identity_id: Uuid,
        is_admin: bool,
    ) -> Result<(), GroupManagementError>;
    async fn remove_member_as(
        &self,
        actor: Uuid,
        group_id: Uuid,
        identity_id: Uuid,
    ) -> Result<(), GroupManagementError>;
    async fn admins_of(&self, group_id: Uuid) -> Result<Vec<Uuid>, StoreError>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManagedGroupMember {
    pub identity_id: Uuid,
    pub username: Option<String>,
    pub is_admin: bool,
}
