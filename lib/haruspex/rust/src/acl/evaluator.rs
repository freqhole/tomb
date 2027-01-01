//! `AclEvaluator` - computes `effective_role(identity, resource)`.

use std::collections::HashSet;
use std::sync::Arc;

use uuid::Uuid;

use crate::acl::GrantStore;
use crate::acl::{Resource, Role, RoleGrant, Subject};
use crate::error::StoreError;
use crate::group::GroupStore;

use super::resolver::RoleResolver;
use super::scopes::{effective_scopes, ActionScopes, EffectiveAccess};

/// evaluates `effective_role` against a `GrantStore` + `GroupStore` pair.
/// stateless beyond those two handles - see the module docs for why there is
/// deliberately no cache.
pub struct AclEvaluator {
    grants: Arc<dyn GrantStore>,
    groups: Arc<dyn GroupStore>,
}

impl AclEvaluator {
    pub fn new(grants: Arc<dyn GrantStore>, groups: Arc<dyn GroupStore>) -> Self {
        Self { grants, groups }
    }

    /// `subjects(identity) = { identity } ∪ groups(identity) ∪ { everyone }`.
    async fn subjects_for(&self, identity_id: Uuid) -> Result<HashSet<Uuid>, StoreError> {
        Ok(self
            .groups
            .groups_for(identity_id)
            .await?
            .into_iter()
            .collect())
    }

    /// max role granted to `identity_id` by `grants` (one resource's rows) -
    /// unexpired, unremoved grants of an access level only, as of `now`. a
    /// blocked row here (e.g. on an ancestor) is not a deny for anything else.
    fn role_in(
        grants: &[RoleGrant],
        identity_id: Uuid,
        member_group_ids: &HashSet<Uuid>,
        now: i64,
    ) -> Option<Role> {
        let mut best = None;
        for grant in grants {
            if grant.expires_at.is_some_and(|expires_at| expires_at <= now)
                || grant.removed_at.is_some()
            {
                continue;
            }
            let applies = match &grant.subject {
                Subject::Identity { identity_id: gid } => *gid == identity_id,
                Subject::Group { group_id } => member_group_ids.contains(group_id),
                Subject::Everyone => true,
            };
            if applies {
                best = merge(best, Some(grant.role));
            }
        }
        best
    }

    async fn role_on(
        &self,
        identity_id: Uuid,
        resource: &Resource,
        member_group_ids: &HashSet<Uuid>,
        now: i64,
    ) -> Result<Option<Role>, StoreError> {
        let grants = self.grants.grants_on(resource.clone()).await?;
        Ok(Self::role_in(&grants, identity_id, member_group_ids, now))
    }

    /// `effective_role(identity, resource) = max-privilege over RoleGrants
    /// matching (subjects x resource-and-its-ancestors)`.
    ///
    /// `ancestors` is supplied by the caller, not looked up by haruspex -
    /// see `crate::acl::Resource`'s doc comment for why
    /// (haruspex does not own doc/collection membership data). pass `&[]`
    /// for a resource with no ancestors (e.g. the instance resource itself).
    ///
    /// `resolver`, if given, is consulted for `resource` only (never its
    /// ancestors - an in-doc acl on a canvas doesn't also govern the
    /// collection it's filed under). if it returns `Some`, that role is
    /// authoritative for `resource` and stored grants on `resource` itself
    /// are not consulted; ancestor grants are still evaluated normally and
    /// can still raise the result (e.g. an instance-wide admin grant still
    /// wins over a doc whose in-doc acl says viewer).
    ///
    /// returns `None` if nothing grants any access at all - the evaluator's
    /// default is no access, never a fallback role (see module docs).
    /// a direct identity row on `resource` that is blocked or removed returns
    /// `None` before the resolver, groups, everyone or ancestors are read, so
    /// the result is never `Some(Role::Blocked)`.
    /// callers must authenticate and reject deleted identities separately;
    /// grants may remain stored when an identity is soft-deleted.
    pub async fn effective_role(
        &self,
        identity_id: Uuid,
        resource: &Resource,
        ancestors: &[Resource],
        now: i64,
        resolver: Option<&dyn RoleResolver>,
    ) -> Result<Option<Role>, StoreError> {
        let grants = self.grants.grants_on(resource.clone()).await?;
        if grants.iter().any(|grant| bars(grant, identity_id)) {
            return Ok(None);
        }
        let member_group_ids = self.subjects_for(identity_id).await?;
        let mut best = None;

        let resolved = match resolver {
            Some(resolver) => resolver.resolve_role(identity_id, resource).await,
            None => None,
        };
        match resolved {
            Some(role) => best = merge(best, Some(role)),
            None => {
                best = merge(
                    best,
                    Self::role_in(&grants, identity_id, &member_group_ids, now),
                );
            }
        }

        for ancestor in ancestors {
            let role = self
                .role_on(identity_id, ancestor, &member_group_ids, now)
                .await?;
            best = merge(best, role);
        }

        Ok(best)
    }

    /// the live role and the declared action scopes it holds on exactly
    /// `resource` (see `effective_scopes`), or `None` with no live role.
    /// access-group membership is read afresh on every call.
    pub async fn effective_access(
        &self,
        identity_id: Uuid,
        resource: &Resource,
        ancestors: &[Resource],
        now: i64,
        resolver: Option<&dyn RoleResolver>,
        actions: &ActionScopes,
    ) -> Result<Option<EffectiveAccess>, StoreError> {
        let Some(role) = self
            .effective_role(identity_id, resource, ancestors, now, resolver)
            .await?
        else {
            return Ok(None);
        };
        let groups = self.groups.access_groups_for(identity_id, resource).await?;
        Ok(Some(EffectiveAccess {
            role,
            scopes: effective_scopes(Some(role), actions, &groups, resource),
        }))
    }

    /// the derived blob-access rule: `effective_role(identity, doc) >=
    /// viewer` for any doc referencing the blob - never a stored grant.
    /// `referencing_docs` is `(doc_resource, doc's_ancestors)` pairs, again
    /// caller-supplied for the same reason `effective_role`'s `ancestors`
    /// argument is. `effective_role` never returns a role below viewer, so
    /// `Some(_)` already means "at least viewer" - callers just check
    /// `.is_some()`; the specific role returned is the best found across
    /// every referencing doc.
    pub async fn effective_blob_role(
        &self,
        identity_id: Uuid,
        referencing_docs: &[(Resource, Vec<Resource>)],
        now: i64,
        resolver: Option<&dyn RoleResolver>,
    ) -> Result<Option<Role>, StoreError> {
        let mut best = None;
        for (doc, doc_ancestors) in referencing_docs {
            let role = self
                .effective_role(identity_id, doc, doc_ancestors, now, resolver)
                .await?;
            best = merge(best, role);
        }
        Ok(best)
    }
}

/// a direct identity row that blocks or removes this identity here.
fn bars(grant: &RoleGrant, identity_id: Uuid) -> bool {
    matches!(grant.subject, Subject::Identity { identity_id: gid } if gid == identity_id)
        && (grant.role == Role::Blocked || grant.removed_at.is_some())
}

/// the better of two roles; anything below viewer is not access and drops out.
fn merge(a: Option<Role>, b: Option<Role>) -> Option<Role> {
    let a = a.filter(|role| *role >= Role::Viewer);
    let b = b.filter(|role| *role >= Role::Viewer);
    a.max(b)
}

#[cfg(test)]
mod tests;
