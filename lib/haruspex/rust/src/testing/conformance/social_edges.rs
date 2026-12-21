//! friend-edge removal is soft deletion in every store: an upsert with `deleted_at` set and the
//! revision bumped, or the equivalent tombstone operation; the row stays and reads show it.

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;
use crate::social::{
    DeltaOperation, RecordId, SocialDelta, SocialRecord, SocialRecordKind, SocialScope,
    SocialStore, SocialStoreError, UnixMillis,
};

fn remote(byte: &str) -> PeerKey {
    PeerKey::parse(&format!("ed25519-v1:{}", byte.repeat(32))).unwrap()
}

fn edge(id: &str, peer: &PeerKey) -> FriendEdge {
    FriendEdge::new(
        id,
        Some(peer.clone()),
        None,
        FriendStatus::Accepted,
        FriendDirection::Inbound,
        1,
    )
}

async fn apply(
    store: &dyn SocialStore,
    operations: Vec<DeltaOperation>,
) -> Result<(), SocialStoreError> {
    let mut transaction = store.begin().await?;
    match transaction
        .apply(SocialDelta {
            operations,
            ..SocialDelta::default()
        })
        .await
    {
        Ok(_) => transaction.commit().await,
        Err(error) => {
            transaction.rollback().await;
            Err(error)
        }
    }
}

async fn load_edge(
    store: &dyn SocialStore,
    owner: &PeerKey,
    peer: &PeerKey,
    id: &str,
) -> FriendEdge {
    let mut transaction = store.begin().await.unwrap();
    let snapshot = transaction
        .load(&SocialScope {
            local_peer: owner.clone(),
            peers: vec![owner.clone(), peer.clone()],
            record_kinds: vec![SocialRecordKind::FriendEdge],
            group_ids: Vec::new(),
        })
        .await
        .unwrap();
    transaction.rollback().await;
    snapshot
        .edges
        .into_iter()
        .find(|edge| edge.record_id == id)
        .unwrap_or_else(|| panic!("edge {id} should stay readable after removal"))
}

pub(crate) async fn run(store: &dyn SocialStore, owner: PeerKey) {
    let upsert = |edge: FriendEdge| DeltaOperation::Upsert {
        record: SocialRecord::FriendEdge(edge),
    };

    // removal as an upsert: deleted_at set, rev bumped, updated_at moved.
    let peer = remote("e1");
    let live = edge("conformance-edge-upsert", &peer);
    apply(store, vec![upsert(live.clone())]).await.unwrap();
    let mut removed = live.clone();
    removed.rev = 1;
    removed.updated_at = 5;
    removed.deleted_at = Some(5);
    apply(store, vec![upsert(removed.clone())]).await.unwrap();
    let stored = load_edge(store, &owner, &peer, "conformance-edge-upsert").await;
    assert_eq!(
        (stored.rev, stored.updated_at, stored.deleted_at),
        (1, 5, Some(5))
    );
    assert_eq!(stored.status, FriendStatus::Accepted);

    // replaying the same removal changes nothing; a removal that does not advance the revision conflicts.
    apply(store, vec![upsert(removed.clone())]).await.unwrap();
    let mut stale = removed.clone();
    stale.updated_at = 9;
    assert!(matches!(
        apply(store, vec![upsert(stale)]).await,
        Err(SocialStoreError::Conflict { .. })
    ));

    // removal as a tombstone operation gives the same row.
    let peer = remote("e2");
    let live = edge("conformance-edge-tombstone", &peer);
    apply(store, vec![upsert(live)]).await.unwrap();
    let tombstone = |expected_rev: u64, deleted_at: i64| DeltaOperation::Tombstone {
        record_kind: SocialRecordKind::FriendEdge,
        id: RecordId::new("conformance-edge-tombstone").unwrap(),
        expected_rev,
        deleted_at: UnixMillis::new(deleted_at).unwrap(),
    };
    apply(store, vec![tombstone(0, 6)]).await.unwrap();
    let stored = load_edge(store, &owner, &peer, "conformance-edge-tombstone").await;
    assert_eq!(
        (stored.rev, stored.updated_at, stored.deleted_at),
        (1, 6, Some(6))
    );
    assert!(matches!(
        apply(store, vec![tombstone(0, 7)]).await,
        Err(SocialStoreError::Conflict { .. })
    ));

    // a removed edge can come back as a later revision of the same record.
    let mut revived = stored.clone();
    revived.rev = 2;
    revived.updated_at = 8;
    revived.deleted_at = None;
    apply(store, vec![upsert(revived)]).await.unwrap();
    let stored = load_edge(store, &owner, &peer, "conformance-edge-tombstone").await;
    assert_eq!((stored.rev, stored.deleted_at), (2, None));
}
