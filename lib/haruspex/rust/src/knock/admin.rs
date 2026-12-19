//! checked knock administration over the knock, account and device tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::managed::{
    AcceptKnock, AcceptedKnock, KnockManagementError, KnockWithPeer, ManagedKnockStore,
    MAX_KNOCK_MESSAGE_CHARS,
};
use super::sqlite::{
    ensure_inbound_decision_ready_on, get_knock_on, record_decision_on, SqliteKnockStore,
};
use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
use crate::account::admin::register_on;
use crate::account::sqlite::get_on;
use crate::device::sqlite::{assignable_account, find_device, link_on};
use crate::error::StoreError;

fn store(error: sqlx::Error) -> KnockManagementError {
    KnockManagementError::Store(error.into())
}

async fn begin(
    pool: &sqlx::SqlitePool,
) -> Result<sqlx::Transaction<'static, sqlx::Sqlite>, KnockManagementError> {
    pool.begin_with("BEGIN IMMEDIATE").await.map_err(store)
}

/// a knock that is still waiting for a decision.
async fn pending_on(
    connection: &mut SqliteConnection,
    knock_id: Uuid,
) -> Result<KnockRecord, KnockManagementError> {
    let record = get_knock_on(connection, knock_id)
        .await?
        .ok_or(KnockManagementError::NotFound)?;
    if record.status != KnockStatus::Pending {
        return Err(KnockManagementError::AlreadyProcessed);
    }
    Ok(record)
}

fn decision(admin: &str, outcome: KnockStatus, role: Option<&str>, now: i64) -> KnockDecision {
    KnockDecision {
        by_node_id: admin.to_string(),
        outcome,
        granted_role: role.map(str::to_string),
        at: now,
    }
}

fn requested_username(record: &KnockRecord) -> Option<String> {
    match &record.scope {
        KnockScope::Account { requested_username } => requested_username.clone(),
        KnockScope::Browse | KnockScope::Resource { .. } => None,
    }
}

#[async_trait]
impl ManagedKnockStore for SqliteKnockStore {
    async fn submit(
        &self,
        node_id: &str,
        username: &str,
        message: &str,
        now: i64,
    ) -> Result<(KnockRecord, bool), KnockManagementError> {
        if message.chars().count() > MAX_KNOCK_MESSAGE_CHARS {
            return Err(KnockManagementError::MessageTooLong);
        }
        if username.is_empty() {
            return Err(KnockManagementError::UsernameRequired);
        }
        if let Some(existing) = self.find_by_node_id(node_id).await? {
            return Ok((existing, false));
        }
        let scope = KnockScope::Account {
            requested_username: Some(username.to_string()),
        };
        match self
            .create_knock(
                node_id,
                KnockDirection::Inbound,
                scope,
                message.to_string(),
                now,
                None,
            )
            .await
        {
            Ok(record) => Ok((record, true)),
            // a concurrent knock from the same node won the race
            Err(StoreError::Conflict(_)) => self
                .find_by_node_id(node_id)
                .await?
                .map(|record| (record, false))
                .ok_or(KnockManagementError::Store(StoreError::NotFound)),
            Err(error) => Err(error.into()),
        }
    }

    async fn status_for_node(
        &self,
        node_id: &str,
    ) -> Result<Option<KnockStatus>, KnockManagementError> {
        Ok(self
            .find_by_node_id(node_id)
            .await?
            .map(|record| record.status))
    }

    async fn list(&self, include_all: bool) -> Result<Vec<KnockWithPeer>, KnockManagementError> {
        let mut records = if include_all {
            self.list_all().await?
        } else {
            self.list_pending().await?
        };
        records.sort_by_key(|record| std::cmp::Reverse(record.created_at));
        let mut connection = self.pool.acquire().await.map_err(store)?;
        let mut listed = Vec::with_capacity(records.len());
        for record in records {
            let device = find_device(&mut connection, &record.node_id).await?;
            let owner = match &device {
                Some(device) => get_on(&mut connection, device.identity_id).await?,
                None => None,
            };
            let from_deleted_peer = device.as_ref().is_some_and(|d| d.deleted_at.is_some())
                || owner.as_ref().is_some_and(|a| a.deleted_at.is_some());
            let deleted_account_username = owner
                .filter(|_| from_deleted_peer)
                .map(|account| account.username);
            listed.push(KnockWithPeer {
                record,
                from_deleted_peer,
                deleted_account_username,
            });
        }
        Ok(listed)
    }

    async fn accept(
        &self,
        knock_id: Uuid,
        request: &AcceptKnock,
        admin: &str,
        now: i64,
    ) -> Result<AcceptedKnock, KnockManagementError> {
        let mut tx = begin(&self.pool).await?;
        let record = pending_on(&mut tx, knock_id).await?;
        ensure_inbound_decision_ready_on(&mut tx, knock_id).await?;

        let held = find_device(&mut tx, &record.node_id).await?;
        let owner = match &held {
            Some(device) => get_on(&mut tx, device.identity_id).await?,
            None => None,
        };
        if let (Some(device), Some(owner)) = (&held, &owner) {
            if device.deleted_at.is_some() || owner.deleted_at.is_some() {
                return Err(KnockManagementError::DeletedPeer {
                    username: owner.username.clone(),
                });
            }
        }

        let (account, created_account) = match request.link_account {
            Some(id) => (assignable_account(&mut tx, id).await?, false),
            None => {
                if owner.is_some() {
                    return Err(crate::device::DeviceManagementError::NodeAlreadyRegistered.into());
                }
                let username = request
                    .username
                    .clone()
                    .or_else(|| requested_username(&record))
                    .filter(|name| !name.is_empty())
                    .ok_or(KnockManagementError::UsernameRequired)?;
                (
                    register_on(&mut tx, &username, request.role, now).await?,
                    true,
                )
            }
        };
        link_on(&mut tx, account.id, &record.node_id, None, now).await?;
        record_decision_on(
            &mut tx,
            knock_id,
            &decision(
                admin,
                KnockStatus::Accepted,
                Some(account.role.as_str()),
                now,
            ),
        )
        .await?;
        let record = get_knock_on(&mut tx, knock_id)
            .await?
            .ok_or(KnockManagementError::NotFound)?;
        tx.commit().await.map_err(store)?;
        Ok(AcceptedKnock {
            record,
            account,
            created_account,
        })
    }

    async fn reject(
        &self,
        knock_id: Uuid,
        admin: &str,
        now: i64,
    ) -> Result<KnockRecord, KnockManagementError> {
        let mut tx = begin(&self.pool).await?;
        pending_on(&mut tx, knock_id).await?;
        ensure_inbound_decision_ready_on(&mut tx, knock_id).await?;
        record_decision_on(
            &mut tx,
            knock_id,
            &decision(admin, KnockStatus::Denied, None, now),
        )
        .await?;
        let record = get_knock_on(&mut tx, knock_id)
            .await?
            .ok_or(KnockManagementError::NotFound)?;
        tx.commit().await.map_err(store)?;
        Ok(record)
    }

    async fn reject_all(&self, admin: &str, now: i64) -> Result<u64, KnockManagementError> {
        let mut tx = begin(&self.pool).await?;
        let pending: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM knockz WHERE status = 'pending' AND deleted_at IS NULL ORDER BY created_at ASC",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(store)?;
        let mut rejected = 0;
        for id in pending {
            let Ok(id) = Uuid::parse_str(&id) else {
                continue;
            };
            ensure_inbound_decision_ready_on(&mut tx, id).await?;
            record_decision_on(
                &mut tx,
                id,
                &decision(admin, KnockStatus::Denied, None, now),
            )
            .await?;
            rejected += 1;
        }
        tx.commit().await.map_err(store)?;
        Ok(rejected)
    }

    async fn delete(&self, knock_id: Uuid) -> Result<(), KnockManagementError> {
        match self.delete_knock(knock_id).await {
            Err(StoreError::NotFound) => Err(KnockManagementError::NotFound),
            other => Ok(other?),
        }
    }
}

#[cfg(test)]
mod tests {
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
        let devices: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM device_nodez WHERE node_id = ?1")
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

        let accounts: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM identityz WHERE username = 'unavailable-user'",
        )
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
            (
                Err(KnockManagementError::Store(StoreError::KnockDecisionUnavailable)),
                Ok(Some(_)),
            ) => {
                let accounts: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM identityz WHERE username = 'racing-user'",
                )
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
        let catalog = include_str!("../../i18n/en-US/haruspex.ftl");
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
}
