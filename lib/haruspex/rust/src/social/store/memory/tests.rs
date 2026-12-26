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

async fn apply(store: &MemorySocialStore, record: SocialRecord) -> Result<(), SocialStoreError> {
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
