use super::super::*;
use crate::knock::{
    KnockDecision, KnockDirection, KnockScope, KnockStatus, KnockStore, ManagedKnockStore,
};
use uuid::Uuid;

fn denial(at: i64) -> KnockDecision {
    KnockDecision {
        by_node_id: "admin".to_string(),
        outcome: KnockStatus::Denied,
        granted_role: None,
        at,
    }
}

#[tokio::test]
async fn configured_retry_matches_shared_fixture_for_all_entry_points() {
    let cases: Vec<serde_json::Value> =
        serde_json::from_str(include_str!("../../../../fixtures/knock/retry-policy.json")).unwrap();
    for case in cases {
        let hours = case["retry_hours"].as_u64().unwrap() as u32;
        let elapsed = case["elapsed_seconds"].as_i64().unwrap();
        let allowed = case["allowed"].as_bool().unwrap();
        for mode in ["create", "merge", "managed"] {
            let store = SqliteKnockStore::new(crate::sqlite::test_pool().await)
                .with_retry_after_hours(hours)
                .unwrap();
            let first = if mode == "managed" {
                store.submit("peer", "alice", "", 1_000).await.unwrap().0
            } else {
                store
                    .create_knock(
                        "peer",
                        KnockDirection::Inbound,
                        KnockScope::Browse,
                        String::new(),
                        1_000,
                        None,
                    )
                    .await
                    .unwrap()
            };
            store
                .reject_decision(first.id, denial(1_000))
                .await
                .unwrap()
                .unwrap();
            let now = 1_000 + elapsed;
            let result = match mode {
                "create" => store
                    .create_knock(
                        "peer",
                        KnockDirection::Inbound,
                        KnockScope::Browse,
                        String::new(),
                        now,
                        None,
                    )
                    .await
                    .is_ok(),
                "merge" => {
                    let mut imported = first.clone();
                    imported.id = Uuid::new_v4();
                    store
                        .merge_knock_inner(imported, MergeClock::Fixed(now))
                        .await
                        .is_ok()
                }
                "managed" => store.submit("peer", "alice", "", now).await.unwrap().1,
                _ => unreachable!(),
            };
            assert_eq!(result, allowed, "{mode}: {hours} hours, {elapsed} seconds");
            assert_eq!(
                store.get_knock(first.id).await.unwrap().unwrap().status,
                KnockStatus::Denied
            );
        }
    }
}

#[tokio::test]
async fn merge_uses_the_configured_policy_with_the_database_clock() {
    for (hours, allowed) in [(1, true), (48, false)] {
        let pool = crate::sqlite::test_pool().await;
        let now: i64 = sqlx::query_scalar("SELECT unixepoch()")
            .fetch_one(&pool)
            .await
            .unwrap();
        let store = SqliteKnockStore::new(pool)
            .with_retry_after_hours(hours)
            .unwrap();
        let first = store
            .create_knock(
                "peer",
                KnockDirection::Inbound,
                KnockScope::Browse,
                String::new(),
                now - 7_200,
                None,
            )
            .await
            .unwrap();
        store
            .reject_decision(first.id, denial(now - 7_200))
            .await
            .unwrap()
            .unwrap();
        let mut imported = first;
        imported.id = Uuid::new_v4();
        assert_eq!(store.merge_knock(imported).await.is_ok(), allowed);
    }
}

#[tokio::test]
async fn configured_retry_rejects_out_of_range_hours() {
    let pool = crate::sqlite::test_pool().await;
    assert!(SqliteKnockStore::new(pool.clone())
        .with_retry_after_hours(0)
        .is_err());
    assert!(SqliteKnockStore::new(pool.clone())
        .with_retry_after_hours(721)
        .is_err());
    assert!(SqliteKnockStore::new(pool)
        .with_retry_after_hours(720)
        .is_ok());
}

#[tokio::test]
async fn stable_creation_rejects_a_negative_interval_without_changing_history() {
    let store = SqliteKnockStore::new(crate::sqlite::test_pool().await);
    let id = Uuid::new_v4();
    assert!(matches!(
        store
            .create_knock_with_id(
                id,
                "peer",
                KnockDirection::Inbound,
                KnockScope::Browse,
                String::new(),
                100,
                -1,
                None,
            )
            .await,
        Err(StoreError::Conflict(_))
    ));
    assert!(store.get_knock(id).await.unwrap().is_none());
}
