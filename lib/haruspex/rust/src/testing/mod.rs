//! shared world types and in-process fixtures for consumer test suites.
//!
//! [`open_in_memory`] applies the migrations to one pool that store fixtures can share.
//! the peer module adds deterministic time, transport and scenario execution.

#[cfg(any(test, feature = "test-utils"))]
mod evaluator_fixture;
#[cfg(any(test, feature = "test-utils"))]
mod fake_challenge_store;
#[cfg(any(test, feature = "test-utils"))]
mod knock_pair;

#[cfg(feature = "test-utils")]
pub mod peer;
#[cfg(feature = "test-utils")]
mod serve_bridge;
#[cfg(feature = "test-utils")]
pub use serve_bridge::serve_bridge;

#[cfg(test)]
pub(crate) mod conformance;
#[cfg(test)]
mod memory_friend_store;

#[cfg(feature = "world")]
pub mod world;

#[cfg(any(test, feature = "test-utils"))]
pub use evaluator_fixture::{evaluator_fixture, EvaluatorFixture};
#[cfg(any(test, feature = "test-utils"))]
pub use fake_challenge_store::{fake_challenge_store, FakeChallengeStore};
#[cfg(any(test, feature = "test-utils"))]
pub use knock_pair::{knock_pair, KnockExchangeError, KnockPair, KnockPeer};

#[cfg(any(test, feature = "test-utils"))]
use sqlx::SqlitePool;

#[cfg(any(test, feature = "test-utils"))]
use crate::acl::sqlite::SqliteGrantStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::credential::sqlite::SqliteCredentialStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::friend::sqlite::SqliteFriendStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::group::sqlite::SqliteGroupStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::identity::sqlite::SqliteIdentityStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::invite::sqlite::SqliteInviteStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::knock::sqlite::SqliteKnockStore;
#[cfg(any(test, feature = "test-utils"))]
use crate::profile::sqlite::SqlitePeerDirectory;

#[cfg(any(test, feature = "test-utils"))]
/// an in-memory sqlite pool with haruspex's full migration set applied -
/// the base every constructor in this module builds on. each call opens a
/// fresh, independent database (`sqlite::memory:` pools are never shared
/// across connections spawned from different `SqlitePool`s - clone the
/// returned pool, don't call this twice, to share one db across stores).
pub async fn open_in_memory() -> SqlitePool {
    let pool = SqlitePool::connect("sqlite::memory:")
        .await
        .expect("open in-memory sqlite pool");
    crate::sqlite::migrate(&pool)
        .await
        .expect("run haruspex migrations");
    pool
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteIdentityStore` over `pool`.
pub fn identity_store(pool: &SqlitePool) -> SqliteIdentityStore {
    SqliteIdentityStore::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqlitePeerDirectory` over `pool`.
pub fn peer_directory(pool: &SqlitePool) -> SqlitePeerDirectory {
    SqlitePeerDirectory::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteFriendStore` over `pool`.
pub fn friend_store(pool: &SqlitePool) -> SqliteFriendStore {
    SqliteFriendStore::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteKnockStore` over `pool`. see [`knock_pair`] for a ready-wired
/// pair of these simulating a two-peer knock exchange.
pub fn knock_store(pool: &SqlitePool) -> SqliteKnockStore {
    SqliteKnockStore::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteGrantStore` over `pool`. see [`evaluator_fixture`] for a
/// ready-seeded `AclEvaluator` built on top of this + [`group_store`].
pub fn grant_store(pool: &SqlitePool) -> SqliteGrantStore {
    SqliteGrantStore::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteGroupStore` over `pool`.
pub fn group_store(pool: &SqlitePool) -> SqliteGroupStore {
    SqliteGroupStore::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteCredentialStore` over `pool`.
pub fn credential_store(pool: &SqlitePool) -> SqliteCredentialStore {
    SqliteCredentialStore::new(pool.clone())
}

#[cfg(any(test, feature = "test-utils"))]
/// a `SqliteInviteStore` over `pool`.
pub fn invite_store(pool: &SqlitePool) -> SqliteInviteStore {
    SqliteInviteStore::new(pool.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn open_in_memory_applies_migrations() {
        let pool = open_in_memory().await;
        // a query against a migrated-in table succeeds - proof the
        // migration set actually ran, not just that the pool opened.
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM identityz")
            .fetch_one(&pool)
            .await
            .expect("identityz table should exist after migration");
    }

    #[tokio::test]
    async fn store_constructors_share_one_pool() {
        let pool = open_in_memory().await;
        let identities = identity_store(&pool);
        let grants = grant_store(&pool);
        let groups = group_store(&pool);

        // exercised together against the SAME db - this is the whole point
        // of taking `&SqlitePool` rather than opening a fresh pool per call.
        use crate::acl::GrantStore;
        use crate::acl::Role;
        use crate::acl::{Resource, RoleGrant, Subject};
        use crate::group::GroupStore;
        use crate::identity::Identity;
        use crate::identity::IdentityStore;
        use uuid::Uuid;

        let identity = Identity {
            id: Uuid::new_v4(),
            username: None,
            created_at: 100,
            metadata: None,
            deleted_at: None,
        };
        identities.upsert_identity(identity.clone()).await.unwrap();
        grants
            .grant(RoleGrant {
                subject: Subject::Identity {
                    identity_id: identity.id,
                },
                resource: Resource::instance(),
                role: Role::Admin,
                granted_by: "test".to_string(),
                granted_at: 100,
                expires_at: None,
                removed_at: None,
            })
            .await
            .unwrap();
        assert!(groups.list_groups().await.unwrap().is_empty());
    }
}
