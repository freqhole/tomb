//! sqlite knock journal helpers.

use uuid::Uuid;

use super::{KnockDecision, KnockDirection, KnockStatus};
use crate::error::StoreError;

#[derive(Debug, Clone, PartialEq)]
pub enum PendingDecisionState {
    Ready,
    NotStarted {
        claim_id: Uuid,
        claim: KnockDecision,
    },
    MayHaveStarted {
        claim_id: Uuid,
        claim: KnockDecision,
    },
    /// no journal exists; absence is not evidence that an effect did not run.
    Quarantined,
}

pub(super) async fn ensure_inbound_decision_ready_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
) -> Result<(), StoreError> {
    let id = knock_id.to_string();
    let row: Option<(String, String, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT direction, status, processed_at, processed_by FROM knockz WHERE id = ?1 AND deleted_at IS NULL",
    )
    .bind(&id)
    .fetch_optional(&mut *connection)
    .await?;
    let Some((direction, status, processed_at, processed_by)) = row else {
        return Err(StoreError::NotFound);
    };
    if direction != KnockDirection::Inbound.as_str()
        || status != KnockStatus::Pending.as_str()
        || processed_at.is_some()
        || processed_by.is_some()
    {
        return Err(StoreError::KnockDecisionUnavailable);
    }
    let state: Option<String> =
        sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
            .bind(&id)
            .fetch_optional(&mut *connection)
            .await?;
    if state.as_deref() != Some("ready") {
        return Err(StoreError::KnockDecisionUnavailable);
    }
    Ok(())
}

pub(super) async fn record_inbound_decision_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
    decision: &KnockDecision,
) -> Result<(), StoreError> {
    let id_str = knock_id.to_string();
    let existing: Option<(String, String, String, Option<i64>, Option<String>)> = sqlx::query_as(
        r#"SELECT decisions_json, status, direction, processed_at, processed_by
           FROM knockz WHERE id = ?1 AND deleted_at IS NULL"#,
    )
    .bind(&id_str)
    .fetch_optional(&mut *connection)
    .await?;
    let (existing, status, direction, processed_at, processed_by) =
        existing.ok_or(StoreError::NotFound)?;
    if direction != KnockDirection::Inbound.as_str()
        || status != KnockStatus::Pending.as_str()
        || processed_at.is_some()
        || processed_by.is_some()
    {
        return Err(StoreError::Conflict(
            "knock already processed or claimed".to_string(),
        ));
    }
    ensure_inbound_decision_ready_on(connection, knock_id).await?;
    if decision.outcome == KnockStatus::Pending
        || (decision.outcome == KnockStatus::Denied && decision.granted_role.is_some())
    {
        return Err(StoreError::Conflict(
            "decision is invalid for an inbound knock".to_string(),
        ));
    }
    let mut decisions: Vec<KnockDecision> = serde_json::from_str(&existing)?;
    decisions.push(decision.clone());
    let result = sqlx::query(
        r#"UPDATE knockz
           SET status = ?1, processed_at = ?2, processed_by = ?3, decisions_json = ?4
           WHERE id = ?5 AND status = 'pending'
             AND processed_at IS NULL AND processed_by IS NULL AND deleted_at IS NULL"#,
    )
    .bind(decision.outcome.as_str())
    .bind(decision.at)
    .bind(&decision.by_node_id)
    .bind(serde_json::to_string(&decisions)?)
    .bind(&id_str)
    .execute(&mut *connection)
    .await?;
    if result.rows_affected() == 0 {
        return Err(StoreError::Conflict(
            "knock already processed or claimed".to_string(),
        ));
    }
    let journal = sqlx::query(
        "UPDATE knock_decision_journalz SET state = 'finalized' WHERE knock_id = ?1 AND state = 'ready'",
    )
    .bind(&id_str)
    .execute(&mut *connection)
    .await?;
    if journal.rows_affected() != 1 {
        return Err(StoreError::KnockDecisionUnavailable);
    }
    Ok(())
}

pub(super) async fn record_decision_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
    decision: &KnockDecision,
) -> Result<(), StoreError> {
    record_inbound_decision_on(connection, knock_id, decision).await
}

pub(super) async fn record_outbound_decision_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
    decision: &KnockDecision,
) -> Result<(), StoreError> {
    let id = knock_id.to_string();
    let existing: Option<(String, String, String, Option<i64>, Option<String>)> = sqlx::query_as(
        r#"SELECT decisions_json, status, direction, processed_at, processed_by
           FROM knockz WHERE id = ?1 AND deleted_at IS NULL"#,
    )
    .bind(&id)
    .fetch_optional(&mut *connection)
    .await?;
    let (existing, status, direction, processed_at, processed_by) =
        existing.ok_or(StoreError::NotFound)?;
    if direction != KnockDirection::Outbound.as_str() {
        return Err(StoreError::Conflict(
            "outbound decision helper cannot record inbound decisions".to_string(),
        ));
    }
    if status != KnockStatus::Pending.as_str()
        || processed_at.is_some()
        || processed_by.is_some()
        || decision.outcome == KnockStatus::Pending
    {
        return Err(StoreError::Conflict(
            "knock already processed or decision is invalid".to_string(),
        ));
    }
    if decision.outcome == KnockStatus::Denied && decision.granted_role.is_some() {
        return Err(StoreError::Conflict(
            "denied decisions cannot grant a role".to_string(),
        ));
    }

    let mut decisions: Vec<KnockDecision> = serde_json::from_str(&existing)?;
    decisions.push(decision.clone());
    let decisions_json = serde_json::to_string(&decisions)?;
    let result = sqlx::query(
        r#"UPDATE knockz
           SET status = ?1, processed_at = ?2, processed_by = ?3, decisions_json = ?4
           WHERE id = ?5 AND status = 'pending'
             AND processed_at IS NULL AND processed_by IS NULL AND deleted_at IS NULL"#,
    )
    .bind(decision.outcome.as_str())
    .bind(decision.at)
    .bind(&decision.by_node_id)
    .bind(&decisions_json)
    .bind(&id)
    .execute(&mut *connection)
    .await?;
    if result.rows_affected() != 1 {
        return Err(StoreError::Conflict(
            "knock already processed or claimed".to_string(),
        ));
    }
    Ok(())
}
