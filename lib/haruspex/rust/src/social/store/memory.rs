//! optimistic in-memory implementation of the non-claim social store port.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use super::super::core::contract::{
    apply_tombstone, compare_exchange_opaque, list_opaque, load_opaque, rate_windows_map,
    snapshot_from, upsert, DeltaOperation, OpaqueSocialRecord, RecordMap, SocialDelta, SocialScope,
    SocialSnapshot, SocialStore, SocialStoreError, SocialTransaction,
};
use super::super::{
    Decision, DecisionClaimState, EffectReport, RateWindow, RecordId, SocialOwner,
    SocialServiceResult,
};
use crate::record::RecordLimits;

#[derive(Clone)]
pub struct MemorySocialStore {
    owner: SocialOwner,
    inner: Arc<Mutex<MemoryState>>,
}

#[derive(Clone, Default)]
struct MemoryState {
    version: u64,
    records: RecordMap,
    rate_windows: BTreeMap<String, RateWindow>,
    claims: BTreeMap<String, DecisionClaimState>,
    claim_targets: BTreeMap<String, String>,
}

impl MemorySocialStore {
    pub fn new(owner: crate::identity::PeerKey) -> Result<Self, SocialStoreError> {
        Self::with_owner(SocialOwner::peer(owner))
    }

    pub fn with_owner(owner: SocialOwner) -> Result<Self, SocialStoreError> {
        owner
            .try_partition_key()
            .map_err(|error| SocialStoreError::InvalidScope {
                reason: error.to_string(),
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
            claims: state.claims,
            claim_targets: state.claim_targets,
            dirty: false,
        }))
    }
}

struct MemoryTransaction {
    store: Arc<Mutex<MemoryState>>,
    owner: SocialOwner,
    base_version: u64,
    records: RecordMap,
    rate_windows: BTreeMap<String, RateWindow>,
    claims: BTreeMap<String, DecisionClaimState>,
    claim_targets: BTreeMap<String, String>,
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
        if self
            .owner
            .peer_key()
            .is_some_and(|owner_peer| scope.local_peer != *owner_peer)
        {
            return Err(SocialStoreError::InvalidScope {
                reason: "scope local_peer does not match the peer store owner".to_owned(),
            });
        }
        snapshot_from(
            scope.local_peer.clone(),
            &self.records,
            &self.rate_windows,
            scope,
        )
    }

    async fn load_opaque(
        &mut self,
        kind: &str,
        id: &RecordId,
        limits: RecordLimits,
    ) -> Result<Option<OpaqueSocialRecord>, SocialStoreError> {
        load_opaque(&self.records, kind, id, limits)
    }

    async fn list_opaque(
        &mut self,
        kind: &str,
        limits: RecordLimits,
    ) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError> {
        list_opaque(&self.records, kind, limits)
    }

    async fn compare_exchange_opaque(
        &mut self,
        kind: &str,
        id: &RecordId,
        expected_revision: Option<u64>,
        next: OpaqueSocialRecord,
        limits: RecordLimits,
    ) -> Result<(), SocialStoreError> {
        compare_exchange_opaque(&mut self.records, kind, id, expected_revision, next, limits)?;
        self.dirty = true;
        Ok(())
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

    async fn load_claim(
        &mut self,
        claim_id: &RecordId,
    ) -> Result<Option<DecisionClaimState>, SocialStoreError> {
        Ok(self.claims.get(claim_id.as_str()).cloned())
    }

    async fn claim_first_wins(
        &mut self,
        decision: &Decision,
    ) -> Result<DecisionClaimState, SocialStoreError> {
        let claim = decision
            .delta
            .claim
            .as_ref()
            .ok_or_else(|| SocialStoreError::Unavailable {
                operation: "claim_first_wins requires a decision claim".to_owned(),
            })?;
        if claim.target.is_empty() {
            return Err(SocialStoreError::Unavailable {
                operation: "claim target must not be empty".to_owned(),
            });
        }
        if let Some(state) = self.claims.get(claim.id.as_str()) {
            let saved = match state {
                DecisionClaimState::Pending { decision } => decision,
                DecisionClaimState::Finalized { result } => &result.decision,
            };
            if saved != decision {
                return Err(SocialStoreError::ClaimMismatch {
                    claim_id: claim.id.as_str().to_owned(),
                });
            }
            return Ok(state.clone());
        }
        if self.claim_targets.contains_key(&claim.target) {
            return Err(SocialStoreError::ClaimConflict {
                target: claim.target.clone(),
            });
        }
        self.claim_targets
            .insert(claim.target.clone(), claim.id.as_str().to_owned());
        let state = DecisionClaimState::Pending {
            decision: decision.clone(),
        };
        self.claims
            .insert(claim.id.as_str().to_owned(), state.clone());
        self.dirty = true;
        Ok(state)
    }

    async fn apply_and_finalize(
        &mut self,
        claim_id: &RecordId,
        effect_reports: Vec<EffectReport>,
    ) -> Result<SocialServiceResult, SocialStoreError> {
        let Some(state) = self.claims.get(claim_id.as_str()).cloned() else {
            return Err(SocialStoreError::Unavailable {
                operation: format!("memory decision claim not found: {}", claim_id.as_str()),
            });
        };
        let decision = match state {
            DecisionClaimState::Finalized { result } => return Ok(result),
            DecisionClaimState::Pending { decision } => decision,
        };
        let claim =
            decision
                .delta
                .claim
                .as_ref()
                .ok_or_else(|| SocialStoreError::CorruptRecord {
                    record_id: claim_id.as_str().to_owned(),
                    reason: "pending decision has no claim".to_owned(),
                })?;
        if &claim.id != claim_id {
            return Err(SocialStoreError::CorruptRecord {
                record_id: claim_id.as_str().to_owned(),
                reason: "decision claim id does not match its stored key".to_owned(),
            });
        }
        let expected: Vec<_> = decision
            .effects
            .iter()
            .map(|effect| effect.id.as_str())
            .collect();
        let actual: Vec<_> = effect_reports
            .iter()
            .map(|report| match report {
                EffectReport::Executed(receipt) => receipt.effect_id.as_str(),
            })
            .collect();
        if expected != actual {
            return Err(SocialStoreError::Unavailable {
                operation: "effect reports do not match the saved decision".to_owned(),
            });
        }
        let mut delta = decision.delta.clone();
        delta.claim = None;
        self.apply(delta).await?;
        let result = SocialServiceResult {
            decision,
            effect_reports,
        };
        self.claims.insert(
            claim_id.as_str().to_owned(),
            DecisionClaimState::Finalized {
                result: result.clone(),
            },
        );
        self.dirty = true;
        Ok(result)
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
        state.claims = self.claims;
        state.claim_targets = self.claim_targets;
        state.version = next_version;
        Ok(())
    }

    async fn rollback(self: Box<Self>) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::PeerKey;
    use crate::record::{Envelope, RecordLimits};
    use crate::social::{
        DeltaOperation, EffectReport, FriendRequestStatus, OutboundRequest, OutboundRequestBody,
        RecordId, RequestMode, SocialPolicy, SocialRecord, SocialRecordKind, UnixMillis,
        MAX_UNIX_MILLIS,
    };
    use serde_json::json;
    use uuid::Uuid;

    #[tokio::test]
    async fn conforms_to_the_shared_social_store_suite() {
        let owner = peer("l");
        let store = MemorySocialStore::new(owner.clone()).unwrap();
        crate::testing::conformance::social::run(&store, owner).await;
    }

    #[async_trait::async_trait]
    impl crate::testing::conformance::social_versions::StoredRows for MemorySocialStore {
        async fn seed(&self, edge: &crate::friend::FriendEdge) {
            self.lock().unwrap().records.insert(
                ("friend_edge".to_owned(), edge.record_id.clone()),
                SocialRecord::FriendEdge(edge.clone()),
            );
        }

        async fn stored(&self, id: &str) -> Option<(u64, Option<i64>, u32)> {
            match self
                .lock()
                .unwrap()
                .records
                .get(&("friend_edge".to_owned(), id.to_owned()))
            {
                Some(SocialRecord::FriendEdge(edge)) => Some((edge.rev, edge.deleted_at, edge.v)),
                _ => None,
            }
        }
    }

    #[tokio::test]
    async fn conforms_to_the_shared_record_version_suite() {
        let owner = peer("l");
        let store = MemorySocialStore::new(owner.clone()).unwrap();
        crate::testing::conformance::social_versions::run(&store, &store, owner).await;
    }

    #[tokio::test]
    async fn account_owner_keeps_opaque_records_across_peer_key_rotation() {
        let owner =
            SocialOwner::Account(Uuid::parse_str("e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4").unwrap());
        let store = MemorySocialStore::with_owner(owner).unwrap();
        let old_peer = peer("a");
        let new_peer = peer("b");
        let id = RecordId::new("inbox-item").unwrap();
        let limits = RecordLimits::new(80_000, 8);
        let record = OpaqueSocialRecord {
            record_kind: "inbox_item".to_owned(),
            id: id.clone(),
            revision: 1,
            updated_at: 1,
            deleted_at: None,
            v: 1,
            value: json!({"payload": "x".repeat(70_000)}),
        };

        let mut write = store.begin().await.unwrap();
        write
            .compare_exchange_opaque("inbox_item", &id, None, record.clone(), limits)
            .await
            .unwrap();
        write.commit().await.unwrap();

        let mut rotated = store.begin().await.unwrap();
        let snapshot = rotated
            .load(&scope(new_peer.clone(), vec![]))
            .await
            .unwrap();
        assert_eq!(snapshot.local_peer, new_peer);
        assert_eq!(
            rotated
                .load_opaque("inbox_item", &id, limits)
                .await
                .unwrap(),
            Some(record)
        );
        rotated.rollback().await;

        let mut legacy_peer_partition = store.begin().await.unwrap();
        assert!(legacy_peer_partition
            .load(&scope(old_peer, vec![]))
            .await
            .is_ok());
        legacy_peer_partition.rollback().await;
    }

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
