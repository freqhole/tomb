use super::super::*;
use super::store::tests::{pending_record, resource_scope, store, test_decision};

#[tokio::test]
async fn inspection_and_denial_of_exact_unstarted_claim() {
    let store = store().await;
    let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
    store.merge_knock(record.clone()).await.unwrap();
    assert_eq!(
        store.inspect_pending_decision(record.id).await.unwrap(),
        PendingDecisionState::Ready
    );
    let denial = test_decision(KnockStatus::Denied, "reviewer");
    assert!(matches!(
        store
            .deny_not_started_claim(record.id, Uuid::new_v4(), denial.clone())
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    let claim = test_decision(KnockStatus::Accepted, "claimant");
    let claim_id = store
        .claim_decision(record.id, claim.clone())
        .await
        .unwrap()
        .unwrap();
    let restarted = SqliteKnockStore::new(store.pool.clone());
    assert_eq!(
        restarted.inspect_pending_decision(record.id).await.unwrap(),
        PendingDecisionState::NotStarted { claim_id, claim }
    );
    assert!(matches!(
        store
            .deny_not_started_claim(record.id, Uuid::new_v4(), denial.clone())
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    let mut invalid = denial.clone();
    invalid.granted_role = Some("admin".into());
    assert!(matches!(
        store
            .deny_not_started_claim(record.id, claim_id, invalid)
            .await,
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        store
            .deny_not_started_claim(
                record.id,
                claim_id,
                test_decision(KnockStatus::Accepted, "reviewer"),
            )
            .await,
        Err(StoreError::Conflict(_))
    ));
    let result = restarted
        .deny_not_started_claim(record.id, claim_id, denial.clone())
        .await
        .unwrap();
    assert_eq!(result.status, KnockStatus::Denied);
    assert_eq!(result.processed_by.as_deref(), Some("reviewer"));
    assert_eq!(result.processed_at, Some(123));
    assert_eq!(result.decisions, vec![denial.clone()]);
    assert!(!store
        .start_accept_effect(record.id, claim_id)
        .await
        .unwrap());
    assert!(store
        .deny_not_started_claim(record.id, claim_id, denial)
        .await
        .is_err());
    let journal: (String, String) =
        sqlx::query_as("SELECT state, claim_id FROM knock_decision_journalz WHERE knock_id = ?1")
            .bind(record.id.to_string())
            .fetch_one(&store.pool)
            .await
            .unwrap();
    assert_eq!(journal, ("finalized".into(), claim_id.to_string()));
    assert!(matches!(
        store.inspect_pending_decision(record.id).await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
}

#[tokio::test]
async fn inspection_and_denial_require_a_live_inbound_knock() {
    let store = store().await;
    let outbound = store
        .create_knock(
            "node-a",
            KnockDirection::Outbound,
            resource_scope("canvas-1"),
            String::new(),
            100,
            None,
        )
        .await
        .unwrap();
    let denial = test_decision(KnockStatus::Denied, "reviewer");
    assert!(matches!(
        store.inspect_pending_decision(outbound.id).await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    assert!(matches!(
        store
            .deny_not_started_claim(outbound.id, Uuid::new_v4(), denial.clone())
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    store.delete_knock(outbound.id).await.unwrap();
    assert!(matches!(
        store.inspect_pending_decision(outbound.id).await,
        Err(StoreError::NotFound)
    ));
    assert!(matches!(
        store
            .deny_not_started_claim(outbound.id, Uuid::new_v4(), denial)
            .await,
        Err(StoreError::NotFound)
    ));
}

#[tokio::test]
async fn inspection_and_denial_keep_uncertain_and_legacy_claims_held() {
    let store = store().await;
    let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
    store.merge_knock(record.clone()).await.unwrap();
    let claim = test_decision(KnockStatus::Accepted, "claimant");
    let claim_id = store
        .claim_decision(record.id, claim.clone())
        .await
        .unwrap()
        .unwrap();
    assert!(store
        .start_accept_effect(record.id, claim_id)
        .await
        .unwrap());
    assert_eq!(
        store.inspect_pending_decision(record.id).await.unwrap(),
        PendingDecisionState::MayHaveStarted { claim_id, claim }
    );
    let denial = test_decision(KnockStatus::Denied, "reviewer");
    assert!(matches!(
        store
            .deny_not_started_claim(record.id, claim_id, denial.clone())
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    assert_eq!(store.get_knock(record.id).await.unwrap().unwrap(), record);

    let legacy = pending_record(Uuid::new_v4(), "node-b", "canvas-2", 100);
    store.merge_knock(legacy.clone()).await.unwrap();
    sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
        .bind(legacy.id.to_string())
        .execute(&store.pool)
        .await
        .unwrap();
    assert_eq!(
        store.inspect_pending_decision(legacy.id).await.unwrap(),
        PendingDecisionState::Quarantined
    );
    assert!(matches!(
        store
            .deny_not_started_claim(legacy.id, claim_id, denial)
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    assert_eq!(store.get_knock(legacy.id).await.unwrap().unwrap(), legacy);
}

#[tokio::test]
async fn denial_and_effect_start_are_mutually_exclusive() {
    let store = store().await;
    let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
    store.merge_knock(record.clone()).await.unwrap();
    let claim_id = store
        .claim_decision(record.id, test_decision(KnockStatus::Accepted, "claimant"))
        .await
        .unwrap()
        .unwrap();
    let (start, deny) = tokio::join!(
        store.start_accept_effect(record.id, claim_id),
        store.deny_not_started_claim(
            record.id,
            claim_id,
            test_decision(KnockStatus::Denied, "reviewer")
        )
    );
    match (start.unwrap(), deny) {
        (true, Err(StoreError::KnockDecisionUnavailable)) => {
            assert_eq!(store.get_knock(record.id).await.unwrap().unwrap(), record);
        }
        (false, Ok(denied)) => assert_eq!(denied.status, KnockStatus::Denied),
        outcome => panic!("unexpected start/denial outcome: {outcome:?}"),
    }
}
