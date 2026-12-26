use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use async_trait::async_trait;

use crate::record::{ExtRegistry, RecordLimits};
use crate::social::{
    OpaqueSocialRecord, RecordId, SocialDelta, SocialScope, SocialSnapshot, SocialStore,
    SocialStoreError, SocialTransaction,
};

use super::{InboxStore, InboxStoreError, SocialInboxStore};

struct FailingStore {
    attempts: Arc<AtomicUsize>,
    rollbacks: Arc<AtomicUsize>,
}

struct FailingTransaction {
    rollbacks: Arc<AtomicUsize>,
}

#[async_trait]
impl SocialStore for FailingStore {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
        self.attempts.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(FailingTransaction {
            rollbacks: self.rollbacks.clone(),
        }))
    }
}

#[async_trait]
impl SocialTransaction for FailingTransaction {
    async fn load(&mut self, _: &SocialScope) -> Result<SocialSnapshot, SocialStoreError> {
        unreachable!()
    }

    async fn load_opaque(
        &mut self,
        _: &str,
        id: &RecordId,
        _: RecordLimits,
    ) -> Result<Option<OpaqueSocialRecord>, SocialStoreError> {
        Err(SocialStoreError::Conflict {
            record_id: id.as_str().to_owned(),
        })
    }

    async fn list_opaque(
        &mut self,
        _: &str,
        _: RecordLimits,
    ) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError> {
        unreachable!()
    }

    async fn compare_exchange_opaque(
        &mut self,
        _: &str,
        _: &RecordId,
        _: Option<u64>,
        _: OpaqueSocialRecord,
        _: RecordLimits,
    ) -> Result<(), SocialStoreError> {
        unreachable!()
    }

    async fn apply(&mut self, _: SocialDelta) -> Result<(), SocialStoreError> {
        unreachable!()
    }

    async fn commit(self: Box<Self>) -> Result<(), SocialStoreError> {
        unreachable!()
    }

    async fn rollback(self: Box<Self>) {}

    async fn rollback_checked(self: Box<Self>) -> Result<(), SocialStoreError> {
        self.rollbacks.fetch_add(1, Ordering::SeqCst);
        Err(SocialStoreError::Unavailable {
            operation: "injected rollback failure".into(),
        })
    }
}

#[tokio::test]
async fn rollback_failure_is_not_retried() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let rollbacks = Arc::new(AtomicUsize::new(0));
    let store = SocialInboxStore::new(
        Arc::new(FailingStore {
            attempts: attempts.clone(),
            rollbacks: rollbacks.clone(),
        }),
        RecordLimits::default(),
        ExtRegistry::standard(),
        RecordLimits::new(160_000, 20),
    );
    assert_eq!(store.get("item").await, Err(InboxStoreError::Unavailable));
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert_eq!(rollbacks.load(Ordering::SeqCst), 1);
}
