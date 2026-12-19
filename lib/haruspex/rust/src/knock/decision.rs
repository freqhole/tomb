//! processing pending knocks with an app-supplied acceptance policy.

use time::OffsetDateTime;
use uuid::Uuid;

use super::{KnockDecision, KnockPolicy, KnockRecord, KnockStatus, KnockStore, PolicyError};
use crate::error::StoreError;

#[derive(Debug, thiserror::Error)]
pub enum KnockProcessingError {
    #[error("knock not found")]
    NotFound,
    #[error("knock already processed")]
    AlreadyProcessed,
    #[error("knock policy did not accept the request")]
    NotAccepted,
    #[error(transparent)]
    Policy(#[from] PolicyError),
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(
        "accept policy failed and the decision claim could not be released: policy: {policy}; release: {release}"
    )]
    ReleaseFailed { policy: String, release: String },
}

/// load a pending knock before applying host-specific admission checks.
pub async fn pending(
    store: &dyn KnockStore,
    id: Uuid,
) -> Result<KnockRecord, KnockProcessingError> {
    let record = store
        .get_knock(id)
        .await?
        .ok_or(KnockProcessingError::NotFound)?;
    if record.status != KnockStatus::Pending {
        return Err(KnockProcessingError::AlreadyProcessed);
    }
    Ok(record)
}

/// apply the policy before recording acceptance, leaving failures retryable.
///
/// policy effects and the decision are not atomic across independent stores.
pub async fn accept(
    store: &dyn KnockStore,
    id: Uuid,
    policy: &dyn KnockPolicy,
    actor: &str,
) -> Result<KnockRecord, KnockProcessingError> {
    let record = pending(store, id).await?;
    let claim = KnockDecision {
        by_node_id: actor.to_string(),
        outcome: KnockStatus::Accepted,
        granted_role: None,
        at: OffsetDateTime::now_utc().unix_timestamp(),
    };
    if !store.claim_decision(id, claim.clone()).await? {
        return Err(KnockProcessingError::AlreadyProcessed);
    }
    let outcome = match policy.on_accept(&record).await {
        Ok(outcome) => outcome,
        Err(error) => {
            if let Err(release_error) = store.release_decision(id, &claim).await {
                return Err(KnockProcessingError::ReleaseFailed {
                    policy: error.to_string(),
                    release: release_error.to_string(),
                });
            }
            return Err(KnockProcessingError::Policy(error));
        }
    };
    if outcome.status != KnockStatus::Accepted {
        if let Err(release_error) = store.release_decision(id, &claim).await {
            return Err(KnockProcessingError::ReleaseFailed {
                policy: "knock policy did not accept the request".to_string(),
                release: release_error.to_string(),
            });
        }
        return Err(KnockProcessingError::NotAccepted);
    }
    let granted_role = outcome.granted_role.map(|role| role.as_str().to_string());
    store
        .complete_decision(id, &claim, granted_role)
        .await
        .map_err(Into::into)
}

/// reject a pending knock without applying an acceptance policy.
pub async fn reject(
    store: &dyn KnockStore,
    id: Uuid,
    actor: &str,
) -> Result<KnockRecord, KnockProcessingError> {
    pending(store, id).await?;
    let claim = KnockDecision {
        by_node_id: actor.to_string(),
        outcome: KnockStatus::Denied,
        granted_role: None,
        at: OffsetDateTime::now_utc().unix_timestamp(),
    };
    if !store.claim_decision(id, claim.clone()).await? {
        return Err(KnockProcessingError::AlreadyProcessed);
    }
    store
        .complete_decision(id, &claim, None)
        .await
        .map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;

    use super::*;
    use crate::acl::Role;
    use crate::knock::sqlite::SqliteKnockStore;
    use crate::knock::{KnockDirection, KnockOutcome, KnockScope};

    struct TestPolicy {
        calls: AtomicUsize,
        fail: bool,
    }

    #[async_trait]
    impl KnockPolicy for TestPolicy {
        async fn on_accept(&self, _: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                return Err(PolicyError::new("account conflict"));
            }
            Ok(KnockOutcome {
                status: KnockStatus::Accepted,
                granted_role: None,
                granted_resource_ids: None,
                account: None,
            })
        }
    }

    async fn store_and_knock() -> (SqliteKnockStore, KnockRecord) {
        let store = SqliteKnockStore::new(crate::sqlite::test_pool().await);
        let record = store
            .create_knock(
                "peer",
                KnockDirection::Inbound,
                KnockScope::Account {
                    requested_username: Some("alice".into()),
                },
                String::new(),
                1,
                None,
            )
            .await
            .unwrap();
        (store, record)
    }

    #[tokio::test]
    async fn policy_failure_leaves_knock_pending_for_retry() {
        let (store, record) = store_and_knock().await;
        let failing = TestPolicy {
            calls: AtomicUsize::new(0),
            fail: true,
        };
        assert!(matches!(
            accept(&store, record.id, &failing, "admin").await,
            Err(KnockProcessingError::Policy(_))
        ));
        let still_pending = pending(&store, record.id).await.unwrap();
        assert!(still_pending.decisions.is_empty());

        let policy = TestPolicy {
            calls: AtomicUsize::new(0),
            fail: false,
        };
        let accepted = accept(&store, record.id, &policy, "admin").await.unwrap();
        assert_eq!(accepted.status, KnockStatus::Accepted);
        assert_eq!(accepted.decisions.len(), 1);
        assert_eq!(accepted.decisions[0].by_node_id, "admin");
        assert!(matches!(
            accept(&store, record.id, &policy, "admin").await,
            Err(KnockProcessingError::AlreadyProcessed)
        ));
        assert_eq!(policy.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn rejection_requires_pending_and_records_actor() {
        let (store, record) = store_and_knock().await;
        assert!(matches!(
            reject(&store, Uuid::new_v4(), "admin").await,
            Err(KnockProcessingError::NotFound)
        ));
        let denied = reject(&store, record.id, "admin").await.unwrap();
        assert_eq!(denied.status, KnockStatus::Denied);
        assert_eq!(denied.decisions.len(), 1);
        assert_eq!(denied.decisions[0].by_node_id, "admin");
        assert!(matches!(
            reject(&store, record.id, "admin").await,
            Err(KnockProcessingError::AlreadyProcessed)
        ));
    }

    struct ChosenRolePolicy;

    #[async_trait]
    impl KnockPolicy for ChosenRolePolicy {
        async fn on_accept(&self, _: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
            Ok(KnockOutcome {
                status: KnockStatus::Accepted,
                granted_role: Some(Role::Admin),
                granted_resource_ids: None,
                account: None,
            })
        }
    }

    #[tokio::test]
    async fn accept_audits_the_chosen_role_and_decline_has_no_reason() {
        let (store, record) = store_and_knock().await;
        let accepted = accept(&store, record.id, &ChosenRolePolicy, "admin")
            .await
            .unwrap();
        assert_eq!(accepted.decisions.len(), 1);
        assert_eq!(accepted.decisions[0].granted_role.as_deref(), Some("admin"));
        assert_eq!(accepted.decisions[0].by_node_id, "admin");

        let (store, record) = store_and_knock().await;
        let denied = reject(&store, record.id, "admin").await.unwrap();
        let serialized = serde_json::to_string(&denied.decisions[0]).unwrap();
        assert!(!serialized.contains("reason"));
        assert!(!serialized.contains("actor"));
    }
}
