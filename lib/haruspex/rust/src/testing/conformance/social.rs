use crate::identity::PeerKey;
use crate::social::{
    Decision, DecisionClaim, DecisionClaimState, DeltaOperation, RateWindow, RecordId, SocialDelta,
    SocialRecord, SocialRecordKind, SocialScope, SocialStore, SocialStoreError, UnixMillis,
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
}
