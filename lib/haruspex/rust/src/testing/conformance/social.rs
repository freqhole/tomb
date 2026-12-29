use crate::identity::PeerKey;
use crate::record::{Envelope, Enveloped, RecordLimits};
use crate::social::{
    AppGrantBody, Decision, DecisionClaim, DecisionClaimState, DeltaOperation, OpaqueSocialRecord,
    RateWindow, RecordId, Scope, ScopedVerb, SocialDelta, SocialRecord, SocialRecordKind,
    SocialScope, SocialStore, SocialStoreError, UnixMillis, Verb,
};
use serde_json::json;

pub(crate) async fn run(store: &dyn SocialStore, owner: PeerKey) {
    let opaque = SocialRecord::Unknown {
        kind: "future.social.kind".to_owned(),
        id: "conformance-opaque".to_owned(),
        revision: 0,
        updated_at: 1,
        deleted_at: None,
        v: 1,
        value: json!({"future":{"kept":true}}),
    };
    let mut transaction = store.begin().await.unwrap();
    transaction
        .apply(SocialDelta {
            operations: vec![DeltaOperation::Upsert {
                record: opaque.clone(),
            }],
            rate_windows: vec![RateWindow {
                peer: owner.clone(),
                attempts: vec![UnixMillis::new(1).unwrap()],
            }],
            ..SocialDelta::default()
        })
        .await
        .unwrap();
    transaction.commit().await.unwrap();

    let scope = SocialScope {
        local_peer: owner.clone(),
        peers: vec![owner.clone()],
        record_kinds: vec![SocialRecordKind::Unknown("future.social.kind".to_owned())],
        group_ids: Vec::new(),
    };
    let mut transaction = store.begin().await.unwrap();
    let snapshot = transaction.load(&scope).await.unwrap();
    assert_eq!(
        snapshot.rate_windows,
        vec![RateWindow {
            peer: owner.clone(),
            attempts: vec![UnixMillis::new(1).unwrap()],
        }]
    );
    let changed_opaque = SocialRecord::Unknown {
        kind: "future.social.kind".to_owned(),
        id: "conformance-opaque".to_owned(),
        revision: 0,
        updated_at: 1,
        deleted_at: None,
        v: 1,
        value: json!({"future":{"changed":true}}),
    };
    assert!(matches!(
        transaction
            .apply(SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: changed_opaque,
                }],
                ..SocialDelta::default()
            })
            .await,
        Err(SocialStoreError::Conflict { .. })
    ));
    transaction.rollback().await;

    let opaque_id = RecordId::new("conformance-opaque").unwrap();
    let limits = RecordLimits::default();
    let mut transaction = store.begin().await.unwrap();
    assert_eq!(
        transaction
            .load_opaque("future.social.kind", &opaque_id, limits)
            .await
            .unwrap()
            .unwrap()
            .value,
        json!({"future":{"kept":true}})
    );
    assert_eq!(
        transaction
            .list_opaque("future.social.kind", limits)
            .await
            .unwrap()
            .len(),
        1
    );
    transaction
        .compare_exchange_opaque(
            "future.social.kind",
            &opaque_id,
            Some(0),
            OpaqueSocialRecord::new(
                "future.social.kind".to_owned(),
                opaque_id.clone(),
                1,
                2,
                None,
                1,
                json!({"future":{"changed":true}}),
            )
            .unwrap(),
            limits,
        )
        .await
        .unwrap();
    transaction.commit().await.unwrap();

    let mut transaction = store.begin().await.unwrap();
    assert!(matches!(
        transaction
            .compare_exchange_opaque(
                "future.social.kind",
                &opaque_id,
                Some(0),
                OpaqueSocialRecord::new(
                    "future.social.kind".to_owned(),
                    opaque_id.clone(),
                    1,
                    2,
                    None,
                    1,
                    json!({"future":{"stale":true}}),
                )
                .unwrap(),
                limits,
            )
            .await,
        Err(SocialStoreError::Conflict { .. })
    ));
    transaction.rollback().await;

    let mut transaction = store.begin().await.unwrap();
    transaction
        .compare_exchange_opaque(
            "future.social.kind",
            &opaque_id,
            Some(1),
            OpaqueSocialRecord::new(
                "future.social.kind".to_owned(),
                opaque_id.clone(),
                2,
                3,
                Some(3),
                1,
                json!({"future":{"changed":true}}),
            )
            .unwrap(),
            limits,
        )
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    let mut transaction = store.begin().await.unwrap();
    assert_eq!(
        transaction
            .load_opaque("future.social.kind", &opaque_id, limits)
            .await
            .unwrap()
            .unwrap()
            .deleted_at,
        Some(3)
    );
    assert!(matches!(
        transaction
            .list_opaque("future.social.kind", RecordLimits::new(1, 8))
            .await,
        Err(SocialStoreError::CorruptRecord { .. })
    ));
    transaction.rollback().await;

    let claim_decision = |id: &str| Decision {
        delta: SocialDelta {
            claim: Some(DecisionClaim {
                id: RecordId::new(id).unwrap(),
                target: "social/conformance/claim".to_owned(),
                decision: "accept".to_owned(),
                decided_at: UnixMillis::new(2).unwrap(),
            }),
            ..SocialDelta::default()
        },
        effects: Vec::new(),
    };
    let decision = claim_decision("conformance-claim");
    let mut transaction = store.begin().await.unwrap();
    assert!(matches!(
        transaction.claim_first_wins(&decision).await.unwrap(),
        DecisionClaimState::Pending { .. }
    ));
    transaction.commit().await.unwrap();

    let mut transaction = store.begin().await.unwrap();
    assert!(matches!(
        transaction
            .claim_first_wins(&claim_decision("competing-claim"))
            .await,
        Err(SocialStoreError::ClaimConflict { .. })
    ));
    transaction.rollback().await;

    let claim_id = decision.delta.claim.as_ref().unwrap().id.clone();
    let mut transaction = store.begin().await.unwrap();
    let result = transaction
        .apply_and_finalize(&claim_id, Vec::new())
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    assert_eq!(result.decision, decision);

    let mut transaction = store.begin().await.unwrap();
    assert_eq!(
        transaction.load_claim(&claim_id).await.unwrap(),
        Some(DecisionClaimState::Finalized {
            result: result.clone(),
        })
    );
    assert_eq!(
        transaction
            .apply_and_finalize(&claim_id, Vec::new())
            .await
            .unwrap(),
        result
    );
    transaction.rollback().await;

    let grant = SocialRecord::AppGrant(
        Enveloped::new(
            Envelope::new("conformance-grant", 3).unwrap(),
            AppGrantBody::new(
                "calendar",
                vec![ScopedVerb::new(
                    Scope::Dataset {
                        name: "friends".to_owned(),
                    },
                    Verb::Write,
                )],
                3,
                None,
            ),
        )
        .unwrap(),
    );
    let grant_id = RecordId::new("conformance-grant").unwrap();
    let mut transaction = store.begin().await.unwrap();
    transaction
        .apply(SocialDelta {
            operations: vec![DeltaOperation::Upsert { record: grant }],
            ..SocialDelta::default()
        })
        .await
        .unwrap();
    transaction.commit().await.unwrap();

    for peers in [Vec::new(), vec![owner.clone()]] {
        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&SocialScope {
                local_peer: owner.clone(),
                peers,
                record_kinds: vec![SocialRecordKind::AppGrant],
                group_ids: Vec::new(),
            })
            .await
            .unwrap();
        assert_eq!(snapshot.app_grants.len(), 1);
        assert_eq!(
            crate::social::grants_from_records(&snapshot.app_grants)
                .unwrap()
                .len(),
            1
        );
        transaction.rollback().await;
    }

    let mut transaction = store.begin().await.unwrap();
    transaction
        .apply(SocialDelta {
            operations: vec![DeltaOperation::Tombstone {
                record_kind: SocialRecordKind::AppGrant,
                id: grant_id,
                expected_rev: 0,
                deleted_at: UnixMillis::new(4).unwrap(),
            }],
            ..SocialDelta::default()
        })
        .await
        .unwrap();
    transaction.commit().await.unwrap();

    for peers in [Vec::new(), vec![owner.clone()]] {
        let mut transaction = store.begin().await.unwrap();
        let snapshot = transaction
            .load(&SocialScope {
                local_peer: owner.clone(),
                peers,
                record_kinds: vec![SocialRecordKind::AppGrant],
                group_ids: Vec::new(),
            })
            .await
            .unwrap();
        assert_eq!(snapshot.app_grants.len(), 1);
        assert!(snapshot.app_grants[0].envelope.deleted_at.is_some());
        assert!(
            crate::social::grants_from_records(&snapshot.app_grants)
                .unwrap()
                .is_empty()
        );
        transaction.rollback().await;
    }

    super::social_edges::run(store, owner).await;
    ordered(store).await;
}

/// both adapters page like `select_ordered_page`, keep first writes, replace values without moving
/// their cursor, keep streams apart, and persist entries across transactions.
async fn ordered(store: &dyn SocialStore) {
    use crate::social::{select_ordered_page, OrderedCursor, OrderedEntry, OrderedPage};
    let entries: Vec<_> = [("c", 2), ("a", 1), ("b", 2), ("d", 3), ("e", 3)]
        .into_iter()
        .map(|(id, at)| OrderedEntry {
            id: id.to_owned(),
            at,
            value: json!({ "text": id }),
        })
        .collect();
    let mut transaction = store.begin().await.unwrap();
    for entry in &entries {
        assert!(transaction
            .put_ordered("chat_message", "thread", entry.clone())
            .await
            .unwrap());
    }
    let mut again = entries[0].clone();
    again.value = json!("changed");
    assert!(!transaction
        .put_ordered("chat_message", "thread", again)
        .await
        .unwrap());
    assert!(transaction
        .replace_ordered("chat_message", "thread", "a", json!({"text": "edited"}))
        .await
        .unwrap());
    assert!(!transaction
        .replace_ordered("chat_message", "thread", "missing", json!("unknown"))
        .await
        .unwrap());
    transaction
        .put_ordered("chat_message", "other", entries[0].clone())
        .await
        .unwrap();
    transaction.commit().await.unwrap();
    let cursor = |at, id: &str| OrderedCursor {
        at,
        id: id.to_owned(),
    };
    let mut transaction = store.begin().await.unwrap();
    let first_page = transaction
        .page_ordered(
            "chat_message",
            "thread",
            &OrderedPage::Before {
                cursor: None,
                limit: 500,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        first_page,
        select_ordered_page(
            &entries
                .iter()
                .map(|entry| {
                    let mut entry = entry.clone();
                    if entry.id == "a" {
                        entry.value = json!({"text": "edited"});
                    }
                    entry
                })
                .collect::<Vec<_>>(),
            &OrderedPage::Before {
                cursor: None,
                limit: 500,
            },
        )
    );
    transaction
        .replace_ordered("chat_message", "thread", "a", json!("rolled back"))
        .await
        .unwrap();
    transaction.rollback().await;
    let mut transaction = store.begin().await.unwrap();
    for page in [
        OrderedPage::Before {
            cursor: None,
            limit: 2,
        },
        OrderedPage::Before {
            cursor: Some(cursor(3, "d")),
            limit: 2,
        },
        OrderedPage::Before {
            cursor: Some(cursor(1, "a")),
            limit: 5,
        },
        OrderedPage::After {
            cursor: cursor(2, "b"),
            limit: 2,
        },
        OrderedPage::After {
            cursor: cursor(3, "e"),
            limit: 2,
        },
    ] {
        assert_eq!(
            transaction
                .page_ordered("chat_message", "thread", &page)
                .await
                .unwrap(),
            select_ordered_page(
                &entries
                    .iter()
                    .map(|entry| {
                        let mut entry = entry.clone();
                        if entry.id == "a" {
                            entry.value = json!({"text": "edited"});
                        }
                        entry
                    })
                    .collect::<Vec<_>>(),
                &page,
            ),
            "{page:?}"
        );
    }
    let other = OrderedPage::Before {
        cursor: None,
        limit: 500,
    };
    assert_eq!(
        transaction
            .page_ordered("chat_message", "other", &other)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(transaction
        .page_ordered(
            "chat_message",
            "thread",
            &OrderedPage::Before {
                cursor: None,
                limit: 0,
            },
        )
        .await
        .is_err());
    transaction.rollback().await;
}
