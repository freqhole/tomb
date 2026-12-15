// CUTOVER(0.2.0): one-shot backfill of instance-scope haruspex RoleGrant rows from grimoire's legacy user_accountz.role column; can be deleted, along with acl_bridge's tier-1 field-check fast path, once every deployment has run this and real grants exist for every user

//! backfills real, stored haruspex `RoleGrant` rows on the instance
//! resource from grimoire's own `user_accountz.role` column - the last
//! step before `acl_bridge::declared_min_role`'s tier-1 fast path (a plain
//! `caller.role` field comparison) can be retired in favor of checking
//! stored grants alone.
//!
//! `GrantStore::grant` upserts on `(subject, resource)`. reruns overwrite
//! instance grants with the legacy roles, so run only while those roles
//! remain authoritative and writers are stopped.
//! deleted accounts retain grants for restoration; callers must separately
//! reject deleted identities before evaluating grants. grant writes are one
//! transaction; identity preparation happens separately.

use haruspex::acl::Resource;
use haruspex::acl::Role as HaruspexRole;
use haruspex::acl::RoleGrant;
use haruspex::acl::Subject;
use serde::Serialize;
use sqlx::SqlitePool;

use super::haruspex_bridge;
use crate::database;
use crate::error::{GrimoireError, GrimoireResult};

/// who backfilled grants are recorded as `granted_by` - matches haruspex's
/// own proving example so the two are easy to cross-reference.
const BACKFILL_GRANTED_BY: &str = "legacy-role-backfill";

/// counts from one backfill run.
#[derive(Debug, Clone, Serialize)]
pub struct BackfillReport {
    /// grimoire users read from `user_accountz`, including deleted users.
    pub examined: i64,
    /// instance-scope grants written (== `examined`; every user with
    /// a role gets exactly one grant, and `role` is a required column).
    pub granted: i64,
}

/// grimoire's role hierarchy maps onto haruspex's grantable roles, except
/// `Root`: haruspex's own docs are explicit that `Role::Root` is "not
/// meant to be stored as a `RoleGrant::role` value in practice - an app
/// assigns root structurally". grimoire does exactly that already (its
/// root-protection guards check `caller.role == UserRole::Root` directly
/// against its own column, never through acl_bridge), so a root user's
/// instance grant only needs to cover everything `require_scope` itself
/// ever checks - `Role::Admin`, the highest storable value, does that.
fn to_grantable_role(user: &SourceUser) -> GrimoireResult<HaruspexRole> {
    match HaruspexRole::parse(&user.role.to_lowercase()) {
        Some(HaruspexRole::Root) => Ok(HaruspexRole::Admin),
        Some(role) => Ok(role),
        None => Err(GrimoireError::ProcessingFailed {
            message: format!("invalid role for legacy account {}", user.id),
        }),
    }
}

struct SourceUser {
    id: String,
    username: String,
    role: String,
    deleted_at: Option<i64>,
}

async fn fetch_source_users(pool: &SqlitePool) -> GrimoireResult<Vec<SourceUser>> {
    let rows = sqlx::query_as!(
        SourceUser,
        r#"SELECT id as "id!", username as "username!", role as "role!", deleted_at
         FROM user_accountz
         ORDER BY created_at ASC"#
    )
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

fn store_error(context: &str) -> impl Fn(haruspex::error::StoreError) -> GrimoireError + '_ {
    move |e| GrimoireError::ProcessingFailed {
        message: format!("{context}: {e}"),
    }
}

/// backfill one instance-scope grant per grimoire user, against
/// `identities`/`grants` directly - split out from [`backfill_instance_grants`]
/// so tests can exercise the actual backfill logic against an in-memory
/// haruspex db without going through `connect_haruspex()`.
async fn backfill_instance_grants_via(
    identities: &dyn haruspex::identity::IdentityUniqueMetadataStore,
    grants: &haruspex::acl::sqlite::SqliteGrantStore,
    users: &[SourceUser],
    now: i64,
) -> GrimoireResult<BackfillReport> {
    let roles = users
        .iter()
        .map(to_grantable_role)
        .collect::<GrimoireResult<Vec<_>>>()?;
    for user in users.iter().filter(|user| user.deleted_at.is_some()) {
        let identity = haruspex_bridge::checked_identity_for_user(identities, &user.id)
            .await
            .map_err(store_error("failed to inspect deleted account identity"))?
            .ok_or_else(|| GrimoireError::ProcessingFailed {
                message: format!(
                    "deleted account {} has no identity; migrate accounts before backfilling grants",
                    user.id
                ),
            })?;
        if identity.deleted_at.is_none() {
            return Err(GrimoireError::ProcessingFailed {
                message: format!("deleted account {} has an active identity", user.id),
            });
        }
    }

    let mut batch = Vec::with_capacity(users.len());
    for (user, role) in users.iter().zip(roles) {
        let identity_id = if user.deleted_at.is_some() {
            haruspex_bridge::identity_id_for_existing_user(&user.id)
        } else {
            haruspex_bridge::ensure_identity_for_user(identities, &user.id, &user.username, now)
                .await
                .map_err(store_error("failed to ensure haruspex identity"))?
        };
        batch.push(RoleGrant {
            subject: Subject::Identity { identity_id },
            resource: Resource::instance(),
            role,
            granted_by: BACKFILL_GRANTED_BY.to_string(),
            granted_at: now,
            expires_at: None,
        });
    }
    let granted = grants
        .grant_all(batch)
        .await
        .map_err(store_error("failed to write instance grants"))?
        .len() as i64;
    Ok(BackfillReport {
        examined: users.len() as i64,
        granted,
    })
}

/// backfill instance-scope grants for every grimoire user, against
/// this crate's real grimoire and haruspex pools.
pub async fn backfill_instance_grants() -> GrimoireResult<BackfillReport> {
    let grimoire_pool = database::connect().await?;
    let haruspex_pool = database::connect_haruspex().await?;
    let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(haruspex_pool.clone());
    let grants = haruspex::acl::sqlite::SqliteGrantStore::new(haruspex_pool);

    let users = fetch_source_users(&grimoire_pool).await?;
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    backfill_instance_grants_via(&identities, &grants, &users, now).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use haruspex::acl::{AclEvaluator, GrantStore};
    use haruspex::group::GroupStore;
    use haruspex::identity::{DeviceNode, Identity, IdentityStore};
    use std::sync::Arc;

    async fn test_pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:")
            .await
            .expect("open in-memory sqlite pool");
        haruspex::sqlite::migrate(&pool)
            .await
            .expect("run haruspex migrations");
        pool
    }

    fn user(id: &str, role: &str) -> SourceUser {
        SourceUser {
            id: id.to_string(),
            username: id.to_string(),
            role: role.to_string(),
            deleted_at: None,
        }
    }

    #[tokio::test]
    async fn source_users_include_deleted_accounts() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query("CREATE TABLE user_accountz (id TEXT, username TEXT, role TEXT, created_at INTEGER, deleted_at INTEGER)")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO user_accountz VALUES ('active', 'active', 'member', 1, NULL), ('deleted', 'deleted', 'admin', 2, 10)")
            .execute(&pool).await.unwrap();
        let users = fetch_source_users(&pool).await.unwrap();
        assert_eq!(users.len(), 2);
        assert_eq!(users[1].id, "deleted");
        assert_eq!(users[1].deleted_at, Some(10));
    }

    #[tokio::test]
    async fn deleted_account_keeps_role_and_stays_deleted() {
        let pool = test_pool().await;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool);
        let mut deleted_user = user("deleted-user", "admin");
        deleted_user.deleted_at = Some(10);
        let identity = Identity {
            id: haruspex_bridge::identity_id_for_existing_user(&deleted_user.id),
            username: Some(deleted_user.username.clone()),
            created_at: 1,
            metadata: Some(serde_json::json!({"grimoire_user_id": deleted_user.id})),
            deleted_at: Some(10),
        };
        identities.upsert_identity(identity.clone()).await.unwrap();
        identities
            .add_device(DeviceNode {
                identity_id: identity.id,
                node_id: "device".into(),
                instance_name: None,
                created_at: 1,
                last_seen_at: 1,
                deleted_at: None,
            })
            .await
            .unwrap();

        let report = backfill_instance_grants_via(&identities, &grants, &[deleted_user], 20)
            .await
            .unwrap();
        assert_eq!(report.granted, 1);
        assert_eq!(
            identities.get_identity(identity.id).await.unwrap(),
            Some(identity.clone())
        );
        assert!(
            haruspex::identity::lookup::active_identity_for_device(&identities, "device")
                .await
                .unwrap()
                .is_none()
        );
        haruspex::identity::lifecycle::set_deleted_at(&identities, &identity, None)
            .await
            .unwrap();
        assert!(
            haruspex::identity::lookup::active_identity_for_device(&identities, "device")
                .await
                .unwrap()
                .is_some()
        );
        let stored = grants
            .grants_for(Subject::Identity {
                identity_id: identity.id,
            })
            .await
            .unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].role, HaruspexRole::Admin);
    }

    #[tokio::test]
    async fn deleted_account_requires_a_matching_deleted_identity_before_grants() {
        for existing in [false, true] {
            let pool = test_pool().await;
            let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
            let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool);
            let mut deleted_user = user("deleted-user", "admin");
            deleted_user.deleted_at = Some(10);
            if existing {
                identities
                    .upsert_identity(Identity {
                        id: haruspex_bridge::identity_id_for_existing_user(&deleted_user.id),
                        username: Some(deleted_user.username.clone()),
                        created_at: 1,
                        metadata: Some(serde_json::json!({"grimoire_user_id": deleted_user.id})),
                        deleted_at: None,
                    })
                    .await
                    .unwrap();
            }
            let users = [user("active-user", "viewer"), deleted_user];
            assert!(
                backfill_instance_grants_via(&identities, &grants, &users, 20)
                    .await
                    .is_err()
            );
            assert!(grants
                .grants_for(Subject::Identity {
                    identity_id: haruspex_bridge::identity_id_for_existing_user("active-user")
                })
                .await
                .unwrap()
                .is_empty());
        }
    }

    #[tokio::test]
    async fn unknown_role_rejects_the_whole_batch_before_creating_identities() {
        let pool = test_pool().await;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool);
        let users = [user("first", "viewer"), user("second", "unknown")];

        assert!(
            backfill_instance_grants_via(&identities, &grants, &users, 20)
                .await
                .is_err()
        );
        let id = haruspex_bridge::identity_id_for_existing_user("first");
        assert!(identities.get_identity(id).await.unwrap().is_none());
        assert!(grants
            .grants_for(Subject::Identity { identity_id: id })
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn failed_grant_batch_restores_existing_grants_and_inserts_none() {
        let pool = test_pool().await;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone());
        backfill_instance_grants_via(&identities, &grants, &[user("first", "viewer")], 10)
            .await
            .unwrap();
        let first = Subject::Identity {
            identity_id: haruspex_bridge::identity_id_for_existing_user("first"),
        };
        let before = grants.grants_for(first.clone()).await.unwrap();
        sqlx::query("CREATE TRIGGER reject_admin_grant BEFORE INSERT ON role_grantz WHEN NEW.role = 'admin' BEGIN SELECT RAISE(ABORT, 'rejected'); END")
            .execute(&pool).await.unwrap();

        let users = [user("first", "member"), user("second", "admin")];
        assert!(
            backfill_instance_grants_via(&identities, &grants, &users, 20)
                .await
                .is_err()
        );
        assert_eq!(grants.grants_for(first).await.unwrap(), before);
        assert!(grants
            .grants_for(Subject::Identity {
                identity_id: haruspex_bridge::identity_id_for_existing_user("second")
            })
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn backfills_one_instance_grant_per_live_user_root_maps_to_admin() {
        let pool = test_pool().await;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone());
        let groups: Arc<dyn GroupStore> =
            Arc::new(haruspex::group::sqlite::SqliteGroupStore::new(pool.clone()));

        let users = vec![
            user("root-user", "root"),
            user("admin-user", "admin"),
            user("member-user", "member"),
            user("viewer-user", "viewer"),
        ];

        let report = backfill_instance_grants_via(&identities, &grants, &users, 1000)
            .await
            .expect("backfill run");
        assert_eq!(report.examined, 4);
        assert_eq!(report.granted, 4);

        let evaluator = AclEvaluator::new(Arc::new(grants), groups);
        for (user_id, expected) in [
            ("root-user", HaruspexRole::Admin),
            ("admin-user", HaruspexRole::Admin),
            ("member-user", HaruspexRole::Member),
            ("viewer-user", HaruspexRole::Viewer),
        ] {
            let identity_id = haruspex_bridge::identity_id_for_existing_user(user_id);
            let role = evaluator
                .effective_role(identity_id, &Resource::instance(), &[], 1000, None)
                .await
                .expect("evaluate instance role");
            assert_eq!(
                role,
                Some(expected),
                "{user_id} should hold exactly {expected:?} via a stored grant, no resolver"
            );
        }
    }

    #[tokio::test]
    async fn rerunning_the_backfill_is_idempotent() {
        let pool = test_pool().await;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone());

        let users = vec![user("admin-user", "admin")];

        backfill_instance_grants_via(&identities, &grants, &users, 1000)
            .await
            .expect("first run");
        let second = backfill_instance_grants_via(&identities, &grants, &users, 2000)
            .await
            .expect("second run");
        assert_eq!(second.granted, 1);

        let identity_id = haruspex_bridge::identity_id_for_existing_user("admin-user");
        let existing = grants
            .grants_for(Subject::Identity { identity_id })
            .await
            .expect("fetch grants for identity");
        assert_eq!(
            existing.len(),
            1,
            "a rerun updates the existing grant in place rather than creating a second one"
        );
        assert_eq!(
            existing[0].granted_at, 2000,
            "the update carries the newer timestamp"
        );
    }

    #[tokio::test]
    async fn a_role_downgrade_is_reflected_on_rerun() {
        let pool = test_pool().await;
        let identities = haruspex::identity::sqlite::SqliteIdentityStore::new(pool.clone());
        let grants = haruspex::acl::sqlite::SqliteGrantStore::new(pool.clone());
        let groups: Arc<dyn GroupStore> =
            Arc::new(haruspex::group::sqlite::SqliteGroupStore::new(pool.clone()));

        backfill_instance_grants_via(&identities, &grants, &[user("demoted-user", "admin")], 1000)
            .await
            .expect("first run as admin");
        backfill_instance_grants_via(
            &identities,
            &grants,
            &[user("demoted-user", "viewer")],
            2000,
        )
        .await
        .expect("second run as viewer");

        let evaluator = AclEvaluator::new(Arc::new(grants), groups);
        let identity_id = haruspex_bridge::identity_id_for_existing_user("demoted-user");
        let role = evaluator
            .effective_role(identity_id, &Resource::instance(), &[], 2000, None)
            .await
            .expect("evaluate instance role");
        assert_eq!(role, Some(HaruspexRole::Viewer));
    }
}
