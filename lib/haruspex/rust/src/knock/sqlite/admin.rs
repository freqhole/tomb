//! checked knock administration over the knock, account and device tables.

use async_trait::async_trait;
use sqlx::SqliteConnection;
use uuid::Uuid;

use super::super::managed::{
    AcceptKnock, AcceptedKnock, KnockManagementError, KnockWithPeer, ManagedKnockStore,
    MAX_KNOCK_MESSAGE_CHARS,
};
use super::super::{
    KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore,
};
use super::journal::{ensure_inbound_decision_ready_on, record_decision_on};
use super::queries::{create_knock_with_id_on, get_knock_on, NewKnock};
use super::SqliteKnockStore;
use crate::account::sqlite::admin::register_on;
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
        .filter(KnockRecord::account_request)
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

async fn latest_account_knock_on(
    connection: &mut SqliteConnection,
    node_id: &str,
) -> Result<Option<KnockRecord>, StoreError> {
    let ids: Vec<String> = sqlx::query_scalar(
        r#"SELECT id FROM knockz
           WHERE node_id = ?1
             AND direction = 'inbound'
             AND deleted_at IS NULL
           ORDER BY created_at DESC, id DESC"#,
    )
    .bind(node_id)
    .fetch_all(&mut *connection)
    .await?;
    let mut denied: Option<KnockRecord> = None;
    for id in ids {
        let id = Uuid::parse_str(&id).map_err(|error| {
            StoreError::Conflict(format!("invalid account knock id in history: {error}"))
        })?;
        let record = get_knock_on(connection, id).await?.ok_or_else(|| {
            StoreError::Conflict("account knock history references a missing record".to_string())
        })?;
        if !record.account_request() {
            continue;
        }
        match record.status {
            KnockStatus::Pending | KnockStatus::Accepted => return Ok(Some(record)),
            KnockStatus::Denied => {
                let processed_at = record.processed_at.ok_or_else(|| {
                    StoreError::Conflict(
                        "denied account knock lacks a processed timestamp".to_string(),
                    )
                })?;
                if processed_at < 0 || record.processed_by.as_deref().is_none_or(str::is_empty) {
                    return Err(StoreError::Conflict(
                        "denied account knock has invalid processing data".to_string(),
                    ));
                }
                if denied
                    .as_ref()
                    .and_then(|item| item.processed_at)
                    .is_none_or(|previous| processed_at > previous)
                {
                    denied = Some(record);
                }
            }
        };
    }
    Ok(denied)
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
        self.submit_with_retry(node_id, username, message, now, self.retry_after_seconds)
            .await
    }

    async fn submit_with_retry(
        &self,
        node_id: &str,
        username: &str,
        message: &str,
        now: i64,
        retry_after_seconds: i64,
    ) -> Result<(KnockRecord, bool), KnockManagementError> {
        if message.chars().count() > MAX_KNOCK_MESSAGE_CHARS {
            return Err(KnockManagementError::MessageTooLong);
        }
        if username.is_empty() {
            return Err(KnockManagementError::UsernameRequired);
        }
        if retry_after_seconds < 0 {
            return Err(KnockManagementError::Store(StoreError::Conflict(
                "knock retry interval cannot be negative".to_string(),
            )));
        }
        let scope = KnockScope::Account {
            requested_username: Some(username.to_string()),
        };
        let mut tx = begin(&self.pool).await?;
        if let Some(existing) = latest_account_knock_on(&mut tx, node_id).await? {
            match existing.status {
                KnockStatus::Pending | KnockStatus::Accepted => {
                    tx.commit().await.map_err(store)?;
                    return Ok((existing, false));
                }
                KnockStatus::Denied => {
                    let Some(processed_at) = existing.processed_at else {
                        return Err(KnockManagementError::Store(StoreError::Conflict(
                            "denied account knock lacks a processed timestamp".to_string(),
                        )));
                    };
                    if existing.processed_by.is_none() {
                        return Err(KnockManagementError::Store(StoreError::Conflict(
                            "denied account knock lacks a processed actor".to_string(),
                        )));
                    }
                    let ready_at = processed_at.saturating_add(retry_after_seconds);
                    if now < ready_at {
                        tx.commit().await.map_err(store)?;
                        return Ok((existing, false));
                    }
                }
            }
        }

        let id = Uuid::new_v4();
        let record = create_knock_with_id_on(
            &mut tx,
            NewKnock {
                id,
                node_id,
                direction: KnockDirection::Inbound,
                scope,
                message: message.to_string(),
                created_at: now,
                retry_after_seconds,
                metadata: None,
            },
        )
        .await?;
        tx.commit().await.map_err(store)?;
        Ok((record, true))
    }

    async fn status_for_node(
        &self,
        node_id: &str,
    ) -> Result<Option<KnockStatus>, KnockManagementError> {
        let mut connection = self.pool.acquire().await.map_err(store)?;
        Ok(latest_account_knock_on(&mut connection, node_id)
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
        for record in records.into_iter().filter(KnockRecord::account_request) {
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
            "SELECT id FROM knockz WHERE status = 'pending' AND deleted_at IS NULL
             AND direction = 'inbound' AND json_extract(scope_json, '$.kind') = 'account'
             AND json_extract(metadata_json, '$.app') IS NULL ORDER BY created_at ASC",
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
        if !self
            .get_knock(knock_id)
            .await?
            .as_ref()
            .is_some_and(KnockRecord::account_request)
        {
            return Err(KnockManagementError::NotFound);
        }
        match self.delete_knock(knock_id).await {
            Err(StoreError::NotFound) => Err(KnockManagementError::NotFound),
            other => Ok(other?),
        }
    }
}

#[cfg(test)]
mod tests;
