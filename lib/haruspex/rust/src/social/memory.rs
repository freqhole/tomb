//! optimistic in-memory implementation of the non-claim social store port.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use super::contract::{
    apply_tombstone, rate_windows_map, snapshot_from, upsert, DeltaOperation, RecordMap,
    SocialDelta, SocialScope, SocialSnapshot, SocialStore, SocialStoreError, SocialTransaction,
};
use super::RateWindow;

#[derive(Clone)]
pub struct MemorySocialStore {
    owner: crate::identity::PeerKey,
    inner: Arc<Mutex<MemoryState>>,
}

#[derive(Clone, Default)]
struct MemoryState {
    version: u64,
    records: RecordMap,
    rate_windows: BTreeMap<String, RateWindow>,
}

impl MemorySocialStore {
    pub fn new(owner: crate::identity::PeerKey) -> Result<Self, SocialStoreError> {
        owner
            .canonical_text()
            .map_err(|_| SocialStoreError::InvalidScope {
                reason: "memory store owner must be a valid peer key".to_owned(),
            })?;
        Ok(Self {
            owner,
            inner: Arc::new(Mutex::new(MemoryState::default())),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, MemoryState>, SocialStoreError> {
        self.inner
            .lock()
            .map_err(|_| SocialStoreError::Unavailable {
                operation: "memory store lock".to_owned(),
            })
    }
}

#[async_trait]
impl SocialStore for MemorySocialStore {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
        let state = self.lock()?.clone();
        Ok(Box::new(MemoryTransaction {
            store: self.inner.clone(),
            owner: self.owner.clone(),
            base_version: state.version,
            records: state.records,
            rate_windows: state.rate_windows,
            dirty: false,
        }))
    }
}

struct MemoryTransaction {
    store: Arc<Mutex<MemoryState>>,
    owner: crate::identity::PeerKey,
    base_version: u64,
    records: RecordMap,
    rate_windows: BTreeMap<String, RateWindow>,
    dirty: bool,
}

#[async_trait]
impl SocialTransaction for MemoryTransaction {
    async fn load(&mut self, scope: &SocialScope) -> Result<SocialSnapshot, SocialStoreError> {
        scope
            .validate()
            .map_err(|reason| SocialStoreError::InvalidScope {
                reason: reason.to_owned(),
            })?;
        if scope.local_peer != self.owner {
            return Err(SocialStoreError::InvalidScope {
                reason: "scope local_peer does not match the store owner".to_owned(),
            });
        }
        Ok(snapshot_from(
            self.owner.clone(),
            &self.records,
            &self.rate_windows,
            scope,
        ))
    }

    async fn apply(&mut self, delta: SocialDelta) -> Result<(), SocialStoreError> {
        if delta.claim.is_some() {
            return Err(SocialStoreError::Unavailable {
                operation: "first-wins claim application is not implemented".to_owned(),
            });
        }

        let mut records = self.records.clone();
        let mut rate_windows = self.rate_windows.clone();
        let mut dirty = self.dirty;
        for operation in delta.operations {
            match operation {
                DeltaOperation::Upsert { record } => {
                    dirty |= upsert(&mut records, record)?;
                }
                DeltaOperation::Tombstone {
                    record_kind,
                    id,
                    expected_rev,
                    deleted_at,
                } => {
                    dirty |=
                        apply_tombstone(&mut records, record_kind, id, expected_rev, deleted_at)?;
                }
            }
        }

        let windows = rate_windows_map(delta.rate_windows)?;
        for (peer, window) in windows {
            if rate_windows.get(&peer) != Some(&window) {
                rate_windows.insert(peer, window);
                dirty = true;
            }
        }
        self.records = records;
        self.rate_windows = rate_windows;
        self.dirty = dirty;
        Ok(())
    }

    async fn commit(self: Box<Self>) -> Result<(), SocialStoreError> {
        if !self.dirty {
            return Ok(());
        }
        let mut state = self
            .store
            .lock()
            .map_err(|_| SocialStoreError::Unavailable {
                operation: "memory store lock".to_owned(),
            })?;
        if state.version != self.base_version {
            return Err(SocialStoreError::Conflict {
                record_id: "transaction".to_owned(),
            });
        }
        let next_version =
            state
                .version
                .checked_add(1)
                .ok_or_else(|| SocialStoreError::Unavailable {
                    operation: "memory store version exhausted".to_owned(),
                })?;
        state.records = self.records;
        state.rate_windows = self.rate_windows;
        state.version = next_version;
        Ok(())
    }

    async fn rollback(self: Box<Self>) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::PeerKey;
    use crate::record::Envelope;
    use crate::social::{
        DeltaOperation, EffectReport, FriendRequestStatus, OutboundRequest, OutboundRequestBody,
        RecordId, RequestMode, SocialPolicy, SocialRecord, SocialRecordKind, UnixMillis,
        MAX_UNIX_MILLIS,
    };
    use serde_json::json;

    fn peer(seed: &str) -> PeerKey {
        let byte = seed.as_bytes()[0];
        PeerKey::parse(&format!("ed25519-v1:{}", format!("{byte:02x}").repeat(32))).unwrap()
    }

    fn scope(local_peer: PeerKey, peers: Vec<PeerKey>) -> SocialScope {
        SocialScope {
            local_peer,
            peers,
            record_kinds: vec![SocialRecordKind::OutboundRequest],
            group_ids: vec![],
        }
    }

    fn outbound(id: &str, peer: PeerKey, rev: u64) -> OutboundRequest {
        let mut envelope = Envelope::new(id, 10).unwrap();
        envelope.rev = rev;
        crate::record::Enveloped::new(
            envelope,
            OutboundRequestBody::new(
                peer,
                UnixMillis::new(10).unwrap(),
                None,
                FriendRequestStatus::Pending,
            ),
        )
        .unwrap()
    }

    async fn apply(
        store: &MemorySocialStore,
        record: SocialRecord,
    ) -> Result<(), SocialStoreError> {
        let mut transaction = store.begin().await?;
        transaction
            .apply(SocialDelta {
                operations: vec![DeltaOperation::Upsert { record }],
                ..SocialDelta::default()
            })
            .await?;
        transaction.commit().await
    }

    #[tokio::test]
    async fn snapshots_echo_local_peer_filter_records_and_supply_default_policy() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let local = peer("l");
        let first = peer("a");
        let second = peer("b");
        apply(
            &store,
            SocialRecord::OutboundRequest(outbound("a", first.clone(), 0)),
        )
        .await
        .unwrap();
        apply(
            &store,
            SocialRecord::OutboundRequest(outbound("b", second, 0)),
        )
        .await
        .unwrap();

        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&scope(local.clone(), vec![first]))
            .await
            .unwrap();
        assert_eq!(snapshot.local_peer, local);
        assert_eq!(snapshot.outbound_requests.len(), 1);
        assert_eq!(snapshot.outbound_requests[0].envelope.id, "a");
        assert_eq!(snapshot.policy, SocialPolicy::default());
        assert!(snapshot.group_memberships.is_none());
    }

    #[tokio::test]
    async fn rejects_a_snapshot_scope_for_a_different_owner() {
        let owner = peer("l");
        let other = peer("x");
        let store = MemorySocialStore::new(owner.clone()).unwrap();
        let mut transaction = store.begin().await.unwrap();
        let result = transaction.load(&scope(other, vec![])).await;
        assert!(matches!(result, Err(SocialStoreError::InvalidScope { .. })));
        let snapshot = transaction
            .load(&scope(owner.clone(), vec![]))
            .await
            .unwrap();
        assert_eq!(snapshot.local_peer, owner);
    }

    #[tokio::test]
    async fn policy_is_mandatory_context_even_when_not_requested_as_a_record_kind() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let mut policy = SocialPolicy::default();
        policy.request_mode = RequestMode::Nobody;
        apply(
            &store,
            SocialRecord::OutboundRequest(outbound("outbound", peer("a"), 0)),
        )
        .await
        .unwrap();
        apply(&store, SocialRecord::SocialPolicy(policy.clone()))
            .await
            .unwrap();
        let mut transaction = store.begin().await.unwrap();
        let mut requested = scope(peer("l"), vec![]);
        requested.record_kinds.clear();
        let snapshot = transaction.load(&requested).await.unwrap();
        assert_eq!(snapshot.policy, policy);
        assert!(snapshot.outbound_requests.is_empty());
    }

    #[tokio::test]
    async fn upserts_are_idempotent_and_stale_writes_conflict() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let record = outbound("stable", peer("a"), 1);
        apply(&store, SocialRecord::OutboundRequest(record.clone()))
            .await
            .unwrap();
        apply(&store, SocialRecord::OutboundRequest(record.clone()))
            .await
            .unwrap();
        let stale = SocialRecord::OutboundRequest(outbound("stable", peer("b"), 1));
        assert_eq!(
            apply(&store, stale).await,
            Err(SocialStoreError::Conflict {
                record_id: "stable".to_owned()
            })
        );
    }

    #[tokio::test]
    async fn failed_delta_application_does_not_leave_partial_changes() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let mut transaction = store.begin().await.unwrap();
        let result = transaction
            .apply(SocialDelta {
                operations: vec![
                    DeltaOperation::Upsert {
                        record: SocialRecord::OutboundRequest(outbound(
                            "would-be-partial",
                            peer("a"),
                            0,
                        )),
                    },
                    DeltaOperation::Tombstone {
                        record_kind: SocialRecordKind::OutboundRequest,
                        id: RecordId::new("missing").unwrap(),
                        expected_rev: 0,
                        deleted_at: UnixMillis::new(20).unwrap(),
                    },
                ],
                ..SocialDelta::default()
            })
            .await;
        assert!(result.is_err());
        transaction.commit().await.unwrap();
        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&scope(peer("l"), vec![peer("a")]))
            .await
            .unwrap();
        assert!(snapshot.outbound_requests.is_empty());
    }

    #[tokio::test]
    async fn rejected_dropped_bag_write_preserves_the_existing_record() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let mut original = outbound("preserve", peer("a"), 0);
        original.extra.insert("keep", json!("original"));
        apply(&store, SocialRecord::OutboundRequest(original))
            .await
            .unwrap();

        let mut invalid = outbound("preserve", peer("a"), 1);
        invalid.extra = serde_json::from_value(json!({
            "oversized": "x".repeat(crate::record::MAX_EXTRA_BYTES)
        }))
        .unwrap();
        assert!(invalid.extra.was_dropped());
        let mut transaction = store.begin().await.unwrap();
        assert!(matches!(
            transaction
                .apply(SocialDelta {
                    operations: vec![DeltaOperation::Upsert {
                        record: SocialRecord::OutboundRequest(invalid)
                    }],
                    ..SocialDelta::default()
                })
                .await,
            Err(SocialStoreError::CorruptRecord { .. })
        ));
        transaction.commit().await.unwrap();

        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&scope(peer("l"), vec![peer("a")]))
            .await
            .unwrap();
        assert_eq!(snapshot.outbound_requests.len(), 1);
        assert_eq!(
            snapshot.outbound_requests[0].extra.get("keep"),
            Some(&json!("original"))
        );
    }

    #[tokio::test]
    async fn blocked_finalization_is_atomic_and_does_not_discard_prior_staged_writes() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let mut transaction = store.begin().await.unwrap();
        transaction
            .apply(SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: SocialRecord::OutboundRequest(outbound("staged", peer("a"), 0)),
                }],
                ..SocialDelta::default()
            })
            .await
            .unwrap();
        assert!(matches!(
            transaction
                .apply_and_finalize(&RecordId::new("claim").unwrap(), Vec::<EffectReport>::new())
                .await,
            Err(SocialStoreError::Unavailable { .. })
        ));
        transaction.commit().await.unwrap();

        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&scope(peer("l"), vec![peer("a")]))
            .await
            .unwrap();
        assert_eq!(snapshot.outbound_requests.len(), 1);
        assert_eq!(snapshot.outbound_requests[0].envelope.id, "staged");
    }

    #[tokio::test]
    async fn tombstones_increment_revision_and_keep_the_row() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        apply(
            &store,
            SocialRecord::OutboundRequest(outbound("stable", peer("a"), 2)),
        )
        .await
        .unwrap();
        let mut transaction = store.begin().await.unwrap();
        transaction
            .apply(SocialDelta {
                operations: vec![DeltaOperation::Tombstone {
                    record_kind: SocialRecordKind::OutboundRequest,
                    id: RecordId::new("stable").unwrap(),
                    expected_rev: 2,
                    deleted_at: UnixMillis::new(20).unwrap(),
                }],
                ..SocialDelta::default()
            })
            .await
            .unwrap();
        transaction.commit().await.unwrap();

        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&scope(peer("l"), vec![peer("a")]))
            .await
            .unwrap();
        assert_eq!(snapshot.outbound_requests.len(), 1);
        assert_eq!(snapshot.outbound_requests[0].envelope.rev, 3);
        assert_eq!(snapshot.outbound_requests[0].envelope.deleted_at, Some(20));
        assert_eq!(
            transaction
                .apply(SocialDelta {
                    operations: vec![DeltaOperation::Tombstone {
                        record_kind: SocialRecordKind::OutboundRequest,
                        id: RecordId::new("stable").unwrap(),
                        expected_rev: 2,
                        deleted_at: UnixMillis::new(21).unwrap(),
                    }],
                    ..SocialDelta::default()
                })
                .await,
            Err(SocialStoreError::Conflict {
                record_id: "stable".to_owned()
            })
        );
    }

    #[tokio::test]
    async fn tombstone_revision_overflow_is_rejected_without_mutating_the_row() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        apply(
            &store,
            SocialRecord::OutboundRequest(outbound("max-rev", peer("a"), MAX_UNIX_MILLIS as u64)),
        )
        .await
        .unwrap();
        let mut transaction = store.begin().await.unwrap();
        assert!(matches!(
            transaction
                .apply(SocialDelta {
                    operations: vec![DeltaOperation::Tombstone {
                        record_kind: SocialRecordKind::OutboundRequest,
                        id: RecordId::new("max-rev").unwrap(),
                        expected_rev: MAX_UNIX_MILLIS as u64,
                        deleted_at: UnixMillis::new(20).unwrap(),
                    }],
                    ..SocialDelta::default()
                })
                .await,
            Err(SocialStoreError::CorruptRecord { .. })
        ));
        transaction.commit().await.unwrap();
        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&scope(peer("l"), vec![peer("a")]))
            .await
            .unwrap();
        assert_eq!(
            snapshot.outbound_requests[0].envelope.rev,
            MAX_UNIX_MILLIS as u64
        );
        assert_eq!(snapshot.outbound_requests[0].envelope.deleted_at, None);
    }

    #[tokio::test]
    async fn concurrent_transactions_use_optimistic_conflict_detection() {
        let store = MemorySocialStore::new(peer("l")).unwrap();
        let mut first = store.begin().await.unwrap();
        let mut second = store.begin().await.unwrap();
        let record = SocialRecord::OutboundRequest(outbound("one", peer("a"), 0));
        let delta = SocialDelta {
            operations: vec![DeltaOperation::Upsert { record }],
            ..SocialDelta::default()
        };
        first.apply(delta.clone()).await.unwrap();
        second.apply(delta).await.unwrap();
        first.commit().await.unwrap();
        assert_eq!(
            second.commit().await,
            Err(SocialStoreError::Conflict {
                record_id: "transaction".to_owned()
            })
        );
    }
}
