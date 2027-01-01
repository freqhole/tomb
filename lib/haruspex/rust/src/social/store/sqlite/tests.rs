use super::*;
use crate::identity::PeerKey;
use crate::record::RecordLimits;
use crate::social::{
    DecisionClaim, DeltaOperation, OpaqueSocialRecord, SocialDelta, SocialOwner, SocialRecordKind,
    UnixMillis,
};
use serde_json::json;
use uuid::Uuid;

fn peer(seed: char) -> PeerKey {
    PeerKey::parse(&format!("ed25519-v1:{}", seed.to_string().repeat(64))).unwrap()
}

fn decision(id: &str, target: &str) -> Decision {
    Decision {
        delta: SocialDelta {
            operations: vec![DeltaOperation::Upsert {
                record: SocialRecord::Unknown {
                    kind: "future.social.kind".to_owned(),
                    id: "opaque-1".to_owned(),
                    revision: 1,
                    updated_at: 1,
                    deleted_at: None,
                    v: 1,
                    value: json!({"future_field": {"kept": true}}),
                },
            }],
            claim: Some(DecisionClaim {
                id: RecordId::new(id).unwrap(),
                target: target.to_owned(),
                decision: "accept".to_owned(),
                decided_at: UnixMillis::new(1).unwrap(),
            }),
            ..SocialDelta::default()
        },
        effects: Vec::new(),
    }
}

#[tokio::test]
async fn conforms_to_the_shared_social_store_suite() {
    let pool = crate::testing::open_in_memory().await;
    let owner = peer('a');
    let store = SqliteSocialStore::new(pool, owner.clone()).unwrap();
    crate::testing::conformance::social::run(&store, owner).await;
}

#[tokio::test]
async fn social_clock_round_trips_through_envelope_columns() {
    use crate::friend::{FriendDirection, FriendEdge, FriendStatus};

    let pool = crate::testing::open_in_memory().await;
    let owner = peer('a');
    let friend = peer('b');
    let store = SqliteSocialStore::new(pool.clone(), owner.clone()).unwrap();
    let mut edge = FriendEdge::new(
        "sync-edge",
        Some(friend.clone()),
        None,
        FriendStatus::Accepted,
        FriendDirection::Outbound,
        20,
    );
    edge.origin = Some(owner.canonical_text().unwrap());
    edge.hlc = format!(
        "0000000000000020:0000000000000000:{}",
        edge.origin.as_deref().unwrap()
    );
    let mut tx = store.begin().await.unwrap();
    tx.apply(SocialDelta {
        operations: vec![DeltaOperation::Upsert {
            record: SocialRecord::FriendEdge(edge.clone()),
        }],
        ..SocialDelta::default()
    })
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let stored = sqlx::query_as::<_, (String, Option<String>)>(
        "SELECT hlc, origin FROM social_records WHERE record_kind = 'friend_edge' AND record_id = 'sync-edge'",
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(stored, (edge.hlc.clone(), edge.origin.clone()));
    let mut tx = store.begin().await.unwrap();
    let snapshot = tx
        .load(&SocialScope {
            local_peer: owner,
            peers: vec![friend],
            record_kinds: vec![SocialRecordKind::FriendEdge],
            group_ids: vec![],
        })
        .await
        .unwrap();
    assert_eq!(snapshot.edges, vec![edge]);
    tx.rollback().await;
}

struct Rows {
    pool: SqlitePool,
    owner: String,
}

#[async_trait::async_trait]
impl crate::testing::conformance::social_versions::StoredRows for Rows {
    async fn seed(&self, edge: &crate::friend::FriendEdge) {
        sqlx::query(
            r#"INSERT INTO social_records
               (owner_peer_key, record_kind, record_id, rev, updated_at, deleted_at, v, record_json)
               VALUES (?1, 'friend_edge', ?2, ?3, ?4, ?5, ?6, ?7)"#,
        )
        .bind(&self.owner)
        .bind(&edge.record_id)
        .bind(i64::try_from(edge.rev).unwrap())
        .bind(edge.updated_at)
        .bind(edge.deleted_at)
        .bind(i64::from(edge.v))
        .bind(serde_json::to_string(&SocialRecord::FriendEdge(edge.clone())).unwrap())
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn stored(&self, id: &str) -> Option<(u64, Option<i64>, u32)> {
        sqlx::query_as::<_, (i64, Option<i64>, i64)>(
            "SELECT rev, deleted_at, v FROM social_records \
             WHERE owner_peer_key = ?1 AND record_kind = 'friend_edge' AND record_id = ?2",
        )
        .bind(&self.owner)
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .unwrap()
        .map(|(rev, deleted_at, v)| (rev as u64, deleted_at, v as u32))
    }
}

#[tokio::test]
async fn conforms_to_the_shared_record_version_suite() {
    let pool = crate::testing::open_in_memory().await;
    let owner = peer('a');
    let store = SqliteSocialStore::new(pool.clone(), owner.clone()).unwrap();
    let rows = Rows {
        pool,
        owner: owner.canonical_text().unwrap(),
    };
    crate::testing::conformance::social_versions::run(&store, &rows, owner).await;
}

#[tokio::test]
async fn account_owner_is_stable_across_rotation_and_isolated_from_peer_partitions() {
    let pool = crate::testing::open_in_memory().await;
    let account_owner =
        SocialOwner::Account(Uuid::parse_str("e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4").unwrap());
    let old_peer = peer('a');
    let new_peer = peer('b');
    let account_store = SqliteSocialStore::with_owner(pool.clone(), account_owner.clone()).unwrap();
    let legacy_peer_store = SqliteSocialStore::new(pool.clone(), old_peer.clone()).unwrap();
    let limits = RecordLimits::new(80_000, 8);
    let account_item = OpaqueSocialRecord {
        record_kind: "inbox_item".to_owned(),
        id: RecordId::new("account-inbox-item").unwrap(),
        revision: 1,
        updated_at: 1,
        deleted_at: None,
        v: 1,
        value: json!({"payload": "x".repeat(70_000), "state": "received"}),
    };
    let peer_item = OpaqueSocialRecord {
        record_kind: "inbox_item".to_owned(),
        id: RecordId::new("legacy-peer-item").unwrap(),
        revision: 2,
        updated_at: 2,
        deleted_at: None,
        v: 1,
        value: json!({"state": "received"}),
    };

    let mut legacy_write = legacy_peer_store.begin().await.unwrap();
    legacy_write
        .compare_exchange_opaque("inbox_item", &peer_item.id, None, peer_item.clone(), limits)
        .await
        .unwrap();
    legacy_write.commit().await.unwrap();

    let mut account_write = account_store.begin().await.unwrap();
    account_write
        .compare_exchange_opaque(
            "inbox_item",
            &account_item.id,
            None,
            account_item.clone(),
            limits,
        )
        .await
        .unwrap();
    account_write.commit().await.unwrap();

    let rotated_store = SqliteSocialStore::with_owner(pool.clone(), account_owner).unwrap();
    let mut rotated_read = rotated_store.begin().await.unwrap();
    let scope = SocialScope {
        local_peer: new_peer.clone(),
        peers: Vec::new(),
        record_kinds: vec![SocialRecordKind::Unknown("inbox_item".to_owned())],
        group_ids: Vec::new(),
    };
    let snapshot = rotated_read.load(&scope).await.unwrap();
    assert_eq!(snapshot.local_peer, new_peer);
    assert_eq!(
        rotated_read
            .load_opaque("inbox_item", &account_item.id, limits)
            .await
            .unwrap(),
        Some(account_item)
    );
    assert!(rotated_read
        .load_opaque("inbox_item", &peer_item.id, limits)
        .await
        .unwrap()
        .is_none());
    rotated_read.rollback().await;

    let mut legacy_read = legacy_peer_store.begin().await.unwrap();
    let legacy_snapshot = legacy_read
        .load(&SocialScope {
            local_peer: old_peer.clone(),
            peers: Vec::new(),
            record_kinds: vec![SocialRecordKind::Unknown("inbox_item".to_owned())],
            group_ids: Vec::new(),
        })
        .await
        .unwrap();
    assert_eq!(legacy_snapshot.local_peer, old_peer);
    assert_eq!(
        legacy_read
            .load_opaque("inbox_item", &peer_item.id, limits)
            .await
            .unwrap(),
        Some(peer_item)
    );
    legacy_read.rollback().await;
}

#[tokio::test]
async fn claims_are_first_wins_and_finalize_records_atomically() {
    let pool = crate::testing::open_in_memory().await;
    let store = SqliteSocialStore::new(pool.clone(), peer('a')).unwrap();
    let first_decision = decision("claim-1", "social/request/opaque-1");

    let mut first = store.begin().await.unwrap();
    assert!(matches!(
        first.claim_first_wins(&first_decision).await.unwrap(),
        DecisionClaimState::Pending { .. }
    ));
    first.commit().await.unwrap();

    let mut replay = store.begin().await.unwrap();
    assert!(matches!(
        replay.claim_first_wins(&first_decision).await.unwrap(),
        DecisionClaimState::Pending { .. }
    ));
    let competing = decision("claim-2", "social/request/opaque-1");
    assert!(matches!(
        replay.claim_first_wins(&competing).await,
        Err(SocialStoreError::ClaimConflict { .. })
    ));
    replay.rollback().await;

    let claim_id = first_decision.delta.claim.as_ref().unwrap().id.clone();
    let mut finalizer = store.begin().await.unwrap();
    let result = finalizer
        .apply_and_finalize(&claim_id, Vec::new())
        .await
        .unwrap();
    finalizer.commit().await.unwrap();
    assert_eq!(result.decision, first_decision);

    let mut verify = store.begin().await.unwrap();
    assert_eq!(
        verify.load_claim(&claim_id).await.unwrap(),
        Some(DecisionClaimState::Finalized { result })
    );
    verify.rollback().await;

    let stored = sqlx::query_as::<_, (String, String)>(
        "SELECT record_kind, record_json FROM social_records \
         WHERE owner_peer_key = ?1 AND record_id = 'opaque-1'",
    )
    .bind(peer('a').canonical_text().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(stored.0, "future.social.kind");
    let decoded: SocialRecord = serde_json::from_str(&stored.1).unwrap();
    assert!(matches!(
        decoded,
        SocialRecord::Unknown { kind, value, .. }
            if kind == "future.social.kind" && value == json!({"future_field": {"kept": true}})
    ));
    let mut opaque_reload = store.begin().await.unwrap();
    opaque_reload
        .load(&SocialScope {
            local_peer: peer('a'),
            peers: Vec::new(),
            record_kinds: vec![SocialRecordKind::Unknown("future.social.kind".to_owned())],
            group_ids: Vec::new(),
        })
        .await
        .unwrap();
    opaque_reload.rollback().await;
}

#[tokio::test]
async fn policy_loader_uses_the_caller_connection_and_fails_closed_on_corruption() {
    let pool = crate::testing::open_in_memory().await;
    let owner = peer('a');
    let mut conn = pool.acquire().await.unwrap();
    let default = load_policy_in_transaction(&mut conn, &owner).await.unwrap();
    assert_eq!(default, SocialPolicy::default());

    let owner_text = owner.canonical_text().unwrap();
    sqlx::query(
        r#"INSERT INTO social_records
           (owner_peer_key, record_kind, record_id, rev, updated_at, deleted_at, v, record_json)
           VALUES (?1, 'social_policy', 'corrupt', 0, 1, NULL, 1, '{')"#,
    )
    .bind(owner_text)
    .execute(&mut *conn)
    .await
    .unwrap();
    assert!(matches!(
        load_policy_in_transaction(&mut conn, &owner).await,
        Err(SocialStoreError::CorruptRecord { .. })
    ));
}

#[tokio::test]
async fn claims_are_scoped_to_the_owner_peer() {
    let pool = crate::testing::open_in_memory().await;
    let first = SqliteSocialStore::new(pool.clone(), peer('a')).unwrap();
    let second = SqliteSocialStore::new(pool, peer('b')).unwrap();
    let first_decision = decision("claim-shared", "social/request/shared");
    let second_decision = decision("claim-shared", "social/request/shared");

    let mut first_tx = first.begin().await.unwrap();
    first_tx.claim_first_wins(&first_decision).await.unwrap();
    first_tx.commit().await.unwrap();
    let mut second_tx = second.begin().await.unwrap();
    second_tx.claim_first_wins(&second_decision).await.unwrap();
    second_tx.commit().await.unwrap();
}
