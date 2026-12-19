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
    #[error("knock policy did not accept; effects may have occurred and the claim remains held")]
    NotAccepted,
    #[error("accept policy failed; effects may have occurred and the claim remains held: {0}")]
    Policy(#[from] PolicyError),
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("decision claim may have committed; the knock may be held: {0}")]
    ClaimUncertain(#[source] StoreError),
    #[error("effect start may have committed; the callback was not invoked: {0}")]
    StartUncertain(#[source] StoreError),
    #[error("decision finalization may have committed; the claim remains held: {0}")]
    FinalizationUncertain(#[source] StoreError),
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

/// claim an inbound knock, start its one-shot effect, then record acceptance.
///
/// an effect failure leaves the claim held because its effects may have begun.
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
    let claim_id = store
        .claim_decision(id, claim.clone())
        .await
        .map_err(|error| {
            if matches!(&error, StoreError::Database(_)) {
                KnockProcessingError::ClaimUncertain(error)
            } else {
                KnockProcessingError::Store(error)
            }
        })?;
    let Some(claim_id) = claim_id else {
        return Err(KnockProcessingError::AlreadyProcessed);
    };
    match store.start_accept_effect(id, claim_id).await {
        Ok(true) => {}
        Ok(false) => return Err(KnockProcessingError::AlreadyProcessed),
        Err(error) => {
            return Err(if matches!(&error, StoreError::Database(_)) {
                KnockProcessingError::StartUncertain(error)
            } else {
                KnockProcessingError::Store(error)
            });
        }
    }
    let outcome = match policy.on_accept(&record).await {
        Ok(outcome) => outcome,
        Err(error) => return Err(KnockProcessingError::Policy(error)),
    };
    if outcome.status != KnockStatus::Accepted {
        return Err(KnockProcessingError::NotAccepted);
    }
    let granted_role = outcome.granted_role.map(|role| role.as_str().to_string());
    store
        .complete_decision(id, claim_id, granted_role)
        .await
        .map_err(|error| {
            if matches!(&error, StoreError::Database(_)) {
                KnockProcessingError::FinalizationUncertain(error)
            } else {
                KnockProcessingError::Store(error)
            }
        })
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
    store
        .reject_decision(id, claim)
        .await
        .map_err(|error| {
            if matches!(&error, StoreError::Database(_)) {
                KnockProcessingError::FinalizationUncertain(error)
            } else {
                KnockProcessingError::Store(error)
            }
        })?
        .ok_or(KnockProcessingError::AlreadyProcessed)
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
    async fn policy_failure_keeps_the_claim_held_without_replaying_the_callback() {
        let (store, record) = store_and_knock().await;
        let failing = TestPolicy {
            calls: AtomicUsize::new(0),
            fail: true,
        };
        assert!(matches!(
            accept(&store, record.id, &failing, "admin").await,
            Err(KnockProcessingError::Policy(_))
        ));
        assert_eq!(failing.calls.load(Ordering::SeqCst), 1);
        let still_pending = pending(&store, record.id).await.unwrap();
        assert!(still_pending.decisions.is_empty());

        let policy = TestPolicy {
            calls: AtomicUsize::new(0),
            fail: false,
        };
        let restarted = SqliteKnockStore::new(store.pool.clone());
        assert!(matches!(
            accept(&restarted, record.id, &policy, "admin").await,
            Err(KnockProcessingError::Store(
                StoreError::KnockDecisionUnavailable
            ))
        ));
        assert_eq!(policy.calls.load(Ordering::SeqCst), 0);
    }

    struct DecliningPolicy {
        calls: AtomicUsize,
    }

    #[async_trait]
    impl KnockPolicy for DecliningPolicy {
        async fn on_accept(&self, _: &KnockRecord) -> Result<KnockOutcome, PolicyError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(KnockOutcome {
                status: KnockStatus::Denied,
                granted_role: None,
                granted_resource_ids: None,
                account: None,
            })
        }
    }

    #[tokio::test]
    async fn nonaccepted_policy_outcome_keeps_the_claim_held() {
        let (store, record) = store_and_knock().await;
        let policy = DecliningPolicy {
            calls: AtomicUsize::new(0),
        };
        let error = accept(&store, record.id, &policy, "admin")
            .await
            .unwrap_err();
        assert!(matches!(error, KnockProcessingError::NotAccepted));
        assert!(error.to_string().contains("effects may have occurred"));
        assert_eq!(policy.calls.load(Ordering::SeqCst), 1);
        assert!(matches!(
            accept(&store, record.id, &policy, "admin").await,
            Err(KnockProcessingError::Store(
                StoreError::KnockDecisionUnavailable
            ))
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
