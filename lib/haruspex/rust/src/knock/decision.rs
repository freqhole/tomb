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
    let outcome = policy.on_accept(&record).await?;
    if outcome.status != KnockStatus::Accepted {
        return Err(KnockProcessingError::NotAccepted);
    }
    record_decision(store, id, actor, KnockStatus::Accepted).await
}

/// reject a pending knock without applying an acceptance policy.
pub async fn reject(
    store: &dyn KnockStore,
    id: Uuid,
    actor: &str,
) -> Result<KnockRecord, KnockProcessingError> {
    pending(store, id).await?;
    record_decision(store, id, actor, KnockStatus::Denied).await
}

async fn record_decision(
    store: &dyn KnockStore,
    id: Uuid,
    actor: &str,
    status: KnockStatus,
) -> Result<KnockRecord, KnockProcessingError> {
    Ok(store
        .record_decision(
            id,
            KnockDecision {
                by_node_id: actor.to_string(),
                outcome: status,
                granted_role: None,
                at: OffsetDateTime::now_utc().unix_timestamp(),
            },
        )
        .await?)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;

    use super::*;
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
}
