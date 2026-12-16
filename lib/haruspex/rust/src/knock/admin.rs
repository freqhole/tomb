//! checked knock administration over the knock, account and device tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::managed::{
    AcceptKnock, AcceptedKnock, KnockManagementError, KnockWithPeer, ManagedKnockStore,
    MAX_KNOCK_MESSAGE_CHARS,
};
use super::sqlite::{get_knock_on, record_decision_on, SqliteKnockStore};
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
        let pending: Vec<String> =
            sqlx::query_scalar("SELECT id FROM knockz WHERE status = 'pending'")
                .fetch_all(&mut *tx)
                .await
                .map_err(store)?;
        let mut rejected = 0;
        for id in pending {
            let Ok(id) = Uuid::parse_str(&id) else {
                continue;
            };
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
    use crate::device::sqlite::SqliteDeviceStore;
    use crate::device::{DeviceManagementError, ManagedDeviceStore};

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
        w.knocks.submit(&node('c'), "cc", "", 12).await.unwrap();

        let rejected = w.knocks.reject(a.id, "admin", 20).await.unwrap();
        assert_eq!(rejected.status, KnockStatus::Denied);
        assert!(matches!(
            w.knocks.reject(a.id, "admin", 21).await,
            Err(KnockManagementError::AlreadyProcessed)
        ));

        assert_eq!(w.knocks.reject_all("admin", 30).await.unwrap(), 2);
        assert!(w.knocks.list(false).await.unwrap().is_empty());
        let all = w.knocks.list(true).await.unwrap();
        assert_eq!(all.len(), 3);
        assert!(all[0].record.created_at >= all[2].record.created_at);

        w.knocks.delete(a.id).await.unwrap();
        assert!(matches!(
            w.knocks.delete(a.id).await,
            Err(KnockManagementError::NotFound)
        ));
        let (again, created) = w.knocks.submit(&node('a'), "aa", "", 40).await.unwrap();
        assert!(created);
        assert_ne!(again.id, a.id);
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
