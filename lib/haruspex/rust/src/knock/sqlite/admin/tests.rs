use super::*;
use crate::account::sqlite::SqliteAccountStore;
use crate::account::ManagedAccountStore;
use crate::acl::Role;
use crate::api::knocks::{KnockApi, KnockEvents, KnockRequest, ProcessKnockRequest};
use crate::device::sqlite::SqliteDeviceStore;
use crate::device::{DeviceManagementError, ManagedDeviceStore};
use std::sync::atomic::{AtomicUsize, Ordering};

fn node(c: char) -> String {
    c.to_string().repeat(64)
}

struct World {
    knocks: SqliteKnockStore,
    accounts: SqliteAccountStore,
    devices: SqliteDeviceStore,
    root: crate::account::Account,
    alice: crate::account::Account,
}

async fn world() -> World {
    let pool = crate::sqlite::test_pool().await;
    let accounts = SqliteAccountStore::new(pool.clone());
    let root = accounts.bootstrap_root("freqroot", 1).await.unwrap();
    let alice = accounts
        .create_account("alice", Role::Member, 2)
        .await
        .unwrap();
    World {
        knocks: SqliteKnockStore::new(pool.clone()),
        devices: SqliteDeviceStore::new(pool),
        accounts,
        root,
        alice,
    }
}

fn accept(role: Role) -> AcceptKnock {
    AcceptKnock {
        link_account: None,
        username: None,
        role,
    }
}

#[derive(Default)]
struct Events {
    accepted: AtomicUsize,
}

impl KnockEvents for Events {
    fn created(&self, _: &KnockRequest) {}

    fn accepted(&self, _: &KnockRequest) {
        self.accepted.fetch_add(1, Ordering::SeqCst);
    }
}

#[tokio::test]
async fn submit_checks_input_and_returns_the_existing_knock() {
    let w = world().await;
    assert!(matches!(
        w.knocks.submit(&node('a'), "", "hi", 10).await,
        Err(KnockManagementError::UsernameRequired)
    ));
    assert!(matches!(
        w.knocks
            .submit(&node('a'), "bob", &"x".repeat(513), 10)
            .await,
        Err(KnockManagementError::MessageTooLong)
    ));
    let (first, created) = w.knocks.submit(&node('a'), "bob", "hi", 10).await.unwrap();
    assert!(created);
    let (again, created) = w
        .knocks
        .submit(&node('a'), "other", "again", 11)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(again.id, first.id);
    assert_eq!(
        w.knocks.status_for_node(&node('a')).await.unwrap(),
        Some(KnockStatus::Pending)
    );
    assert_eq!(w.knocks.status_for_node(&node('z')).await.unwrap(), None);
}

#[tokio::test]
async fn denied_account_knock_retries_only_after_one_day() {
    let w = world().await;
    let (first, created) = w
        .knocks
        .submit(&node('a'), "alice", "hi", 10)
        .await
        .unwrap();
    assert!(created);
    w.knocks.reject(first.id, "admin", 100).await.unwrap();

    let (early, created) = w
        .knocks
        .submit(&node('a'), "alice", "retry", 86_499)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(early.id, first.id);

    let (later, created) = w
        .knocks
        .submit(&node('a'), "alice", "retry", 86_500)
        .await
        .unwrap();
    assert!(created);
    assert_ne!(later.id, first.id);
    assert_eq!(later.status, KnockStatus::Pending);
}

#[tokio::test]
async fn account_submit_ignores_unrelated_outbound_and_resource_history() {
    let w = world().await;
    let node_id = node('a');
    w.knocks
        .create_knock(
            &node_id,
            KnockDirection::Outbound,
            KnockScope::Account {
                requested_username: Some("other".to_string()),
            },
            "outbound".to_string(),
            5,
            None,
        )
        .await
        .unwrap();
    w.knocks
        .create_knock(
            &node_id,
            KnockDirection::Inbound,
            KnockScope::Resource {
                resource_id: "doc-a".to_string(),
                requested_role: None,
            },
            "resource".to_string(),
            6,
            None,
        )
        .await
        .unwrap();
    let (record, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "account", 10, 30)
        .await
        .unwrap();
    assert!(created);
    assert_eq!(record.node_id, node_id);
    assert_eq!(record.direction, KnockDirection::Inbound);
}

#[tokio::test]
async fn configurable_retry_is_atomic_for_second_denial_and_concurrent_submissions() {
    let w = world().await;
    let node_id = node('a');
    let (first, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "first", 10, 3)
        .await
        .unwrap();
    assert!(created);
    w.knocks.reject(first.id, "admin", 20).await.unwrap();

    let (early, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "early", 22, 3)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(early.id, first.id);

    let (second, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "second", 23, 3)
        .await
        .unwrap();
    assert!(created);
    assert_ne!(second.id, first.id);
    w.knocks.reject(second.id, "admin", 30).await.unwrap();

    let (a, b) = tokio::join!(
        w.knocks
            .submit_with_retry(&node_id, "alice", "concurrent-a", 33, 3),
        w.knocks
            .submit_with_retry(&node_id, "alice", "concurrent-b", 33, 3),
    );
    let values = [a, b];
    let created_count = values
        .iter()
        .filter(|value| value.as_ref().is_ok_and(|(_, created)| *created))
        .count();
    assert_eq!(created_count, 1);
    let records: Vec<KnockRecord> = values
        .into_iter()
        .filter_map(|value| value.ok())
        .map(|(record, _)| record)
        .collect();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].id, records[1].id);
}

#[tokio::test]
async fn pending_account_submission_is_node_owned_across_distinct_usernames() {
    let w = world().await;
    let node_id = node('a');
    let (alice, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "first", 10, 3)
        .await
        .unwrap();
    assert!(created);
    let (same, created) = w
        .knocks
        .submit_with_retry(&node_id, "bob", "different", 11, 3)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(same.id, alice.id);
    assert_eq!(same.message, "first");
}

#[tokio::test]
async fn retry_window_error_is_not_reported_as_created() {
    let w = world().await;
    let node_id = node('a');
    let (first, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "first", 10, 30)
        .await
        .unwrap();
    assert!(created);
    w.knocks.reject(first.id, "admin", 20).await.unwrap();
    let (early, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "early", 49, 30)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(early.id, first.id);
    assert_eq!(early.status, KnockStatus::Denied);
}

#[tokio::test]
async fn malformed_denied_account_record_fails_closed() {
    let w = world().await;
    let node_id = node('a');
    let (first, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "first", 10, 30)
        .await
        .unwrap();
    assert!(created);
    w.knocks.reject(first.id, "admin", 20).await.unwrap();
    sqlx::query("UPDATE knockz SET processed_at = NULL WHERE id = ?1")
        .bind(first.id.to_string())
        .execute(&w.knocks.pool)
        .await
        .unwrap();

    assert!(matches!(
        w.knocks
            .submit_with_retry(&node_id, "alice", "retry", 100, 30)
            .await,
        Err(KnockManagementError::Store(StoreError::Conflict(_)))
    ));
}

#[tokio::test]
async fn invalid_account_history_uuid_fails_closed() {
    let w = world().await;
    let node_id = node('a');
    let (account, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "account", 10, 30)
        .await
        .unwrap();
    assert!(created);
    sqlx::query("UPDATE knockz SET id = 'not-a-uuid' WHERE id = ?1")
        .bind(account.id.to_string())
        .execute(&w.knocks.pool)
        .await
        .unwrap();

    assert!(matches!(
        w.knocks
            .submit_with_retry(&node_id, "alice", "retry", 100, 30)
            .await,
        Err(KnockManagementError::Store(StoreError::Conflict(_)))
    ));
}

#[tokio::test]
async fn older_pending_account_history_is_not_hidden_by_newer_denial() {
    let w = world().await;
    let node_id = node('a');
    let old_id = Uuid::from_u128(1);
    let new_id = Uuid::from_u128(2);
    w.knocks
        .create_knock_with_id(
            old_id,
            &node_id,
            KnockDirection::Inbound,
            KnockScope::Account {
                requested_username: Some("alice".to_string()),
            },
            "old pending".to_string(),
            10,
            30,
            None,
        )
        .await
        .unwrap();
    let newer = w
        .knocks
        .create_knock_with_id(
            new_id,
            &node_id,
            KnockDirection::Inbound,
            KnockScope::Account {
                requested_username: Some("bob".to_string()),
            },
            "new denied".to_string(),
            20,
            30,
            None,
        )
        .await
        .unwrap();
    w.knocks.reject(newer.id, "admin", 30).await.unwrap();

    let (record, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "retry", 31, 30)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(record.id, old_id);
    assert_eq!(record.status, KnockStatus::Pending);
}

#[tokio::test]
async fn denied_account_timestamp_ties_use_id_order() {
    let w = world().await;
    let node_id = node('a');
    let low_id = Uuid::from_u128(10);
    let high_id = Uuid::from_u128(20);
    for (id, username) in [(low_id, "low"), (high_id, "high")] {
        w.knocks
            .create_knock_with_id(
                id,
                &node_id,
                KnockDirection::Inbound,
                KnockScope::Account {
                    requested_username: Some(username.to_string()),
                },
                "denied".to_string(),
                10,
                30,
                None,
            )
            .await
            .unwrap();
        w.knocks.reject(id, "admin", 20).await.unwrap();
    }

    let (record, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "retry", 49, 30)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(record.id, high_id);
    assert_eq!(record.status, KnockStatus::Denied);
}

#[tokio::test]
async fn latest_account_history_is_not_hidden_by_resource_or_outbound_history() {
    let w = world().await;
    let node_id = node('a');
    let (account, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "account", 10, 30)
        .await
        .unwrap();
    assert!(created);
    w.knocks.reject(account.id, "admin", 20).await.unwrap();
    w.knocks
        .create_knock(
            &node_id,
            KnockDirection::Inbound,
            KnockScope::Resource {
                resource_id: "doc-a".to_string(),
                requested_role: None,
            },
            "resource".to_string(),
            100,
            None,
        )
        .await
        .unwrap();
    w.knocks
        .create_knock(
            &node_id,
            KnockDirection::Outbound,
            KnockScope::Browse,
            "outbound".to_string(),
            200,
            None,
        )
        .await
        .unwrap();

    let (early, created) = w
        .knocks
        .submit_with_retry(&node_id, "alice", "retry", 49, 30)
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(early.id, account.id);
}

#[tokio::test]
async fn database_failure_does_not_become_a_successful_submission() {
    let pool = crate::sqlite::test_pool().await;
    let store = SqliteKnockStore::new(pool);
    store.pool.close().await;
    assert!(matches!(
        store
            .submit_with_retry(&node('a'), "alice", "hello", 10, 30)
            .await,
        Err(KnockManagementError::Store(StoreError::Database(_)))
    ));
}

#[tokio::test]
async fn accepting_creates_the_account_and_links_the_device_together() {
    let w = world().await;
    let (knock, _) = w.knocks.submit(&node('a'), "bob", "hi", 10).await.unwrap();
    let accepted = w
        .knocks
        .accept(knock.id, &accept(Role::Viewer), "admin-node", 20)
        .await
        .unwrap();
    assert!(accepted.created_account);
    assert_eq!(accepted.account.username, "bob");
    assert_eq!(accepted.account.role, Role::Viewer);
    assert_eq!(accepted.record.status, KnockStatus::Accepted);
    assert_eq!(accepted.record.processed_by.as_deref(), Some("admin-node"));
    assert_eq!(
        w.devices
            .list_for_account(accepted.account.id, false)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(matches!(
        w.knocks
            .accept(knock.id, &accept(Role::Viewer), "admin-node", 21)
            .await,
        Err(KnockManagementError::AlreadyProcessed)
    ));
}

#[tokio::test]
async fn accepting_can_link_an_existing_account_but_never_root() {
    let w = world().await;
    let (knock, _) = w.knocks.submit(&node('a'), "bob", "hi", 10).await.unwrap();
    let root_link = AcceptKnock {
        link_account: Some(w.root.id),
        ..accept(Role::Member)
    };
    assert!(matches!(
        w.knocks.accept(knock.id, &root_link, "admin", 20).await,
        Err(KnockManagementError::Device(
            DeviceManagementError::RootProtected
        ))
    ));
    let link = AcceptKnock {
        link_account: Some(w.alice.id),
        ..accept(Role::Member)
    };
    let accepted = w.knocks.accept(knock.id, &link, "admin", 21).await.unwrap();
    assert!(!accepted.created_account);
    assert_eq!(accepted.account.id, w.alice.id);
}

#[tokio::test]
async fn a_failed_accept_changes_nothing() {
    let w = world().await;
    let (knock, _) = w
        .knocks
        .submit(&node('a'), "alice", "hi", 10)
        .await
        .unwrap();
    assert!(matches!(
        w.knocks
            .accept(knock.id, &accept(Role::Member), "admin", 20)
            .await,
        Err(KnockManagementError::Account(
            crate::account::AccountManagementError::UsernameTaken
        ))
    ));
    assert_eq!(
        w.knocks.get_knock(knock.id).await.unwrap().unwrap().status,
        KnockStatus::Pending
    );
    assert!(matches!(
        w.knocks
            .accept(
                knock.id,
                &AcceptKnock {
                    role: Role::Root,
                    ..accept(Role::Member)
                },
                "admin",
                21
            )
            .await,
        Err(KnockManagementError::Account(
            crate::account::AccountManagementError::RootNotGrantable
        ))
    ));
    assert!(matches!(
        w.knocks
            .accept(Uuid::new_v4(), &accept(Role::Member), "admin", 22)
            .await,
        Err(KnockManagementError::NotFound)
    ));
}

#[tokio::test]
async fn guarded_acceptance_rolls_back_account_and_device_writes() {
    let w = world().await;
    let (knock, _) = w
        .knocks
        .submit(&node('a'), "rollback-user", "hi", 10)
        .await
        .unwrap();
    sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
        .bind(knock.id.to_string())
        .execute(&w.knocks.pool)
        .await
        .unwrap();

    assert!(matches!(
        w.knocks
            .accept(knock.id, &accept(Role::Member), "admin", 20)
            .await,
        Err(KnockManagementError::Store(
            StoreError::KnockDecisionUnavailable
        ))
    ));
    let accounts: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM identityz WHERE username = 'rollback-user'")
            .fetch_one(&w.knocks.pool)
            .await
            .unwrap();
    let devices: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM device_nodez WHERE node_id = ?1")
        .bind(&node('a'))
        .fetch_one(&w.knocks.pool)
        .await
        .unwrap();
    assert_eq!(accounts, 0);
    assert_eq!(devices, 0);
    assert_eq!(
        w.knocks.get_knock(knock.id).await.unwrap().unwrap().status,
        KnockStatus::Pending
    );
}

#[tokio::test]
async fn unavailable_acceptance_returns_the_api_error_without_side_effects() {
    let w = world().await;
    let (knock, _) = w
        .knocks
        .submit(&node('a'), "unavailable-user", "hi", 10)
        .await
        .unwrap();
    sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
        .bind(knock.id.to_string())
        .execute(&w.knocks.pool)
        .await
        .unwrap();
    let events = Events::default();
    let api = KnockApi {
        knocks: &w.knocks,
        default_role: Role::Member,
        events: &events,
        retry_after_seconds: 86_400,
    };

    let response = api
        .accept(
            &knock.id.to_string(),
            ProcessKnockRequest {
                username: None,
                role: "member".to_string(),
                user_id: None,
            },
            "admin",
        )
        .await;
    let envelope = serde_json::to_value(response).unwrap();
    assert_eq!(
        envelope["errors"][0]["error_type"],
        "knock_decision_unavailable"
    );
    assert_eq!(
        envelope["errors"][0]["title"],
        "this access request may still be in progress or require review"
    );
    assert_eq!(
        envelope["errors"][0]["detail"],
        "knock decision is held or unavailable"
    );
    assert_eq!(events.accepted.load(Ordering::SeqCst), 0);

    let accounts: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM identityz WHERE username = 'unavailable-user'")
            .fetch_one(&w.knocks.pool)
            .await
            .unwrap();
    let devices: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM device_nodez WHERE node_id = ?1")
        .bind(&node('a'))
        .fetch_one(&w.knocks.pool)
        .await
        .unwrap();
    assert_eq!(accounts, 0);
    assert_eq!(devices, 0);
}

#[tokio::test]
async fn managed_rejection_refuses_an_unavailable_decision() {
    let w = world().await;
    let (knock, _) = w
        .knocks
        .submit(&node('a'), "reject-user", "", 10)
        .await
        .unwrap();
    sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
        .bind(knock.id.to_string())
        .execute(&w.knocks.pool)
        .await
        .unwrap();

    assert!(matches!(
        w.knocks.reject(knock.id, "admin", 20).await,
        Err(KnockManagementError::Store(
            StoreError::KnockDecisionUnavailable
        ))
    ));
    let record = w.knocks.get_knock(knock.id).await.unwrap().unwrap();
    assert_eq!(record.status, KnockStatus::Pending);
    assert!(record.decisions.is_empty());
}

#[tokio::test]
async fn a_concurrent_claim_and_managed_acceptance_have_one_winner() {
    let w = world().await;
    let (knock, _) = w
        .knocks
        .submit(&node('a'), "racing-user", "", 10)
        .await
        .unwrap();
    let request = accept(Role::Member);
    let accept = w.knocks.accept(knock.id, &request, "admin", 20);
    let claim = w.knocks.claim_decision(
        knock.id,
        KnockDecision {
            by_node_id: "claimant".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 20,
        },
    );
    let (accepted, claimed) = tokio::join!(accept, claim);

    match (accepted, claimed) {
        (Ok(accepted), Ok(None)) => {
            assert_eq!(accepted.record.status, KnockStatus::Accepted);
            assert_eq!(accepted.account.username, "racing-user");
        }
        (Err(KnockManagementError::Store(StoreError::KnockDecisionUnavailable)), Ok(Some(_))) => {
            let accounts: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM identityz WHERE username = 'racing-user'")
                    .fetch_one(&w.knocks.pool)
                    .await
                    .unwrap();
            let devices: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM device_nodez WHERE node_id = ?1")
                    .bind(&node('a'))
                    .fetch_one(&w.knocks.pool)
                    .await
                    .unwrap();
            assert_eq!(accounts, 0);
            assert_eq!(devices, 0);
        }
        (accepted, claimed) => {
            panic!("unexpected concurrent outcomes: {accepted:?}, {claimed:?}")
        }
    }
}

#[tokio::test]
async fn nodes_tied_to_deleted_peers_or_active_accounts_are_refused() {
    let w = world().await;
    w.devices
        .link_device(w.alice.id, &node('a'), None, 5)
        .await
        .unwrap();
    let (knock, _) = w
        .knocks
        .submit(&node('a'), "newname", "hi", 10)
        .await
        .unwrap();

    assert!(matches!(
        w.knocks
            .accept(knock.id, &accept(Role::Member), "admin", 20)
            .await,
        Err(KnockManagementError::Device(
            DeviceManagementError::NodeAlreadyRegistered
        ))
    ));

    w.accounts
        .delete_as(w.root.id, w.alice.id, 21)
        .await
        .unwrap();
    match w
        .knocks
        .accept(knock.id, &accept(Role::Member), "admin", 22)
        .await
    {
        Err(KnockManagementError::DeletedPeer { username }) => assert_eq!(username, "alice"),
        other => panic!("expected a deleted peer refusal, got {other:?}"),
    }

    let listed = w.knocks.list(false).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert!(listed[0].from_deleted_peer);
    assert_eq!(listed[0].deleted_account_username.as_deref(), Some("alice"));
    assert_eq!(
        w.knocks.get_knock(knock.id).await.unwrap().unwrap().status,
        KnockStatus::Pending
    );
}

#[tokio::test]
async fn reject_reject_all_and_delete() {
    let w = world().await;
    let (a, _) = w.knocks.submit(&node('a'), "aa", "", 10).await.unwrap();
    w.knocks.submit(&node('b'), "bb", "", 11).await.unwrap();
    let (c, _) = w.knocks.submit(&node('c'), "cc", "", 12).await.unwrap();

    let rejected = w.knocks.reject(a.id, "admin", 20).await.unwrap();
    assert_eq!(rejected.status, KnockStatus::Denied);
    assert!(matches!(
        w.knocks.reject(a.id, "admin", 21).await,
        Err(KnockManagementError::AlreadyProcessed)
    ));

    w.knocks.delete(c.id).await.unwrap();
    assert_eq!(w.knocks.reject_all("admin", 30).await.unwrap(), 1);
    assert!(w.knocks.list(false).await.unwrap().is_empty());
    let all = w.knocks.list(true).await.unwrap();
    assert_eq!(all.len(), 2);
    assert!(all[0].record.created_at >= all[1].record.created_at);

    w.knocks.delete(a.id).await.unwrap();
    assert_eq!(w.knocks.list(true).await.unwrap().len(), 1);
    assert!(matches!(
        w.knocks.delete(a.id).await,
        Err(KnockManagementError::NotFound)
    ));
    let (again, created) = w.knocks.submit(&node('a'), "aa", "", 40).await.unwrap();
    assert!(created);
    assert_ne!(again.id, a.id);
}

#[tokio::test]
async fn reject_all_is_atomic_when_a_batch_contains_quarantined_knocks() {
    let w = world().await;
    let (ready, _) = w
        .knocks
        .submit(&node('a'), "ready-user", "", 10)
        .await
        .unwrap();
    let (quarantined, _) = w
        .knocks
        .submit(&node('b'), "quarantined-user", "", 20)
        .await
        .unwrap();
    sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
        .bind(quarantined.id.to_string())
        .execute(&w.knocks.pool)
        .await
        .unwrap();

    assert!(matches!(
        w.knocks.reject_all("admin", 30).await,
        Err(KnockManagementError::Store(
            StoreError::KnockDecisionUnavailable
        ))
    ));
    let still_ready = w.knocks.get_knock(ready.id).await.unwrap().unwrap();
    assert_eq!(still_ready.status, KnockStatus::Pending);
    assert!(still_ready.decisions.is_empty());
    let state: String =
        sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
            .bind(ready.id.to_string())
            .fetch_one(&w.knocks.pool)
            .await
            .unwrap();
    assert_eq!(state, "ready");
    let still_quarantined = w.knocks.get_knock(quarantined.id).await.unwrap().unwrap();
    assert_eq!(still_quarantined.status, KnockStatus::Pending);
    assert!(still_quarantined.decisions.is_empty());
}

#[test]
fn every_message_key_has_a_fluent_message() {
    let catalog = include_str!("../../../../i18n/en-US/haruspex.ftl");
    for error in [
        KnockManagementError::MessageTooLong,
        KnockManagementError::UsernameRequired,
        KnockManagementError::NotFound,
        KnockManagementError::AlreadyProcessed,
        KnockManagementError::DeletedPeer {
            username: String::new(),
        },
        KnockManagementError::Store(StoreError::NotFound),
        KnockManagementError::Store(StoreError::KnockDecisionUnavailable),
    ] {
        let key = error.message_key();
        assert!(
            catalog
                .lines()
                .any(|line| line.starts_with(&format!("{key} = "))),
            "missing fluent message {key}"
        );
    }
}
