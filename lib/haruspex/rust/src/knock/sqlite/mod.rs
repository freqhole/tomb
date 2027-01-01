//! sqlite-backed `KnockStore`.
//!
//! implements durable first-wins decisions. a responder claims a pending
//! knock before running an accept effect; the matching claim can finalize it.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::rules::{validate_claim, validate_rejection, DEFAULT_RETRY_SECONDS};
use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
use crate::error::StoreError;
use journal::{
    ensure_inbound_decision_ready_on, record_inbound_decision_on, record_outbound_decision_on,
};
use queries::{
    create_knock_with_id_on, find_by_node_on, get_knock, get_knock_on, list_all_on,
    list_pending_on, NewKnock,
};

pub use journal::PendingDecisionState;

pub(crate) use queries::get_knock_on as resource_knock_on;

pub(crate) async fn record_resource_receipt_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
    decision: &KnockDecision,
) -> Result<(), StoreError> {
    journal::record_inbound_decision_on(connection, knock_id, decision).await
}

/// the pending inbound knocks on `app` whose request names `identity` (its
/// canonical key text). the caller still checks each requesting node.
pub(crate) async fn pending_app_knocks_on(
    connection: &mut sqlx::SqliteConnection,
    app: &str,
    identity: &str,
) -> Result<Vec<KnockRecord>, StoreError> {
    Ok(queries::pending_inbound_on(connection)
        .await?
        .into_iter()
        .filter(|row| {
            row.app_request(app)
                && row
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata["identity"].as_str())
                    == Some(identity)
        })
        .collect())
}

mod admin;
mod journal;
mod queries;
mod reconciliation;
mod retry;
use retry::MergeClock;

pub struct SqliteKnockStore {
    pub(super) pool: SqlitePool,
    pub(super) retry_after_seconds: i64,
}

impl SqliteKnockStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self {
            pool,
            retry_after_seconds: DEFAULT_RETRY_SECONDS,
        }
    }
}

#[async_trait]
impl KnockStore for SqliteKnockStore {
    async fn create_knock(
        &self,
        node_id: &str,
        direction: KnockDirection,
        scope: KnockScope,
        message: String,
        created_at: i64,
        metadata: Option<serde_json::Value>,
    ) -> Result<KnockRecord, StoreError> {
        self.create_knock_with_id(
            Uuid::new_v4(),
            node_id,
            direction,
            scope,
            message,
            created_at,
            self.retry_after_seconds,
            metadata,
        )
        .await
    }

    async fn merge_knock(&self, record: KnockRecord) -> Result<bool, StoreError> {
        self.merge_knock_inner(record, MergeClock::Database).await
    }

    async fn replace_pending_text(
        &self,
        knock_id: Uuid,
        message: String,
        metadata: Option<serde_json::Value>,
    ) -> Result<bool, StoreError> {
        let metadata_json = metadata.map(|m| serde_json::to_string(&m)).transpose()?;
        let result = sqlx::query(
            "UPDATE knockz SET message = ?2, metadata_json = ?3 WHERE id = ?1 AND direction = ?4 \
             AND status = ?5 AND processed_at IS NULL AND processed_by IS NULL AND deleted_at IS NULL",
        )
        .bind(knock_id.to_string())
        .bind(&message)
        .bind(&metadata_json)
        .bind(KnockDirection::Inbound.as_str())
        .bind(KnockStatus::Pending.as_str())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() == 1)
    }

    async fn create_knock_with_id(
        &self,
        id: Uuid,
        node_id: &str,
        direction: KnockDirection,
        scope: KnockScope,
        message: String,
        created_at: i64,
        retry_after_seconds: i64,
        metadata: Option<serde_json::Value>,
    ) -> Result<KnockRecord, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let record = create_knock_with_id_on(
            &mut tx,
            NewKnock {
                id,
                node_id,
                direction,
                scope,
                message,
                created_at,
                retry_after_seconds,
                metadata,
            },
        )
        .await?;
        tx.commit().await?;
        Ok(record)
    }

    async fn get_knock(&self, knock_id: Uuid) -> Result<Option<KnockRecord>, StoreError> {
        get_knock(&self.pool, knock_id).await
    }

    async fn list_pending(&self) -> Result<Vec<KnockRecord>, StoreError> {
        list_pending_on(&self.pool).await
    }

    async fn record_decision(
        &self,
        knock_id: Uuid,
        decision: KnockDecision,
    ) -> Result<KnockRecord, StoreError> {
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let record = get_knock_on(&mut tx, knock_id)
            .await?
            .ok_or(StoreError::NotFound)?;
        match record.direction {
            KnockDirection::Inbound => {
                if record.status == KnockStatus::Pending {
                    ensure_inbound_decision_ready_on(&mut tx, knock_id).await?;
                }
                return Err(StoreError::Conflict(
                    "inbound decisions require guarded acceptance or rejection".to_string(),
                ));
            }
            KnockDirection::Outbound => {
                record_outbound_decision_on(&mut tx, knock_id, &decision).await?;
            }
        }
        tx.commit().await?;

        self.get_knock(knock_id).await?.ok_or(StoreError::NotFound)
    }

    async fn claim_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<Option<Uuid>, StoreError> {
        validate_claim(&decision)?;
        let id_str = id.to_string();
        let claim_id = Uuid::new_v4();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let knock: Option<(String, String, Option<i64>, Option<String>)> = sqlx::query_as(
            "SELECT direction, status, processed_at, processed_by FROM knockz WHERE id = ?1 AND deleted_at IS NULL",
        )
        .bind(&id_str)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((direction, status, processed_at, processed_by)) = knock else {
            return Err(StoreError::NotFound);
        };
        if direction != KnockDirection::Inbound.as_str() {
            return Err(StoreError::Conflict(
                "only inbound knocks can be claimed".to_string(),
            ));
        }
        if status != KnockStatus::Pending.as_str() {
            return Ok(None);
        }
        ensure_inbound_decision_ready_on(&mut tx, id).await?;
        if processed_at.is_some() || processed_by.is_some() {
            return Err(StoreError::KnockDecisionUnavailable);
        }

        let claim_json = serde_json::to_string(&decision)?;
        let update = sqlx::query(
            "UPDATE knock_decision_journalz SET state = 'not_started', claim_id = ?1, claim_json = ?2 WHERE knock_id = ?3 AND state = 'ready'",
        )
        .bind(claim_id.to_string())
        .bind(claim_json)
        .bind(&id_str)
        .execute(&mut *tx)
        .await?;
        if update.rows_affected() != 1 {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        tx.commit().await?;
        Ok(Some(claim_id))
    }

    async fn start_accept_effect(&self, id: Uuid, claim_id: Uuid) -> Result<bool, StoreError> {
        let id_str = id.to_string();
        let claim_str = claim_id.to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM knockz WHERE id = ?1 AND deleted_at IS NULL)",
        )
        .bind(&id_str)
        .fetch_one(&mut *tx)
        .await?;
        if !exists {
            return Err(StoreError::NotFound);
        }
        let state: Option<String> =
            sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
                .bind(&id_str)
                .fetch_optional(&mut *tx)
                .await?;
        if state.is_none() {
            ensure_inbound_decision_ready_on(&mut tx, id).await?;
        }
        let update = sqlx::query(
            "UPDATE knock_decision_journalz SET state = 'may_have_started' WHERE knock_id = ?1 AND state = 'not_started' AND claim_id = ?2",
        )
        .bind(&id_str)
        .bind(&claim_str)
        .execute(&mut *tx)
        .await?;
        if update.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(false);
        }
        tx.commit().await?;
        Ok(true)
    }

    async fn complete_decision(
        &self,
        id: Uuid,
        claim_id: Uuid,
        granted_role: Option<String>,
    ) -> Result<KnockRecord, StoreError> {
        let id_str = id.to_string();
        let claim_str = claim_id.to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let row: Option<(String, String, String, String)> = sqlx::query_as(
            r#"SELECT k.decisions_json, k.status, j.state, j.claim_json
               FROM knockz k JOIN knock_decision_journalz j ON j.knock_id = k.id
               WHERE k.id = ?1 AND k.deleted_at IS NULL AND j.claim_id = ?2"#,
        )
        .bind(&id_str)
        .bind(&claim_str)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((existing, status, state, claim_json)) = row else {
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM knockz WHERE id = ?1 AND deleted_at IS NULL)",
            )
            .bind(&id_str)
            .fetch_one(&mut *tx)
            .await?;
            if !exists {
                return Err(StoreError::NotFound);
            }
            return Err(StoreError::Conflict(
                "decision claim does not match the outstanding claim".to_string(),
            ));
        };
        let claim: KnockDecision = serde_json::from_str(&claim_json)?;
        if state != "may_have_started" || status != KnockStatus::Pending.as_str() {
            return Err(StoreError::Conflict(
                "decision claim is not ready to finalize".to_string(),
            ));
        }
        let mut decisions: Vec<KnockDecision> = serde_json::from_str(&existing)?;
        let final_decision = KnockDecision {
            by_node_id: claim.by_node_id.clone(),
            outcome: KnockStatus::Accepted,
            granted_role,
            at: claim.at,
        };
        decisions.push(final_decision);
        let decisions_json = serde_json::to_string(&decisions)?;
        let result = sqlx::query(
            r#"UPDATE knockz
               SET status = ?1, processed_at = ?2, processed_by = ?3,
                   decisions_json = ?4
               WHERE id = ?5 AND status = 'pending'
                 AND processed_at IS NULL AND processed_by IS NULL AND deleted_at IS NULL"#,
        )
        .bind(KnockStatus::Accepted.as_str())
        .bind(claim.at)
        .bind(&claim.by_node_id)
        .bind(&decisions_json)
        .bind(&id_str)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        let journal = sqlx::query(
            "UPDATE knock_decision_journalz SET state = 'finalized' WHERE knock_id = ?1 AND state = 'may_have_started' AND claim_id = ?2",
        )
        .bind(&id_str)
        .bind(&claim_str)
        .execute(&mut *tx)
        .await?;
        if journal.rows_affected() != 1 {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        let final_record = {
            let row = get_knock_on(&mut tx, id)
                .await?
                .ok_or(StoreError::NotFound)?;
            row
        };
        if let Err(commit_error) = tx.commit().await {
            if self
                .finalized_result_matches(id, claim_id, &claim_json, &final_record)
                .await
                .unwrap_or(false)
            {
                return Ok(final_record);
            }
            return Err(commit_error.into());
        }
        Ok(final_record)
    }

    async fn reject_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<Option<KnockRecord>, StoreError> {
        validate_rejection(&decision)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let record = get_knock_on(&mut tx, id)
            .await?
            .ok_or(StoreError::NotFound)?;
        if record.direction != KnockDirection::Inbound {
            return Err(StoreError::Conflict(
                "only inbound knocks can be rejected".to_string(),
            ));
        }
        if record.status != KnockStatus::Pending {
            return Ok(None);
        }
        ensure_inbound_decision_ready_on(&mut tx, id).await?;
        if record.processed_at.is_some() || record.processed_by.is_some() {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        record_inbound_decision_on(&mut tx, id, &decision).await?;
        let record = get_knock_on(&mut tx, id)
            .await?
            .ok_or(StoreError::NotFound)?;
        tx.commit().await?;
        Ok(Some(record))
    }

    async fn list_all(&self) -> Result<Vec<KnockRecord>, StoreError> {
        list_all_on(&self.pool).await
    }

    async fn find_by_node_id(&self, node_id: &str) -> Result<Option<KnockRecord>, StoreError> {
        find_by_node_on(&self.pool, node_id).await
    }

    async fn delete_knock(&self, knock_id: Uuid) -> Result<(), StoreError> {
        let id = knock_id.to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let record = get_knock_on(&mut tx, knock_id)
            .await?
            .ok_or(StoreError::NotFound)?;
        if record.direction == KnockDirection::Inbound {
            if record.status == KnockStatus::Pending
                && (record.processed_at.is_some() || record.processed_by.is_some())
            {
                return Err(StoreError::KnockDecisionUnavailable);
            }
            let state: Option<String> =
                sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
                    .bind(&id)
                    .fetch_optional(&mut *tx)
                    .await?;
            match (record.status, state.as_deref()) {
                (_, Some("not_started" | "may_have_started")) => {
                    return Err(StoreError::KnockDecisionUnavailable);
                }
                (KnockStatus::Pending, Some("ready")) => {}
                (KnockStatus::Pending, _) => {
                    return Err(StoreError::KnockDecisionUnavailable);
                }
                (_, _) => {}
            }
        }
        let result = sqlx::query(
            "UPDATE knockz SET deleted_at = unixepoch() WHERE id = ?1 AND deleted_at IS NULL",
        )
        .bind(&id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            return Err(StoreError::NotFound);
        }
        sqlx::query(
            "UPDATE knock_decision_journalz SET state = 'finalized' WHERE knock_id = ?1 AND state = 'ready'",
        )
        .bind(&id)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
