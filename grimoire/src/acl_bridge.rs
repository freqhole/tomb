//! grimoire's route guards: haruspex's `require_role` with the role each
//! route declares in the registry and the stored grants of this instance.
//!
//! every guard takes just a `scope` (a route's own canonical name, e.g.
//! `"bulk_delete_songs"`) and the caller, never a role. the role a scope
//! requires is that route's declared `RouteAuth` (`declared_min_role`), the
//! single place each route's access is declared. see
//! `haruspex::api::guard` for the two tiers (the caller's own role, then a
//! narrow stored grant).

use std::sync::Arc;

use async_trait::async_trait;
use haruspex::acl::{AclEvaluator, GrantStore, Role as HaruspexRole};
use haruspex::api::guard::{self, ScopeGrants};
use haruspex::error::StoreError;
use haruspex::group::GroupStore;
use serde_json::Value as JsonValue;
use uuid::Uuid;

use crate::api_registry::RouteAuth;
use crate::database;
use crate::error::{ErrorDetail, GrimoireError};
use crate::offal::Caller;
use crate::response::GrimoireResponse;

/// the minimum role `scope` requires, per its own declared `RouteAuth` in
/// the route registry. `None` means `scope` isn't a registered route name at
/// all, or is declared `Public`/`Owner` (no role ever grants a bare `Owner`
/// route without being the owner - see `require_owner_or_scope`).
fn declared_min_role(scope: &str) -> Option<HaruspexRole> {
    crate::offal::all_routes()
        .into_iter()
        .find(|route| route.name == scope)
        .and_then(|route| match route.auth {
            RouteAuth::Role(role) | RouteAuth::OwnerOr(role) => Some(role),
            RouteAuth::Authenticated => Some(HaruspexRole::least_privileged()),
            RouteAuth::Public | RouteAuth::Owner => None,
        })
}

/// the grants stored in this instance's haruspex database, opened only when a
/// caller's own role is not enough.
struct StoredGrants;

#[async_trait]
impl ScopeGrants for StoredGrants {
    async fn role_on(
        &self,
        account: Uuid,
        scope: &str,
        now: i64,
    ) -> Result<Option<HaruspexRole>, StoreError> {
        let pool = database::connect_haruspex()
            .await
            .map_err(|error| StoreError::Conflict(error.to_string()))?;
        let grants: Arc<dyn GrantStore> =
            Arc::new(haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone()));
        let groups: Arc<dyn GroupStore> =
            Arc::new(haruspex::group::sqlite::SqliteGroupStore::new(pool));
        AclEvaluator::new(grants, groups)
            .role_on(account, scope, now)
            .await
    }
}

/// guard for a specific capability (`scope`, a route's own canonical name):
/// `Ok(())` if `caller` clears the role `scope` itself declares, otherwise a
/// forbidden response ready to return directly from the handler.
pub(crate) async fn require_scope(
    caller: &Caller,
    scope: &str,
) -> Result<(), GrimoireResponse<JsonValue>> {
    guard::require_role(&StoredGrants, caller, scope, declared_min_role(scope)).await
}

/// guard for owner-or-scope routes: passes if `caller` owns the resource
/// (`caller.user_id == owner_id`) or clears `require_scope` for `scope`. a
/// missing owner never matches, so only a `scope` holder can act on an
/// ownerless resource.
pub(crate) async fn require_owner_or_scope(
    owner_id: Option<&str>,
    caller: &Caller,
    scope: &str,
) -> Result<(), GrimoireResponse<JsonValue>> {
    guard::require_owner_or_role(
        &StoredGrants,
        owner_id,
        caller,
        scope,
        declared_min_role(scope),
    )
    .await
}

/// like `require_owner_or_scope`, but also passes when the resource is marked
/// `collaborative`: any authenticated caller may then act on it. used for
/// playlist song/item membership mutation routes (add/remove/reorder);
/// renaming, deleting, or toggling `collaborative` itself stay strict.
pub(crate) async fn require_owner_or_collaborative_or_scope(
    owner_id: Option<&str>,
    collaborative: bool,
    caller: &Caller,
    scope: &str,
) -> Result<(), GrimoireResponse<JsonValue>> {
    if collaborative {
        return Ok(());
    }
    require_owner_or_scope(owner_id, caller, scope).await
}

/// visibility gate for a private playlist: passes if the playlist isn't
/// private, or `caller` owns it, or `caller` is an admin. a failed check
/// returns the SAME "not found" response `get_playlist` already returns for a
/// missing id, so a private playlist's existence is never leaked.
pub(crate) fn require_playlist_visible(
    playlist: &crate::music::Playlist,
    caller: &Caller,
) -> Result<(), GrimoireResponse<JsonValue>> {
    if playlist.private == 0
        || playlist.created_by_id.as_deref() == Some(caller.user_id.as_str())
        || caller.is_admin()
    {
        return Ok(());
    }
    let err = GrimoireError::PlaylistNotFound {
        id: playlist.id.clone(),
    };
    Err(GrimoireResponse::failure(
        "Playlist not found",
        vec![ErrorDetail::from(&err)],
    ))
}

/// the boolean counterpart to `require_scope`, for call sites that combine
/// the result with an ownership check `require_owner_or_scope`'s single-owner
/// shape can't express. an acl-store failure folds to `false`.
pub(crate) async fn caller_meets_scope(caller: &Caller, scope: &str) -> bool {
    require_scope(caller, scope).await.is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::users::UserRole;

    fn caller(role: UserRole) -> Caller {
        Caller::new("test-user", "test-user", role)
    }

    /// the registry's declared roles drive the guard: "delete_song" is
    /// `Role(Admin)` and "create_fetch_job" is `Role(Member)`. only passing
    /// cases belong in a plain test: a denial falls through to the stored
    /// grant lookup, which needs the real db singletons (see the ignored test).
    #[tokio::test]
    async fn declared_roles_gate_scopes() {
        for role in [UserRole::Root, UserRole::Admin] {
            assert!(require_scope(&caller(role), "delete_song").await.is_ok());
        }
        for role in [UserRole::Root, UserRole::Admin, UserRole::Member] {
            assert!(require_scope(&caller(role), "create_fetch_job")
                .await
                .is_ok());
        }
    }

    #[tokio::test]
    async fn an_unregistered_scope_name_fails_closed() {
        assert!(
            require_scope(&caller(UserRole::Root), "no-such-scope-exists")
                .await
                .is_err(),
            "a typo in a scope literal must surface as a hard failure, not a bypass"
        );
    }

    #[tokio::test]
    async fn the_owner_and_an_admin_pass_an_owner_or_scope_gate() {
        let owner = caller(UserRole::Viewer);
        assert!(
            require_owner_or_scope(Some("test-user"), &owner, "delete_song")
                .await
                .is_ok()
        );
        let admin = caller(UserRole::Admin);
        assert!(
            require_owner_or_scope(Some("someone-else"), &admin, "delete_song")
                .await
                .is_ok()
        );
    }

    /// the deny path end to end: the caller's role is too low and the stored
    /// grant lookup finds nothing. touches the process-wide db pool
    /// singleton, so it runs alone.
    #[tokio::test]
    #[ignore = "needs its own process: touches the real db pool singletons"]
    async fn an_insufficient_role_with_no_scope_grant_is_denied() {
        crate::config::init_config_for_tests();
        assert!(require_scope(&caller(UserRole::Member), "delete_song")
            .await
            .is_err());
        assert!(require_scope(&caller(UserRole::Viewer), "create_fetch_job")
            .await
            .is_err());
    }
}
