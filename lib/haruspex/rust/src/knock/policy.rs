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
        self.grants
            .grant(RoleGrant {
                subject: Subject::Identity { identity_id },
                resource: Resource::doc(resource_id),
                role,
                granted_by: self.granted_by.clone(),
                granted_at: knock.created_at,
                expires_at: None,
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
            KnockScope::Account { .. } => self.default_role == Role::Root,
            KnockScope::Resource { requested_role, .. } => {
                requested_role.unwrap_or(self.default_role) == Role::Root
            }
            KnockScope::Browse => false,
        };
        if grants_root {
            return Err(PolicyError::new(
                "root grants require an app-specific policy",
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
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::acl::sqlite::SqliteGrantStore;
    use crate::identity::sqlite::SqliteIdentityStore;
    use crate::knock::sqlite::SqliteKnockStore;
    use crate::knock::{KnockDirection, KnockStore};
    use crate::sqlite::test_pool;

    struct CountingPolicy<'a> {
        policy: GrantOnAcceptPolicy<'a>,
        calls: AtomicUsize,
    }

    #[async_trait]
    impl KnockPolicy for CountingPolicy<'_> {
        async fn on_accept(&self, knock: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.policy.on_accept(knock).await
        }
    }

    async fn policy_stores() -> (SqliteIdentityStore, SqliteGrantStore) {
        let pool = test_pool().await;
        (
            SqliteIdentityStore::new(pool.clone()),
            SqliteGrantStore::new(pool),
        )
    }

    fn knock(node_id: &str, scope: KnockScope) -> KnockRecord {
        KnockRecord {
            id: Uuid::new_v4(),
            node_id: node_id.to_string(),
            direction: KnockDirection::Inbound,
            scope,
            message: "let me in".to_string(),
            status: KnockStatus::Pending,
            created_at: 100,
            processed_at: None,
            processed_by: None,
            decisions: vec![],
            metadata: None,
        }
    }

    #[tokio::test]
    async fn root_grants_are_rejected_before_creating_an_identity() {
        let (identities, grants) = policy_stores().await;
        let default_root = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Root,
            granted_by: "admin-node".to_string(),
        };
        let requested_root = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        for (policy, record) in [
            (
                &default_root,
                knock(
                    "account-node",
                    KnockScope::Account {
                        requested_username: None,
                    },
                ),
            ),
            (
                &default_root,
                knock(
                    "default-node",
                    KnockScope::Resource {
                        resource_id: "canvas-1".to_string(),
                        requested_role: None,
                    },
                ),
            ),
            (
                &requested_root,
                knock(
                    "requested-node",
                    KnockScope::Resource {
                        resource_id: "canvas-2".to_string(),
                        requested_role: Some(Role::Root),
                    },
                ),
            ),
        ] {
            assert!(policy.on_accept(&record).await.is_err());
            assert!(identities
                .resolve_device(&record.node_id)
                .await
                .unwrap()
                .is_none());
        }
    }

    #[tokio::test]
    async fn account_scope_creates_identity_links_device_and_grants_instance_role() {
        let (identities, grants) = policy_stores().await;
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Member,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-a",
            KnockScope::Account {
                requested_username: Some("alice".to_string()),
            },
        );

        let outcome = policy.on_accept(&record).await.unwrap();

        assert_eq!(outcome.status, KnockStatus::Accepted);
        assert_eq!(outcome.granted_role, Some(Role::Member));
        let account = outcome.account.expect("account created");
        assert_eq!(account.username.as_deref(), Some("alice"));

        let device = identities.resolve_device("node-a").await.unwrap().unwrap();
        assert_eq!(device.identity_id, account.id);

        let instance_grants = grants.grants_on(Resource::instance()).await.unwrap();
        assert_eq!(instance_grants.len(), 1);
        assert_eq!(instance_grants[0].role, Role::Member);
        assert_eq!(
            instance_grants[0].subject,
            Subject::Identity {
                identity_id: account.id
            }
        );
    }

    #[tokio::test]
    async fn resource_scope_creates_an_anonymous_identity_on_first_knock() {
        let (identities, grants) = policy_stores().await;
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-b",
            KnockScope::Resource {
                resource_id: "canvas-1".to_string(),
                requested_role: Some(Role::Member),
            },
        );

        let outcome = policy.on_accept(&record).await.unwrap();

        assert_eq!(outcome.status, KnockStatus::Accepted);
        assert_eq!(outcome.granted_role, Some(Role::Member));
        assert_eq!(
            outcome.granted_resource_ids,
            Some(vec!["canvas-1".to_string()])
        );

        let device = identities.resolve_device("node-b").await.unwrap().unwrap();
        assert_eq!(device.instance_name, None);

        let doc_grants = grants.grants_on(Resource::doc("canvas-1")).await.unwrap();
        assert_eq!(doc_grants.len(), 1);
        assert_eq!(doc_grants[0].role, Role::Member);
    }

    #[tokio::test]
    async fn resource_scope_matches_canvas_grant_fixture_and_audits_selected_role() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/knock/k3-resource-grant.json"))
                .unwrap();
        let scope: KnockScope = serde_json::from_value(fixture["scope"].clone()).unwrap();
        let expected_resource_id = fixture["expected_resource_id"]
            .as_str()
            .unwrap()
            .to_string();
        let expected_role: Role = serde_json::from_value(fixture["expected_role"].clone()).unwrap();
        assert_eq!(
            serde_json::to_value(expected_role).unwrap(),
            fixture["expected_role"]
        );
        assert_eq!(
            scope,
            KnockScope::Resource {
                resource_id: expected_resource_id.clone(),
                requested_role: Some(expected_role),
            }
        );

        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        let knock_store = SqliteKnockStore::new(pool);
        let record = knock_store
            .create_knock(
                "canvas-requester",
                KnockDirection::Inbound,
                scope,
                "request canvas access".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "approver-node".to_string(),
        };

        let accepted =
            crate::knock::decision::accept(&knock_store, record.id, &policy, "approver-node")
                .await
                .unwrap();

        assert_eq!(accepted.status, KnockStatus::Accepted);
        assert_eq!(
            accepted.decisions.last().unwrap().granted_role.as_deref(),
            Some(expected_role.as_str())
        );
        let doc_grants = grants
            .grants_on(Resource::doc(expected_resource_id))
            .await
            .unwrap();
        assert_eq!(doc_grants.len(), 1);
        assert_eq!(doc_grants[0].role, expected_role);
    }

    #[tokio::test]
    async fn resource_scope_uses_approver_choice_for_grant_and_audit() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        let knock_store = SqliteKnockStore::new(pool);
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Member,
            granted_by: "approver".to_string(),
        };
        for (requested, approved, resource) in [
            (Role::Member, Role::Viewer, "canvas-viewer"),
            (Role::Viewer, Role::Member, "canvas-member"),
        ] {
            let record = knock_store
                .create_knock(
                    resource,
                    KnockDirection::Inbound,
                    KnockScope::Resource {
                        resource_id: resource.to_string(),
                        requested_role: Some(requested),
                    },
                    String::new(),
                    100,
                    None,
                )
                .await
                .unwrap();
            let selected = policy
                .for_approved_resource_role(record.id, approved)
                .unwrap();
            let accepted =
                crate::knock::decision::accept(&knock_store, record.id, &selected, "approver")
                    .await
                    .unwrap();
            assert_eq!(
                accepted.decisions.last().unwrap().granted_role.as_deref(),
                Some(approved.as_str())
            );
            let saved = grants.grants_on(Resource::doc(resource)).await.unwrap();
            assert_eq!(saved.len(), 1);
            assert_eq!(saved[0].role, approved);
        }
    }

    #[tokio::test]
    async fn approved_resource_role_rejects_admin_and_other_scopes_before_effects() {
        let (identities, grants) = policy_stores().await;
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "approver".to_string(),
        };
        let knock_id = Uuid::new_v4();
        assert!(policy
            .for_approved_resource_role(knock_id, Role::Admin)
            .is_err());
        assert!(policy
            .for_approved_resource_role(knock_id, Role::Root)
            .is_err());
        let selected = policy
            .for_approved_resource_role(knock_id, Role::Viewer)
            .unwrap();
        let other_resource = knock(
            "wrong-scope",
            KnockScope::Resource {
                resource_id: "other-canvas".to_string(),
                requested_role: Some(Role::Member),
            },
        );
        assert!(selected.on_accept(&other_resource).await.is_err());
        let record = knock(
            "wrong-scope",
            KnockScope::Account {
                requested_username: Some("alice".to_string()),
            },
        );
        let record = KnockRecord {
            id: knock_id,
            ..record
        };
        assert!(selected.on_accept(&record).await.is_err());
        assert!(identities
            .resolve_device("wrong-scope")
            .await
            .unwrap()
            .is_none());
        assert!(grants
            .grants_on(Resource::instance())
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn declining_resource_scope_does_not_invoke_accept_policy_or_grant() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/knock/k3-resource-grant.json"))
                .unwrap();
        let scope: KnockScope = serde_json::from_value(fixture["scope"].clone()).unwrap();
        let resource_id = fixture["expected_resource_id"]
            .as_str()
            .unwrap()
            .to_string();

        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        let knock_store = SqliteKnockStore::new(pool);
        let record = knock_store
            .create_knock(
                "canvas-declined-requester",
                KnockDirection::Inbound,
                scope,
                "request canvas access".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let policy = CountingPolicy {
            policy: GrantOnAcceptPolicy {
                identities: &identities,
                grants: &grants,
                default_role: Role::Viewer,
                granted_by: "approver-node".to_string(),
            },
            calls: AtomicUsize::new(0),
        };

        let denied = crate::knock::decision::reject(&knock_store, record.id, "approver-node")
            .await
            .unwrap();

        assert_eq!(denied.status, KnockStatus::Denied);
        assert_eq!(denied.decisions.last().unwrap().granted_role, None);
        assert_eq!(policy.calls.load(Ordering::SeqCst), 0);
        assert!(grants
            .grants_on(Resource::doc(resource_id.clone()))
            .await
            .unwrap()
            .is_empty());
        assert!(identities
            .resolve_device("canvas-declined-requester")
            .await
            .unwrap()
            .is_none());

        assert!(matches!(
            crate::knock::decision::accept(&knock_store, record.id, &policy, "other-approver")
                .await,
            Err(crate::knock::decision::KnockProcessingError::AlreadyProcessed)
        ));
        assert_eq!(policy.calls.load(Ordering::SeqCst), 0);
        assert!(grants
            .grants_on(Resource::doc(resource_id))
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn resource_scope_viewer_request_is_not_elevated_by_default() {
        let (identities, grants) = policy_stores().await;
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Member,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-viewer",
            KnockScope::Resource {
                resource_id: "canvas-viewer".to_string(),
                requested_role: Some(Role::Viewer),
            },
        );

        let outcome = policy.on_accept(&record).await.unwrap();

        assert_eq!(outcome.granted_role, Some(Role::Viewer));
        let doc_grants = grants
            .grants_on(Resource::doc("canvas-viewer"))
            .await
            .unwrap();
        assert_eq!(doc_grants.len(), 1);
        assert_eq!(doc_grants[0].role, Role::Viewer);
    }

    #[tokio::test]
    async fn resource_scope_falls_back_to_the_default_role_when_none_requested() {
        let (identities, grants) = policy_stores().await;
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-c",
            KnockScope::Resource {
                resource_id: "canvas-1".to_string(),
                requested_role: None,
            },
        );

        let outcome = policy.on_accept(&record).await.unwrap();

        assert_eq!(outcome.granted_role, Some(Role::Viewer));
    }

    #[tokio::test]
    async fn resource_scope_reuses_an_already_registered_identity() {
        let (identities, grants) = policy_stores().await;
        let existing = identities
            .upsert_identity(Identity {
                id: Uuid::new_v4(),
                username: Some("bob".to_string()),
                created_at: 50,
                metadata: None,
                deleted_at: None,
            })
            .await
            .unwrap();
        identities
            .add_device(DeviceNode {
                identity_id: existing.id,
                node_id: "node-d".to_string(),
                instance_name: None,
                created_at: 50,
                last_seen_at: 50,
                deleted_at: None,
            })
            .await
            .unwrap();

        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-d",
            KnockScope::Resource {
                resource_id: "canvas-1".to_string(),
                requested_role: Some(Role::Admin),
            },
        );

        let outcome = policy.on_accept(&record).await.unwrap();

        let doc_grants = grants.grants_on(Resource::doc("canvas-1")).await.unwrap();
        assert_eq!(doc_grants.len(), 1);
        assert_eq!(outcome.granted_role, Some(Role::Admin));
        assert_eq!(doc_grants[0].role, Role::Admin);
        assert_eq!(
            doc_grants[0].subject,
            Subject::Identity {
                identity_id: existing.id
            }
        );
    }

    #[tokio::test]
    async fn resource_scope_surfaces_device_lookup_failure_without_writes() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        sqlx::query("DROP TABLE device_nodez")
            .execute(&pool)
            .await
            .unwrap();

        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-lookup-failure",
            KnockScope::Resource {
                resource_id: "canvas-lookup-failure".to_string(),
                requested_role: None,
            },
        );

        let error = policy.on_accept(&record).await.unwrap_err();

        assert!(error.message.starts_with("failed to resolve device:"));
        assert!(error.message.contains("no such table"));
        let identity_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identityz")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(identity_count, 0);
        let doc_grants = grants
            .grants_on(Resource::doc("canvas-lookup-failure"))
            .await
            .unwrap();
        assert!(doc_grants.is_empty());
    }

    #[tokio::test]
    async fn resource_scope_surfaces_device_link_failure_after_identity_creation() {
        let pool = test_pool().await;
        let identities = SqliteIdentityStore::new(pool.clone());
        let grants = SqliteGrantStore::new(pool.clone());
        sqlx::query(
            "CREATE TRIGGER fail_device_link BEFORE INSERT ON device_nodez
             BEGIN
                 SELECT RAISE(ABORT, 'forced device-link failure');
             END",
        )
        .execute(&pool)
        .await
        .unwrap();

        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        let record = knock(
            "node-link-failure",
            KnockScope::Resource {
                resource_id: "canvas-link-failure".to_string(),
                requested_role: None,
            },
        );

        let error = policy.on_accept(&record).await.unwrap_err();

        assert!(error.message.starts_with("failed to link device:"));
        assert!(error.message.contains("forced device-link failure"));
        let identity_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM identityz")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(identity_count, 1);
        let doc_grants = grants
            .grants_on(Resource::doc("canvas-link-failure"))
            .await
            .unwrap();
        assert!(doc_grants.is_empty());
    }

    #[tokio::test]
    async fn browse_scope_is_accepted_with_no_stored_grant() {
        let (identities, grants) = policy_stores().await;
        let policy = GrantOnAcceptPolicy {
            identities: &identities,
            grants: &grants,
            default_role: Role::Viewer,
            granted_by: "admin-node".to_string(),
        };
        let record = knock("node-e", KnockScope::Browse);

        let outcome = policy.on_accept(&record).await.unwrap();

        assert_eq!(outcome.status, KnockStatus::Accepted);
        assert_eq!(outcome.granted_role, None);
        assert_eq!(outcome.granted_resource_ids, None);
        // no identity should have been created for a bare browse knock.
        assert!(identities.resolve_device("node-e").await.unwrap().is_none());
    }
}
