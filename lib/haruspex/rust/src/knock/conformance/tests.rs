use std::sync::Arc;

use super::memory::MemoryKnockStore;
use super::sqlite::SqliteKnockStore;
use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
use crate::error::StoreError;
use uuid::Uuid;

#[path = "races/tests.rs"]
mod races;

fn decision(outcome: KnockStatus, actor: &str, at: i64) -> KnockDecision {
    KnockDecision {
        by_node_id: actor.to_string(),
        outcome,
        granted_role: None,
        at,
    }
}

async fn create(store: &dyn KnockStore, node: &str, at: i64) -> KnockRecord {
    store
        .create_knock(
            node,
            KnockDirection::Inbound,
            KnockScope::Browse,
            String::new(),
            at,
            None,
        )
        .await
        .unwrap()
}

async fn common_contract(store: Arc<dyn KnockStore>) {
    let first = create(store.as_ref(), "peer", 100).await;
    let existing = store
        .create_knock_with_id(
            first.id,
            "peer",
            KnockDirection::Inbound,
            KnockScope::Browse,
            "retry content".to_string(),
            101,
            3_600,
            None,
        )
        .await
        .unwrap();
    assert_eq!(existing, first);
    assert!(matches!(
        store
            .create_knock(
                "peer",
                KnockDirection::Inbound,
                KnockScope::Browse,
                String::new(),
                101,
                None,
            )
            .await,
        Err(StoreError::Conflict(_))
    ));
    let mut imported = first.clone();
    imported.id = Uuid::new_v4();
    assert!(!store.merge_knock(imported.clone()).await.unwrap());
    assert_eq!(store.list_pending().await.unwrap(), vec![first.clone()]);

    let claim = store
        .claim_decision(first.id, decision(KnockStatus::Accepted, "first", 102))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        store
            .claim_decision(first.id, decision(KnockStatus::Accepted, "second", 103))
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    assert!(matches!(
        store
            .reject_decision(first.id, decision(KnockStatus::Denied, "second", 103))
            .await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    assert!(matches!(
        store.delete_knock(first.id).await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    assert!(store
        .complete_decision(first.id, claim, None)
        .await
        .is_err());
    assert!(!store
        .start_accept_effect(first.id, Uuid::new_v4())
        .await
        .unwrap());
    assert!(store.start_accept_effect(first.id, claim).await.unwrap());
    assert!(!store.start_accept_effect(first.id, claim).await.unwrap());
    assert!(matches!(
        store.delete_knock(first.id).await,
        Err(StoreError::KnockDecisionUnavailable)
    ));
    let accepted = store
        .complete_decision(first.id, claim, Some("member".to_string()))
        .await
        .unwrap();
    assert_eq!(accepted.status, KnockStatus::Accepted);
    assert_eq!(accepted.processed_by.as_deref(), Some("first"));
    assert_eq!(accepted.decisions.len(), 1);
    assert_eq!(
        accepted.decisions[0].granted_role.as_deref(),
        Some("member")
    );
    assert_eq!(
        store
            .create_knock_with_id(
                first.id,
                "peer",
                KnockDirection::Inbound,
                KnockScope::Browse,
                "another retry".to_string(),
                999,
                3_600,
                None,
            )
            .await
            .unwrap(),
        accepted
    );
    assert!(store
        .complete_decision(first.id, claim, None)
        .await
        .is_err());
    assert!(store.list_pending().await.unwrap().is_empty());
    assert_eq!(store.find_by_node_id("peer").await.unwrap(), Some(accepted));
    store.delete_knock(first.id).await.unwrap();
    assert!(store.get_knock(first.id).await.unwrap().is_none());
    assert!(matches!(
        store.merge_knock(first.clone()).await,
        Err(StoreError::DeletedKnockId)
    ));
    assert!(store.merge_knock(imported).await.unwrap());

    let outbound = store
        .create_knock(
            "remote",
            KnockDirection::Outbound,
            KnockScope::Browse,
            String::new(),
            200,
            None,
        )
        .await
        .unwrap();
    assert!(store
        .claim_decision(outbound.id, decision(KnockStatus::Accepted, "peer", 201))
        .await
        .is_err());
    let mut invalid = decision(KnockStatus::Denied, "peer", 201);
    invalid.granted_role = Some("admin".to_string());
    assert!(store.record_decision(outbound.id, invalid).await.is_err());
    let denied = store
        .record_decision(outbound.id, decision(KnockStatus::Denied, "peer", 201))
        .await
        .unwrap();
    assert_eq!(denied.status, KnockStatus::Denied);
    assert_eq!(denied.decisions.len(), 1);
    assert!(store
        .record_decision(outbound.id, decision(KnockStatus::Accepted, "peer", 202))
        .await
        .is_err());
}

async fn retry_contract(store: Arc<dyn KnockStore>) {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../fixtures/knock/retry-policy.json")).unwrap();
    for (index, case) in cases.into_iter().enumerate() {
        let node = format!("retry-{index}");
        let interval = case["retry_hours"].as_i64().unwrap() * 3_600;
        let elapsed = case["elapsed_seconds"].as_i64().unwrap();
        let allowed = case["allowed"].as_bool().unwrap();
        let first = create(store.as_ref(), &node, 1_000).await;
        store
            .reject_decision(first.id, decision(KnockStatus::Denied, "admin", 1_000))
            .await
            .unwrap()
            .unwrap();
        let retry = store
            .create_knock_with_id(
                Uuid::new_v4(),
                &node,
                KnockDirection::Inbound,
                KnockScope::Browse,
                String::new(),
                1_000 + elapsed,
                interval,
                None,
            )
            .await;
        assert_eq!(retry.is_ok(), allowed, "retry fixture {index}");
        assert_eq!(
            store.get_knock(first.id).await.unwrap().unwrap().status,
            KnockStatus::Denied
        );
    }
}

async fn malformed_history_contract(store: Arc<dyn KnockStore>) {
    for (node, actor, at) in [("bad-time", "admin", -1), ("bad-actor", "", 1)] {
        let first = create(store.as_ref(), node, 1).await;
        store
            .reject_decision(first.id, decision(KnockStatus::Denied, actor, at))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(
            store
                .create_knock_with_id(
                    Uuid::new_v4(),
                    node,
                    KnockDirection::Inbound,
                    KnockScope::Browse,
                    String::new(),
                    200_000,
                    3_600,
                    None,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));
        let mut imported = first;
        imported.id = Uuid::new_v4();
        assert!(matches!(
            store.merge_knock(imported).await,
            Err(StoreError::Conflict(_))
        ));
    }

    let rows = store.list_all().await.unwrap();
    assert!(rows
        .windows(2)
        .all(|pair| pair[0].created_at >= pair[1].created_at));
}

async fn concurrent_contract(store: Arc<dyn KnockStore>) {
    let record = create(store.as_ref(), "race", 300).await;
    let id = record.id;
    let barrier = Arc::new(tokio::sync::Barrier::new(3));
    let accepting = {
        let store = Arc::clone(&store);
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            store
                .claim_decision(id, decision(KnockStatus::Accepted, "accept", 301))
                .await
        })
    };
    let rejecting = {
        let store = Arc::clone(&store);
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            store
                .reject_decision(id, decision(KnockStatus::Denied, "reject", 302))
                .await
        })
    };
    barrier.wait().await;
    let accepted = accepting.await.unwrap();
    let rejected = rejecting.await.unwrap();
    let claim_won = matches!(&accepted, Ok(Some(_)));
    let reject_won = matches!(&rejected, Ok(Some(_)));
    assert_ne!(claim_won, reject_won);
    if claim_won {
        assert!(matches!(
            rejected,
            Ok(None) | Err(StoreError::KnockDecisionUnavailable)
        ));
        let claim_id = accepted.unwrap().unwrap();
        assert!(store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        let result = store
            .complete_decision(record.id, claim_id, None)
            .await
            .unwrap();
        assert_eq!(result.status, KnockStatus::Accepted);
    } else {
        assert!(matches!(
            accepted,
            Ok(None) | Err(StoreError::KnockDecisionUnavailable)
        ));
        assert_eq!(
            store.get_knock(record.id).await.unwrap().unwrap().status,
            KnockStatus::Denied
        );
    }
}

async fn configured_contract(store: Arc<dyn KnockStore>, allowed: bool) {
    let first = create(store.as_ref(), "configured-create", 1_000).await;
    store
        .reject_decision(first.id, decision(KnockStatus::Denied, "admin", 1_000))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        store
            .create_knock(
                "configured-create",
                KnockDirection::Inbound,
                KnockScope::Browse,
                String::new(),
                8_200,
                None,
            )
            .await
            .is_ok(),
        allowed
    );

    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let prior = create(store.as_ref(), "configured-merge", now - 7_200).await;
    store
        .reject_decision(
            prior.id,
            decision(KnockStatus::Denied, "admin", now - 7_200),
        )
        .await
        .unwrap()
        .unwrap();
    let mut incoming = prior;
    incoming.id = Uuid::new_v4();
    assert_eq!(store.merge_knock(incoming).await.is_ok(), allowed);
}

/// a pending inbound knock's text can be replaced; a decided or outbound one cannot.
async fn replace_text_contract(store: Arc<dyn KnockStore>) {
    let pending = create(store.as_ref(), "replace-peer", 100).await;
    let card = Some(serde_json::json!({ "app": "garden", "bio": "full" }));
    assert!(store
        .replace_pending_text(pending.id, "full text".into(), card.clone())
        .await
        .unwrap());
    let row = store.get_knock(pending.id).await.unwrap().unwrap();
    assert_eq!((row.message.as_str(), row.metadata), ("full text", card));
    assert!(!store
        .replace_pending_text(Uuid::new_v4(), "x".into(), None)
        .await
        .unwrap());
    store
        .reject_decision(pending.id, decision(KnockStatus::Denied, "host", 101))
        .await
        .unwrap();
    assert!(!store
        .replace_pending_text(pending.id, "later".into(), None)
        .await
        .unwrap());
    let outbound = store
        .create_knock(
            "replace-host",
            KnockDirection::Outbound,
            KnockScope::Browse,
            String::new(),
            100,
            None,
        )
        .await
        .unwrap();
    assert!(!store
        .replace_pending_text(outbound.id, "x".into(), None)
        .await
        .unwrap());
}

async fn run_suite(store: Arc<dyn KnockStore>) {
    common_contract(Arc::clone(&store)).await;
    retry_contract(Arc::clone(&store)).await;
    malformed_history_contract(Arc::clone(&store)).await;
    replace_text_contract(Arc::clone(&store)).await;
    concurrent_contract(store).await;
}

#[tokio::test]
async fn memory_knock_store_conformance() {
    run_suite(Arc::new(MemoryKnockStore::new())).await;
}

#[tokio::test]
async fn sqlite_knock_store_conformance() {
    run_suite(Arc::new(SqliteKnockStore::new(
        crate::sqlite::test_pool().await,
    )))
    .await;
}

#[tokio::test]
async fn configured_memory_and_sqlite_apply_the_same_retry_policy() {
    for (hours, allowed) in [(1, true), (48, false)] {
        let memory = MemoryKnockStore::new()
            .with_retry_after_hours(hours)
            .unwrap();
        let sqlite = SqliteKnockStore::new(crate::sqlite::test_pool().await)
            .with_retry_after_hours(hours)
            .unwrap();
        configured_contract(Arc::new(memory), allowed).await;
        configured_contract(Arc::new(sqlite), allowed).await;
    }
    assert!(MemoryKnockStore::new().with_retry_after_hours(0).is_err());
    assert!(MemoryKnockStore::new().with_retry_after_hours(721).is_err());
}
