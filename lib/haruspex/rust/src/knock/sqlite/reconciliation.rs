use super::*;

/// direction, status, processed_at, processed_by, journal state, claim_id, claim_json.
type PendingRow = (
    String,
    String,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

impl SqliteKnockStore {
    /// inspect a live inbound pending knock. this is a snapshot, not a lock or
    /// authorization; the host must authorize access to the returned data.
    pub async fn inspect_pending_decision(
        &self,
        id: Uuid,
    ) -> Result<PendingDecisionState, StoreError> {
        let row: Option<PendingRow> = sqlx::query_as(
            r#"SELECT k.direction, k.status, k.processed_at, k.processed_by,
                      j.state, j.claim_id, j.claim_json
               FROM knockz k LEFT JOIN knock_decision_journalz j ON j.knock_id = k.id
               WHERE k.id = ?1 AND k.deleted_at IS NULL"#,
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        let (direction, status, processed_at, processed_by, state, claim_id, claim_json) =
            row.ok_or(StoreError::NotFound)?;
        if direction != "inbound"
            || status != "pending"
            || processed_at.is_some()
            || processed_by.is_some()
        {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        match (state.as_deref(), claim_id, claim_json) {
            (None, None, None) => Ok(PendingDecisionState::Quarantined),
            (Some("ready"), None, None) => Ok(PendingDecisionState::Ready),
            (Some(state @ ("not_started" | "may_have_started")), Some(id), Some(json)) => {
                let claim_id =
                    Uuid::parse_str(&id).map_err(|_| StoreError::KnockDecisionUnavailable)?;
                let claim: KnockDecision = serde_json::from_str(&json)?;
                if claim.outcome != KnockStatus::Accepted || claim.granted_role.is_some() {
                    return Err(StoreError::KnockDecisionUnavailable);
                }
                if state == "not_started" {
                    Ok(PendingDecisionState::NotStarted { claim_id, claim })
                } else {
                    Ok(PendingDecisionState::MayHaveStarted { claim_id, claim })
                }
            }
            _ => Err(StoreError::KnockDecisionUnavailable),
        }
    }

    /// deny exactly this claim only if its effect has not started.
    ///
    /// the host must authorize this action independently; `decision.by_node_id`
    /// is an audit label, not a credential. safety also requires all writers to
    /// honor the journal protocol, with legacy writers stopped. the inspection
    /// snapshot may already be stale. a database error on commit can leave the
    /// outcome uncertain; inspect the record rather than retrying an effect.
    pub async fn deny_not_started_claim(
        &self,
        id: Uuid,
        claim_id: Uuid,
        decision: KnockDecision,
    ) -> Result<KnockRecord, StoreError> {
        validate_rejection(&decision)?;
        let id_str = id.to_string();
        let claim_str = claim_id.to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let record = get_knock_on(&mut tx, id)
            .await?
            .ok_or(StoreError::NotFound)?;
        if record.direction != KnockDirection::Inbound
            || record.status != KnockStatus::Pending
            || record.processed_at.is_some()
            || record.processed_by.is_some()
        {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        let claim_json: Option<String> = sqlx::query_scalar(
            "SELECT claim_json FROM knock_decision_journalz WHERE knock_id = ?1 AND state = 'not_started' AND claim_id = ?2",
        )
        .bind(&id_str)
        .bind(&claim_str)
        .fetch_optional(&mut *tx)
        .await?;
        let claim_json = claim_json.ok_or(StoreError::KnockDecisionUnavailable)?;
        let claim: KnockDecision = serde_json::from_str(&claim_json)?;
        if claim.outcome != KnockStatus::Accepted || claim.granted_role.is_some() {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        let mut decisions = record.decisions;
        decisions.push(decision.clone());
        let decisions_json = serde_json::to_string(&decisions)?;
        let journal = sqlx::query(
            "UPDATE knock_decision_journalz SET state = 'finalized' WHERE knock_id = ?1 AND state = 'not_started' AND claim_id = ?2 AND claim_json = ?3",
        )
        .bind(&id_str)
        .bind(&claim_str)
        .bind(&claim_json)
        .execute(&mut *tx)
        .await?;
        if journal.rows_affected() != 1 {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        let updated = sqlx::query(
            r#"UPDATE knockz SET status = 'denied', processed_at = ?1,
                      processed_by = ?2, decisions_json = ?3
               WHERE id = ?4 AND direction = 'inbound' AND status = 'pending'
                 AND processed_at IS NULL AND processed_by IS NULL AND deleted_at IS NULL"#,
        )
        .bind(decision.at)
        .bind(&decision.by_node_id)
        .bind(decisions_json)
        .bind(&id_str)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        let result = get_knock_on(&mut tx, id)
            .await?
            .ok_or(StoreError::NotFound)?;
        tx.commit().await?;
        Ok(result)
    }

    pub(super) async fn finalized_result_matches(
        &self,
        id: Uuid,
        claim_id: Uuid,
        claim_json: &str,
        expected: &KnockRecord,
    ) -> Result<bool, StoreError> {
        let journal: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT state, claim_id, claim_json FROM knock_decision_journalz WHERE knock_id = ?1",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await?;
        let Some((state, persisted_claim, persisted_json)) = journal else {
            return Ok(false);
        };
        if state != "finalized"
            || persisted_claim.as_deref() != Some(claim_id.to_string().as_str())
            || persisted_json.as_deref() != Some(claim_json)
        {
            return Ok(false);
        }
        Ok(self.get_knock(id).await?.as_ref() == Some(expected))
    }
}
