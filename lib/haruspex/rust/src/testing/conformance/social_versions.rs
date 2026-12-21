//! a build must not rewrite a record whose `v` is above what it supports: it reads the record as
//! unsupported, refuses to write it, and never deletes it. rows from a newer build are placed
//! with `StoredRows`, since this build could not write them itself.

use async_trait::async_trait;

use crate::error::StoreError;
use crate::friend::{FriendDirection, FriendEdge, FriendStatus, FriendStore};
use crate::identity::PeerKey;
use crate::social::{
    DeltaOperation, RecordId, SocialDelta, SocialRecord, SocialRecordKind, SocialScope,
    SocialStore, SocialStoreError, UnixMillis,
};

#[async_trait]
pub(crate) trait StoredRows: Sync {
    /// places a friend edge exactly as a newer build would have stored it.
    async fn seed(&self, edge: &FriendEdge);
    /// the stored `(rev, deleted_at, v)` of a friend edge row, read without the store trait.
    async fn stored(&self, id: &str) -> Option<(u64, Option<i64>, u32)>;
}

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

async fn load_edges(
    store: &dyn SocialStore,
    owner: &PeerKey,
    peer: &PeerKey,
) -> Result<Vec<FriendEdge>, SocialStoreError> {
    let mut transaction = store.begin().await?;
    let loaded = transaction
        .load(&SocialScope {
            local_peer: owner.clone(),
            peers: vec![owner.clone(), peer.clone()],
            record_kinds: vec![SocialRecordKind::FriendEdge],
            group_ids: Vec::new(),
        })
        .await;
    transaction.rollback().await;
    loaded.map(|snapshot| snapshot.edges)
}

fn is_unsupported(result: &Result<(), SocialStoreError>) -> bool {
    matches!(
        result,
        Err(SocialStoreError::UnsupportedVersion {
            found: 2,
            supported: 1,
            ..
        })
    )
}

pub(crate) async fn run_friend_versions(store: &dyn FriendStore, rows: &dyn StoredRows) {
    fn unsupported<T>(result: Result<T, StoreError>, id: &str) {
        assert!(matches!(
            result,
            Err(StoreError::UnsupportedVersion { record_id, found: 2, supported: 1 })
                if record_id == id
        ));
    }

    let peer = remote("f2");
    let mut future = edge("conformance-future-edge", &peer);
    future.v = 2;
    future.rev = 3;
    let id = future.record_id.as_str();
    unsupported(store.upsert_edge(future.clone()).await, id);
    assert_eq!(rows.stored(id).await, None);

    rows.seed(&future).await;
    unsupported(store.get_edge(id).await, id);
    unsupported(store.list_edges(None).await, id);
    let mut rewrite = future.clone();
    rewrite.v = 1;
    rewrite.rev += 1;
    unsupported(store.upsert_edge(rewrite.clone()).await, id);
    rewrite.deleted_at = Some(9);
    unsupported(store.upsert_edge(rewrite).await, id);
    unsupported(store.remove_edge(id).await, id);

    let current = edge("conformance-current-edge", &remote("f1"));
    store.upsert_edge(current.clone()).await.unwrap();
    assert_eq!(
        store.get_edge(&current.record_id).await.unwrap(),
        Some(current)
    );
    assert_eq!(rows.stored(id).await, Some((3, None, 2)));
}

pub(crate) async fn run(store: &dyn SocialStore, rows: &dyn StoredRows, owner: PeerKey) {
    let upsert = |edge: FriendEdge| DeltaOperation::Upsert {
        record: SocialRecord::FriendEdge(edge),
    };
    let current_peer = remote("f1");
    let future_peer = remote("f2");

    // writing a record above the supported version is refused and stores nothing.
    let mut future = edge("conformance-future-new", &current_peer);
    future.v = 2;
    assert!(is_unsupported(&apply(store, vec![upsert(future)]).await));
    assert_eq!(rows.stored("conformance-future-new").await, None);
    apply(
        store,
        vec![upsert(edge("conformance-current", &current_peer))],
    )
    .await
    .unwrap();

    // a stored row above the supported version reads as unsupported, for a scope that reaches
    // it; a scope that does not reach it still loads.
    let mut stored = edge("conformance-future-row", &future_peer);
    stored.v = 2;
    stored.rev = 3;
    rows.seed(&stored).await;
    assert!(matches!(
        load_edges(store, &owner, &future_peer).await,
        Err(SocialStoreError::UnsupportedVersion {
            found: 2,
            supported: 1,
            ..
        })
    ));
    let reachable = load_edges(store, &owner, &current_peer).await.unwrap();
    assert!(reachable
        .iter()
        .any(|edge| edge.record_id == "conformance-current"));

    // it is not rewritten or soft-deleted by this build.
    let mut rewrite = stored.clone();
    rewrite.v = 1;
    rewrite.rev = 4;
    rewrite.updated_at = 9;
    assert!(is_unsupported(&apply(store, vec![upsert(rewrite)]).await));
    let tombstone = DeltaOperation::Tombstone {
        record_kind: SocialRecordKind::FriendEdge,
        id: RecordId::new("conformance-future-row").unwrap(),
        expected_rev: 3,
        deleted_at: UnixMillis::new(9).unwrap(),
    };
    assert!(is_unsupported(&apply(store, vec![tombstone]).await));

    // a later, unrelated write leaves it exactly as stored.
    apply(
        store,
        vec![upsert(edge("conformance-unrelated", &current_peer))],
    )
    .await
    .unwrap();
    assert_eq!(
        rows.stored("conformance-future-row").await,
        Some((3, None, 2))
    );
}
