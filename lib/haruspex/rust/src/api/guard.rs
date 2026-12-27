//! route guards: does the caller hold the role a capability needs?
//!
//! a capability is a route's own name (`scope`, for example
//! `"bulk_delete_songs"`) and the role it needs comes from that route's
//! declared access, so no call site spells out "admin" or "member". a guard is
//! two tiers:
//!
//! 1. the caller's own account role already clears the bar: a plain field
//!    comparison, no storage.
//! 2. only if not: a stored role grant on the scope's `route_class` resource
//!    (directly, via a group, or to everyone). this is how an owner hands
//!    someone one capability without making them an admin.

use super::support::caller::Caller;
use super::support::helpers::JsonResponse;
use super::support::response::{ApiResponse, ErrorDetail};
use crate::acl::{AclEvaluator, Resource, Role};
use crate::error::StoreError;
use async_trait::async_trait;
use uuid::Uuid;

/// where the narrow per-scope grants live.
#[async_trait]
pub trait ScopeGrants: Send + Sync {
    /// the role `account` effectively holds on `scope`, if any grant says so.
    async fn role_on(
        &self,
        account: Uuid,
        scope: &str,
        now: i64,
    ) -> Result<Option<Role>, StoreError>;
}

#[async_trait]
impl ScopeGrants for AclEvaluator {
    async fn role_on(
        &self,
        account: Uuid,
        scope: &str,
        now: i64,
    ) -> Result<Option<Role>, StoreError> {
        self.effective_role(account, &Resource::route_class(scope), &[], now, None)
            .await
    }
}

fn refusal(detail: &str) -> JsonResponse {
    ApiResponse::failure(
        "forbidden",
        vec![ErrorDetail::new("forbidden", "forbidden", detail)],
    )
}

fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

/// `Ok` if `caller` clears `min_role` for `scope`, otherwise a response ready
/// to return from the handler. `min_role` is the role the scope declares:
/// `None` means the scope has no grantable role (unknown, public or
/// owner-only) and nothing clears it, so a typo in a scope name fails closed
/// instead of letting an admin through.
pub async fn require_role(
    grants: &dyn ScopeGrants,
    caller: &Caller,
    scope: &str,
    min_role: Option<Role>,
) -> Result<(), JsonResponse> {
    let Some(min_role) = min_role else {
        return Err(refusal(&format!("{scope} has no grantable role")));
    };
    if caller.role >= min_role {
        return Ok(());
    }
    let Some(account) = caller.account_id() else {
        return Err(refusal(&format!("{} only", min_role.as_str())));
    };
    match grants.role_on(account, scope, now()).await {
        Ok(Some(role)) if role >= min_role => Ok(()),
        Ok(_) => Err(refusal(&format!("{} only", min_role.as_str()))),
        Err(error) => Err(ApiResponse::failure(
            "acl check failed",
            vec![ErrorDetail::new(
                "acl_check_failed",
                "acl check failed",
                format!("acl evaluation failed: {error}"),
            )],
        )),
    }
}

/// like [`require_role`], but the resource's owner always passes. a missing
/// owner never matches, so only a role holder can act on an ownerless one.
pub async fn require_owner_or_role(
    grants: &dyn ScopeGrants,
    owner_id: Option<&str>,
    caller: &Caller,
    scope: &str,
    min_role: Option<Role>,
) -> Result<(), JsonResponse> {
    if owner_id == Some(caller.user_id.as_str()) {
        return Ok(());
    }
    require_role(grants, caller, scope, min_role).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acl::sqlite::SqliteGrantStore;
    use crate::acl::{GrantStore, RoleGrant, Subject};
    use crate::group::sqlite::SqliteGroupStore;
    use crate::group::GroupStore;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::identity::{Identity, IdentityStore};
    use std::sync::Arc;

    /// grants nothing: a caller must clear the bar with their own role.
    struct NoGrants;

    #[async_trait]
    impl ScopeGrants for NoGrants {
        async fn role_on(&self, _: Uuid, _: &str, _: i64) -> Result<Option<Role>, StoreError> {
            Ok(None)
        }
    }

    fn caller(role: Role) -> Caller {
        Caller::new(Uuid::new_v4().simple().to_string(), "test-user", role)
    }

    #[tokio::test]
    async fn the_callers_own_role_clears_the_bar_and_a_lower_one_does_not() {
        let admin = Some(Role::Admin);
        assert!(require_role(&NoGrants, &caller(Role::Root), "scope", admin)
            .await
            .is_ok());
        assert!(
            require_role(&NoGrants, &caller(Role::Admin), "scope", admin)
                .await
                .is_ok()
        );
        let refused = require_role(&NoGrants, &caller(Role::Member), "scope", admin)
            .await
            .unwrap_err();
        assert_eq!(refused.errors[0].error_type, "forbidden");
    }

    #[tokio::test]
    async fn an_unknown_or_ungrantable_scope_fails_closed_even_for_root() {
        assert!(
            require_role(&NoGrants, &caller(Role::Root), "no-such-scope", None)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn the_owner_passes_without_the_role() {
        let owner = caller(Role::Viewer);
        let owner_id = owner.user_id.clone();
        assert!(require_owner_or_role(
            &NoGrants,
            Some(&owner_id),
            &owner,
            "scope",
            Some(Role::Admin)
        )
        .await
        .is_ok());
        assert!(require_owner_or_role(
            &NoGrants,
            Some("someone-else"),
            &owner,
            "scope",
            Some(Role::Admin)
        )
        .await
        .is_err());
        assert!(
            require_owner_or_role(&NoGrants, None, &owner, "scope", Some(Role::Admin))
                .await
                .is_err()
        );
    }

    async fn evaluator_with_grant(role: Role) -> (AclEvaluator, Uuid) {
        let pool = crate::sqlite::test_pool().await;
        let identity = Uuid::new_v4();
        SqliteIdentityStore::new(pool.clone())
            .upsert_identity(Identity {
                id: identity,
                username: Some("test-user".into()),
                created_at: 1000,
                metadata: None,
                deleted_at: None,
            })
            .await
            .unwrap();
        let grants = SqliteGrantStore::new(pool.clone());
        grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: identity,
                },
                resource: Resource::route_class("bulk_delete_songs"),
                role,
                granted_by: "test".into(),
                granted_at: 1000,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
        let grants: Arc<dyn GrantStore> = Arc::new(grants);
        let groups: Arc<dyn GroupStore> = Arc::new(SqliteGroupStore::new(pool));
        (AclEvaluator::new(grants, groups), identity)
    }

    #[tokio::test]
    async fn a_narrow_grant_lets_a_lower_role_through_for_that_scope_only() {
        let (evaluator, identity) = evaluator_with_grant(Role::Admin).await;
        let member = Caller::new(identity.simple().to_string(), "test-user", Role::Member);
        assert!(
            require_role(&evaluator, &member, "bulk_delete_songs", Some(Role::Admin))
                .await
                .is_ok()
        );
        assert!(
            require_role(&evaluator, &member, "other_scope", Some(Role::Admin))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_grant_below_the_bar_does_not_clear_a_higher_one() {
        let (evaluator, identity) = evaluator_with_grant(Role::Viewer).await;
        let member = Caller::new(identity.simple().to_string(), "test-user", Role::Member);
        assert!(
            require_role(&evaluator, &member, "bulk_delete_songs", Some(Role::Admin))
                .await
                .is_err()
        );
    }
}
