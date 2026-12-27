//! `KnockOutcome` + the `KnockPolicy` trait, and `GrantOnAcceptPolicy` - a
//! concrete example/test-double implementation exercising the full stack
//! (`IdentityStore` + `GrantStore`) end to end. not tomb's or skein's real
//! policy (those are app-specific and land in a later adoption phase)
//! this is a reference shape consumers can start from or crib patterns out of.

use async_trait::async_trait;
use uuid::Uuid;

use super::{KnockRecord, KnockScope, KnockStatus};
use crate::acl::GrantStore;
use crate::acl::{Resource, Role, RoleGrant, Subject};
use crate::identity::IdentityStore;
use crate::identity::{DeviceNode, Identity};

/// the reason an `on_accept` side effect could not be completed. carries a
/// human-readable description suitable for surfacing to an operator (e.g.
/// "username 'alice' already taken", "database error: ...").
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct PolicyError {
    pub message: String,
}

impl PolicyError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

/// the result of accepting a knock: what got granted (if anything) and, for
/// `KnockScope::Account`, the identity that was created or linked.
#[derive(Debug, Clone, PartialEq)]
pub struct KnockOutcome {
    pub status: KnockStatus,
    pub granted_role: Option<Role>,
    pub granted_resource_ids: Option<Vec<String>>,
    pub account: Option<Identity>,
}

/// the accept-side-effect seam. tomb's "create user with role", skein's
/// "write acl entry", and playlistz's "store grant" are all implementations
/// of this trait over the same `KnockRecord` shape - see module docs.
///
/// `on_accept` returns `Err(PolicyError)` when the side effect cannot be
/// completed (e.g. username collision, database error). the caller decides
/// what to do with the failure - typically leaving the knock pending and
/// surfacing the message to the operator.
#[async_trait]
pub trait KnockPolicy: Send + Sync {
    async fn on_accept(&self, knock: &KnockRecord) -> Result<KnockOutcome, PolicyError>;
}

/// a concrete `KnockPolicy`: creates/resolves an identity for the knocking
/// node id and writes a `RoleGrant` appropriate to the knock's scope.
///
/// - `Account`: creates a fresh `Identity` (username from the knock's
///   `requested_username`), links the knocking `node_id` to it, and grants
///   `default_role` on the singleton instance resource (tomb's "create user
///   with role" pattern).
/// - `Resource`: resolves the knocking `node_id` to an identity - creating
///   an anonymous one (no username) if this is its first time being seen,
///   per the identity module's "bare node id = anonymous single-device
///   identity" rule - and grants `requested_role` (falling back to
///   `default_role` if the knock didn't ask for a specific one) on
///   `Resource::doc(resource_id)`.
/// - `Browse`: accepted with no resource-specific grant - browse access is
///   advisory-checked elsewhere (playlistz's pattern), not a stored grant.
///
/// this policy does not authenticate a caller or verify strong authorization.
/// the app must authorize the caller and exact grant before invoking it;
/// `granted_by` and the requested role are not credentials.
pub struct GrantOnAcceptPolicy<'a> {
    pub identities: &'a dyn IdentityStore,
    pub grants: &'a dyn GrantStore,
    pub default_role: Role,
    pub granted_by: String,
}

impl<'a> GrantOnAcceptPolicy<'a> {
    /// bind an app-authorized role to a specific resource knock. the caller
    /// must authorize the choice before accepting it. admin and root require
    /// an app-specific policy.
    pub fn for_approved_resource_role(
        &self,
        knock_id: Uuid,
        role: Role,
    ) -> Result<impl KnockPolicy + '_, PolicyError> {
        if role.is_admin() {
            return Err(PolicyError::new(
                "admin and root grants require an app-specific policy",
            ));
        }
        Ok(ApprovedResourceRolePolicy {
            policy: self,
            knock_id,
            role,
        })
    }

    /// resolves `node_id` to its identity, creating a fresh anonymous
    /// identity (no username) and linking the device if this is the first
    /// time the node id has been seen.
    async fn resolve_or_create_identity(
        &self,
        node_id: &str,
        now: i64,
    ) -> Result<Uuid, PolicyError> {
        match self.identities.resolve_device(node_id).await {
            Ok(Some(device)) => return Ok(device.identity_id),
            Ok(None) => {}
            Err(error) => {
                return Err(PolicyError::new(format!(
                    "failed to resolve device: {error}"
                )));
            }
        }

        let identity = Identity {
            id: Uuid::new_v4(),
            username: None,
            created_at: now,
            metadata: None,
            deleted_at: None,
        };
        let created = self
            .identities
            .upsert_identity(identity)
            .await
            .map_err(|error| PolicyError::new(format!("failed to create identity: {error}")))?;
        self.identities
            .add_device(DeviceNode {
                identity_id: created.id,
                node_id: node_id.to_string(),
                instance_name: None,
                created_at: now,
                last_seen_at: now,
                deleted_at: None,
            })
            .await
            .map_err(|error| PolicyError::new(format!("failed to link device: {error}")))?;
        Ok(created.id)
    }

    async fn accept_resource(
        &self,
        knock: &KnockRecord,
        resource_id: &str,
        role: Role,
    ) -> Result<KnockOutcome, PolicyError> {
        let identity_id = self
            .resolve_or_create_identity(&knock.node_id, knock.created_at)
            .await?;
        let resource = Resource::doc(resource_id);
        let direct = self
            .grants
            .grants_on(resource.clone())
            .await
            .map_err(|error| PolicyError::new(format!("failed to read resource grants: {error}")))?
            .into_iter()
            .find(|grant| grant.subject == (Subject::Identity { identity_id }));
        if let Some(grant) = direct {
            if grant.role == Role::Blocked || grant.removed_at.is_some() {
                return Err(PolicyError::new(
                    "blocked or removed identities cannot be admitted by a knock",
                ));
            }
            if grant.role == Role::Root {
                return Err(PolicyError::new(
                    "a knock cannot replace a structural root role",
                ));
            }
            if grant
                .expires_at
                .is_none_or(|expires_at| expires_at > knock.created_at)
            {
                return Ok(KnockOutcome {
                    status: KnockStatus::Accepted,
                    granted_role: Some(grant.role),
                    granted_resource_ids: Some(vec![resource_id.to_string()]),
                    account: None,
                });
            }
        }
        self.grants
            .grant(RoleGrant {
                subject: Subject::Identity { identity_id },
                resource,
                role,
                granted_by: self.granted_by.clone(),
                granted_at: knock.created_at,
                expires_at: None,
                removed_at: None,
            })
            .await
            .map_err(|e| PolicyError::new(format!("failed to write grant: {e}")))?;

        Ok(KnockOutcome {
            status: KnockStatus::Accepted,
            granted_role: Some(role),
            granted_resource_ids: Some(vec![resource_id.to_string()]),
            account: None,
        })
    }
}

struct ApprovedResourceRolePolicy<'a, 'stores> {
    policy: &'a GrantOnAcceptPolicy<'stores>,
    knock_id: Uuid,
    role: Role,
}

#[async_trait]
impl KnockPolicy for ApprovedResourceRolePolicy<'_, '_> {
    async fn on_accept(&self, knock: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
        if knock.id != self.knock_id {
            return Err(PolicyError::new("approved role belongs to another knock"));
        }
        let KnockScope::Resource { resource_id, .. } = &knock.scope else {
            return Err(PolicyError::new(
                "approved resource role requires a resource knock",
            ));
        };
        self.policy
            .accept_resource(knock, resource_id, self.role)
            .await
    }
}

#[async_trait]
impl<'a> KnockPolicy for GrantOnAcceptPolicy<'a> {
    async fn on_accept(&self, knock: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
        let grants_root = match &knock.scope {
            KnockScope::Account { .. } => !self.default_role.is_assignable(),
            KnockScope::Resource { requested_role, .. } => {
                !requested_role.unwrap_or(self.default_role).is_assignable()
            }
            KnockScope::Browse => false,
        };
        if grants_root {
            return Err(PolicyError::new(
                "root or blocked grants require an app-specific policy",
            ));
        }
        match &knock.scope {
            KnockScope::Account { requested_username } => {
                let identity = Identity {
                    id: Uuid::new_v4(),
                    username: requested_username.clone(),
                    created_at: knock.created_at,
                    metadata: None,
                    deleted_at: None,
                };
                let created = self
                    .identities
                    .upsert_identity(identity)
                    .await
                    .map_err(|e| PolicyError::new(format!("failed to create identity: {e}")))?;
                self.identities
                    .add_device(DeviceNode {
                        identity_id: created.id,
                        node_id: knock.node_id.clone(),
                        instance_name: None,
                        created_at: knock.created_at,
                        last_seen_at: knock.created_at,
                        deleted_at: None,
                    })
                    .await
                    .map_err(|e| PolicyError::new(format!("failed to link device: {e}")))?;
                self.grants
                    .grant(RoleGrant {
                        subject: Subject::Identity {
                            identity_id: created.id,
                        },
                        resource: Resource::instance(),
                        role: self.default_role,
                        granted_by: self.granted_by.clone(),
                        granted_at: knock.created_at,
                        expires_at: None,
                        removed_at: None,
                    })
                    .await
                    .map_err(|e| PolicyError::new(format!("failed to write grant: {e}")))?;

                Ok(KnockOutcome {
                    status: KnockStatus::Accepted,
                    granted_role: Some(self.default_role),
                    granted_resource_ids: None,
                    account: Some(created),
                })
            }
            KnockScope::Browse => Ok(KnockOutcome {
                status: KnockStatus::Accepted,
                granted_role: None,
                granted_resource_ids: None,
                account: None,
            }),
            KnockScope::Resource {
                resource_id,
                requested_role,
            } => {
                let role = requested_role.unwrap_or(self.default_role);
                self.accept_resource(knock, resource_id, role).await
            }
        }
    }
}

#[cfg(test)]
mod tests;
