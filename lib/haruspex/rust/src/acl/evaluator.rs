//! `AclEvaluator` - computes `effective_role(identity, resource)`.

use std::collections::HashSet;
use std::sync::Arc;

use uuid::Uuid;

use crate::acl::GrantStore;
use crate::acl::{Resource, Role, Subject};
use crate::error::StoreError;
use crate::group::GroupStore;

use super::resolver::RoleResolver;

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

    /// max role granted to `identity_id` on exactly `resource` (no ancestry,
    /// no resolver) - unexpired grants only, as of `now`.
    async fn role_on(
        &self,
        identity_id: Uuid,
        resource: &Resource,
        member_group_ids: &HashSet<Uuid>,
        now: i64,
    ) -> Result<Option<Role>, StoreError> {
        let grants = self.grants.grants_on(resource.clone()).await?;
        let mut best = None;
        for grant in grants {
            if let Some(expires_at) = grant.expires_at {
                if expires_at <= now {
                    continue;
                }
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
        Ok(best)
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
        let member_group_ids = self.subjects_for(identity_id).await?;
        let mut best = None;

        let resolved = match resolver {
            Some(resolver) => resolver.resolve_role(identity_id, resource).await,
            None => None,
        };
        match resolved {
            Some(role) => best = merge(best, Some(role)),
            None => {
                let role = self
                    .role_on(identity_id, resource, &member_group_ids, now)
                    .await?;
                best = merge(best, role);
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

    /// the derived blob-access rule: `effective_role(identity, doc) >=
    /// viewer` for any doc referencing the blob - never a stored grant.
    /// `referencing_docs` is `(doc_resource, doc's_ancestors)` pairs, again
    /// caller-supplied for the same reason `effective_role`'s `ancestors`
    /// argument is. `Role::Viewer` is the lowest storable role, so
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

fn merge(a: Option<Role>, b: Option<Role>) -> Option<Role> {
    match (a, b) {
        (None, None) => None,
        (Some(x), None) | (None, Some(x)) => Some(x),
        (Some(x), Some(y)) => Some(x.max(y)),
    }
}

#[cfg(test)]
mod tests;
