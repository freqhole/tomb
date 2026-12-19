//! sqlite-backed `KnockStore`.
//!
//! implements durable first-wins decisions. a responder claims a pending
//! knock before running an accept effect; the matching claim can finalize it.

use async_trait::async_trait;
use sqlx::SqlitePool;
use uuid::Uuid;

use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
use crate::error::StoreError;

const DEFAULT_KNOCK_RETRY_AFTER_SECONDS: i64 = 86_400;

pub struct SqliteKnockStore {
    pub(super) pool: SqlitePool,
}

/// a snapshot of a live inbound pending knock's decision journal.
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

/// append a decision to a knock's audit log and resolve its status, on an
/// existing connection or transaction.
async fn record_inbound_decision_on(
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
    let existing = existing.ok_or(StoreError::NotFound)?;
    let (existing, status, direction, processed_at, processed_by) = existing;
    if direction != KnockDirection::Inbound.as_str() {
        return Err(StoreError::Conflict(
            "inbound decision helper cannot record outbound replies".to_string(),
        ));
    }
    if status != KnockStatus::Pending.as_str() {
        return Err(StoreError::Conflict(
            "knock already processed or claimed".to_string(),
        ));
    }
    ensure_inbound_decision_ready_on(connection, knock_id).await?;
    if decision.outcome == KnockStatus::Denied && decision.granted_role.is_some() {
        return Err(StoreError::Conflict(
            "denied decisions cannot grant a role".to_string(),
        ));
    }
    if processed_at.is_some() || processed_by.is_some() {
        return Err(StoreError::Conflict(
            "knock already processed or claimed".to_string(),
        ));
    }
    if decision.outcome == KnockStatus::Pending {
        return Err(StoreError::Conflict(
            "decisions must be accepted or denied".to_string(),
        ));
    }

    let mut decisions: Vec<KnockDecision> = serde_json::from_str(&existing)?;
    decisions.push(decision.clone());
    let decisions_json = serde_json::to_string(&decisions)?;
    let result = sqlx::query(
        r#"
        UPDATE knockz
        SET status = ?1, processed_at = ?2, processed_by = ?3, decisions_json = ?4
        WHERE id = ?5 AND status = 'pending'
          AND processed_at IS NULL AND processed_by IS NULL AND deleted_at IS NULL
        "#,
    )
    .bind(decision.outcome.as_str())
    .bind(decision.at)
    .bind(&decision.by_node_id)
    .bind(&decisions_json)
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

async fn record_outbound_decision_on(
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

/// one knock on an existing connection or transaction.
pub(super) async fn get_knock_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
) -> Result<Option<KnockRecord>, StoreError> {
    let row: Option<KnockRow> = sqlx::query_as(
        r#"
        SELECT id, node_id, direction, scope_json, message, status, created_at,
               processed_at, processed_by, decisions_json, metadata_json
        FROM knockz WHERE id = ?1 AND deleted_at IS NULL
        "#,
    )
    .bind(knock_id.to_string())
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

impl SqliteKnockStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// inspect a live inbound pending knock. this is a snapshot, not a lock or
    /// authorization; the host must authorize access to the returned data.
    pub async fn inspect_pending_decision(
        &self,
        id: Uuid,
    ) -> Result<PendingDecisionState, StoreError> {
        let row: Option<(
            String,
            String,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        )> = sqlx::query_as(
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
        if decision.outcome != KnockStatus::Denied || decision.granted_role.is_some() {
            return Err(StoreError::Conflict(
                "rejection requires a denied decision without a granted role".to_string(),
            ));
        }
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

    async fn finalized_result_matches(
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

#[derive(sqlx::FromRow)]
struct KnockRow {
    id: String,
    node_id: String,
    direction: String,
    scope_json: String,
    message: String,
    status: String,
    created_at: i64,
    processed_at: Option<i64>,
    processed_by: Option<String>,
    decisions_json: String,
    metadata_json: Option<String>,
}

impl TryFrom<KnockRow> for KnockRecord {
    type Error = StoreError;

    fn try_from(row: KnockRow) -> Result<Self, Self::Error> {
        Ok(KnockRecord {
            id: Uuid::parse_str(&row.id)
                .map_err(|e| StoreError::Conflict(format!("invalid knock id: {e}")))?,
            node_id: row.node_id,
            direction: KnockDirection::parse(&row.direction).ok_or_else(|| {
                StoreError::Conflict(format!("invalid knock direction: {}", row.direction))
            })?,
            scope: serde_json::from_str::<KnockScope>(&row.scope_json)?,
            message: row.message,
            status: KnockStatus::parse(&row.status).ok_or_else(|| {
                StoreError::Conflict(format!("invalid knock status: {}", row.status))
            })?,
            created_at: row.created_at,
            processed_at: row.processed_at,
            processed_by: row.processed_by,
            decisions: serde_json::from_str::<Vec<KnockDecision>>(&row.decisions_json)?,
            metadata: row
                .metadata_json
                .map(|json| serde_json::from_str(&json))
                .transpose()?,
        })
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
            DEFAULT_KNOCK_RETRY_AFTER_SECONDS,
            metadata,
        )
        .await
    }

    async fn merge_knock(&self, record: KnockRecord) -> Result<bool, StoreError> {
        if record.node_id.is_empty() {
            return Err(StoreError::Conflict(
                "knock merge record requires a node id".to_string(),
            ));
        }
        if record.direction != KnockDirection::Inbound
            || record.status != KnockStatus::Pending
            || record.processed_at.is_some()
            || record.processed_by.is_some()
            || !record.decisions.is_empty()
        {
            return Err(StoreError::Conflict(
                "only unprocessed inbound pending knocks can be merged".to_string(),
            ));
        }

        let id_str = record.id.to_string();
        let scope_json = serde_json::to_string(&record.scope)?;
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;

        let deleted_at: Option<Option<i64>> =
            sqlx::query_scalar("SELECT deleted_at FROM knockz WHERE id = ?1")
                .bind(&id_str)
                .fetch_optional(&mut *tx)
                .await?;
        if deleted_at.flatten().is_some() {
            return Err(StoreError::DeletedKnockId);
        }
        if let Some(existing) = get_knock_on(&mut tx, record.id).await? {
            if existing.node_id == record.node_id
                && existing.direction == record.direction
                && existing.scope == record.scope
            {
                tx.commit().await?;
                return Ok(false);
            }
            return Err(StoreError::Conflict(
                "knock id is already used for a different request".to_string(),
            ));
        }
        if deleted_at.is_some() {
            return Err(StoreError::Conflict(
                "knock id is already used for a different request".to_string(),
            ));
        }

        let pending: Option<String> = sqlx::query_scalar(
            r#"SELECT id FROM knockz
               WHERE node_id = ?1 AND scope_key = ?2 AND status = 'pending'
                 AND deleted_at IS NULL
               LIMIT 1"#,
        )
        .bind(&record.node_id)
        .bind(&scope_json)
        .fetch_optional(&mut *tx)
        .await?;
        if pending.is_some() {
            tx.commit().await?;
            return Ok(false);
        }

        let latest_denial: Option<i64> = sqlx::query_scalar(
            r#"SELECT processed_at FROM knockz
               WHERE node_id = ?1 AND scope_key = ?2 AND status = 'denied'
                 AND deleted_at IS NULL
               ORDER BY processed_at DESC LIMIT 1"#,
        )
        .bind(&record.node_id)
        .bind(&scope_json)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(processed_at) = latest_denial {
            let now: i64 = sqlx::query_scalar("SELECT unixepoch()")
                .fetch_one(&mut *tx)
                .await?;
            if now < processed_at.saturating_add(DEFAULT_KNOCK_RETRY_AFTER_SECONDS) {
                return Err(StoreError::Conflict("knock retry is too early".to_string()));
            }
        }

        let metadata_json = record
            .metadata
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let decisions_json = serde_json::to_string(&record.decisions)?;
        let inserted = sqlx::query(
            r#"INSERT INTO knockz
               (id, node_id, direction, scope_key, scope_json, message, status, created_at,
                processed_at, processed_by, decisions_json, metadata_json)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"#,
        )
        .bind(&id_str)
        .bind(&record.node_id)
        .bind(record.direction.as_str())
        .bind(&scope_json)
        .bind(&scope_json)
        .bind(&record.message)
        .bind(record.status.as_str())
        .bind(record.created_at)
        .bind(record.processed_at)
        .bind(&record.processed_by)
        .bind(decisions_json)
        .bind(metadata_json)
        .execute(&mut *tx)
        .await?;
        if inserted.rows_affected() != 1 {
            return Err(StoreError::Conflict(
                "knock merge did not insert a row".to_string(),
            ));
        }
        sqlx::query(
            "INSERT INTO knock_decision_journalz (knock_id, state, claim_id, claim_json) VALUES (?1, 'ready', NULL, NULL)",
        )
        .bind(&id_str)
        .execute(&mut *tx)
        .await?;

        tx.commit().await?;
        Ok(true)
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
        let id_str = id.to_string();
        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        let existing = get_knock_on(&mut tx, id).await?;
        if let Some(existing) = existing {
            if existing.node_id == node_id
                && existing.direction == direction
                && existing.scope == scope
            {
                tx.commit().await?;
                return Ok(existing);
            }
            return Err(StoreError::Conflict(
                "knock id is already used for a different request".to_string(),
            ));
        }
        let deleted_at: Option<Option<i64>> =
            sqlx::query_scalar("SELECT deleted_at FROM knockz WHERE id = ?1")
                .bind(&id_str)
                .fetch_optional(&mut *tx)
                .await?;
        if deleted_at.flatten().is_some() {
            return Err(StoreError::DeletedKnockId);
        }
        if deleted_at.is_some() {
            return Err(StoreError::Conflict(
                "knock id is already used for a different request".to_string(),
            ));
        }

        let direction_str = direction.as_str();
        let scope_key = serde_json::to_string(&scope)?;
        let scope_json = scope_key.clone();
        let status = KnockStatus::Pending.as_str();
        let decisions_json = "[]";
        let metadata_json = metadata.map(|m| serde_json::to_string(&m)).transpose()?;

        let pending: Option<String> = sqlx::query_scalar(
            r#"SELECT id FROM knockz
               WHERE node_id = ?1 AND scope_key = ?2 AND status = 'pending'
                 AND deleted_at IS NULL
               LIMIT 1"#,
        )
        .bind(node_id)
        .bind(&scope_key)
        .fetch_optional(&mut *tx)
        .await?;
        if pending.is_some() {
            return Err(StoreError::Conflict(
                "an active knock already exists for node + this scope".to_string(),
            ));
        }

        let latest_denial: Option<i64> = sqlx::query_scalar(
            r#"SELECT processed_at FROM knockz
               WHERE node_id = ?1 AND scope_key = ?2 AND status = 'denied'
                 AND deleted_at IS NULL
               ORDER BY processed_at DESC LIMIT 1"#,
        )
        .bind(node_id)
        .bind(&scope_key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(processed_at) = latest_denial {
            if created_at < processed_at.saturating_add(retry_after_seconds) {
                return Err(StoreError::Conflict("knock retry is too early".to_string()));
            }
        }

        let result = sqlx::query(
            r#"
            INSERT INTO knockz (id, node_id, direction, scope_key, scope_json, message, status, created_at, decisions_json, metadata_json)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            "#,
        )
        .bind(&id_str)
        .bind(node_id)
        .bind(direction_str)
        .bind(&scope_key)
        .bind(&scope_json)
        .bind(&message)
        .bind(status)
        .bind(created_at)
        .bind(decisions_json)
        .bind(&metadata_json)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            return Err(StoreError::Conflict(
                "knock creation did not insert a row".to_string(),
            ));
        }
        if direction == KnockDirection::Inbound {
            sqlx::query(
                "INSERT INTO knock_decision_journalz (knock_id, state, claim_id, claim_json) VALUES (?1, 'ready', NULL, NULL)",
            )
            .bind(&id_str)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        self.get_knock(id).await?.ok_or(StoreError::NotFound)
    }

    async fn get_knock(&self, knock_id: Uuid) -> Result<Option<KnockRecord>, StoreError> {
        let id = knock_id.to_string();
        let row: Option<KnockRow> = sqlx::query_as(
            r#"
            SELECT id, node_id, direction, scope_json, message, status, created_at,
                   processed_at, processed_by, decisions_json, metadata_json
            FROM knockz WHERE id = ?1 AND deleted_at IS NULL
            "#,
        )
        .bind(&id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
    }

    async fn list_pending(&self) -> Result<Vec<KnockRecord>, StoreError> {
        let rows: Vec<KnockRow> = sqlx::query_as(
            r#"
            SELECT id, node_id, direction, scope_json, message, status, created_at,
                   processed_at, processed_by, decisions_json, metadata_json
            FROM knockz WHERE status = 'pending' AND deleted_at IS NULL
            ORDER BY created_at ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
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
        if decision.outcome != KnockStatus::Accepted || decision.granted_role.is_some() {
            return Err(StoreError::Conflict(
                "claims require an accepted decision without an initial role".to_string(),
            ));
        }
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
        if decision.outcome != KnockStatus::Denied || decision.granted_role.is_some() {
            return Err(StoreError::Conflict(
                "rejection requires a denied decision without a granted role".to_string(),
            ));
        }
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
        let rows: Vec<KnockRow> = sqlx::query_as(
            r#"
            SELECT id, node_id, direction, scope_json, message, status, created_at,
                   processed_at, processed_by, decisions_json, metadata_json
            FROM knockz WHERE deleted_at IS NULL ORDER BY created_at DESC
            "#,
        )
        .fetch_all(&self.pool)
        .await?;

        rows.into_iter().map(TryInto::try_into).collect()
    }

    async fn find_by_node_id(&self, node_id: &str) -> Result<Option<KnockRecord>, StoreError> {
        let row: Option<KnockRow> = sqlx::query_as(
            r#"
            SELECT id, node_id, direction, scope_json, message, status, created_at,
                   processed_at, processed_by, decisions_json, metadata_json
            FROM knockz WHERE node_id = ?1 AND deleted_at IS NULL
            ORDER BY created_at DESC
            LIMIT 1
            "#,
        )
        .bind(node_id)
        .fetch_optional(&self.pool)
        .await?;

        row.map(TryInto::try_into).transpose()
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
mod tests {
    use super::*;
    use crate::acl::Role;
    use crate::sqlite::test_pool;
    use serde_json::json;

    async fn store() -> SqliteKnockStore {
        SqliteKnockStore::new(test_pool().await)
    }

    fn test_decision(outcome: KnockStatus, actor: &str) -> KnockDecision {
        KnockDecision {
            by_node_id: actor.to_string(),
            outcome,
            granted_role: None,
            at: 123,
        }
    }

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
        let journal: (String, String) = sqlx::query_as(
            "SELECT state, claim_id FROM knock_decision_journalz WHERE knock_id = ?1",
        )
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

    fn resource_scope(resource_id: &str) -> KnockScope {
        KnockScope::Resource {
            resource_id: resource_id.to_string(),
            requested_role: Some(Role::Member),
        }
    }

    fn pending_record(id: Uuid, node_id: &str, resource_id: &str, created_at: i64) -> KnockRecord {
        KnockRecord {
            id,
            node_id: node_id.to_string(),
            direction: KnockDirection::Inbound,
            scope: resource_scope(resource_id),
            message: "let me in".to_string(),
            status: KnockStatus::Pending,
            created_at,
            processed_at: None,
            processed_by: None,
            decisions: Vec::new(),
            metadata: None,
        }
    }

    #[tokio::test]
    async fn create_then_get_round_trips() {
        let store = store().await;
        let created = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let fetched = store.get_knock(created.id).await.unwrap().unwrap();
        assert_eq!(fetched, created);
        assert_eq!(fetched.status, KnockStatus::Pending);
        assert!(fetched.decisions.is_empty());
        // absence of metadata behaves exactly as before this field existed.
        assert_eq!(fetched.metadata, None);
    }

    #[tokio::test]
    async fn create_then_get_round_trips_metadata() {
        let store = store().await;
        let metadata = json!({ "name": "alice", "avatarColor": "#ff00ff" });
        let created = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                Some(metadata.clone()),
            )
            .await
            .unwrap();
        assert_eq!(created.metadata, Some(metadata.clone()));

        let fetched = store.get_knock(created.id).await.unwrap().unwrap();
        assert_eq!(fetched.metadata, Some(metadata));
    }

    #[tokio::test]
    async fn merge_inserts_once_and_preserves_original_record_fields() {
        let store = store().await;
        let mut record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 123);
        record.message = "original message".to_string();
        record.metadata = Some(json!({ "display_name": "alice" }));

        assert!(store.merge_knock(record.clone()).await.unwrap());
        let mut replay = record.clone();
        replay.message = "replacement message".to_string();
        replay.created_at = 456;
        replay.metadata = Some(json!({ "display_name": "changed" }));
        assert!(!store.merge_knock(replay).await.unwrap());

        assert_eq!(store.get_knock(record.id).await.unwrap(), Some(record));
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn merge_rejects_reused_id_with_different_sender_or_scope() {
        let store = store().await;
        let original = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(original.clone()).await.unwrap());

        let mut different_sender = original.clone();
        different_sender.node_id = "node-b".to_string();
        assert!(matches!(
            store.merge_knock(different_sender).await,
            Err(StoreError::Conflict(_))
        ));

        let mut different_direction = original.clone();
        different_direction.direction = KnockDirection::Outbound;
        assert!(matches!(
            store.merge_knock(different_direction).await,
            Err(StoreError::Conflict(_))
        ));

        let mut different_scope = original.clone();
        different_scope.scope = resource_scope("canvas-2");
        assert!(matches!(
            store.merge_knock(different_scope).await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn merge_deduplicates_another_pending_id_without_overwriting() {
        let store = store().await;
        let original = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(original.clone()).await.unwrap());

        let mut competing = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 101);
        competing.message = "competing message".to_string();
        assert!(!store.merge_knock(competing).await.unwrap());
        assert_eq!(store.get_knock(original.id).await.unwrap(), Some(original));
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn merge_does_not_reopen_a_terminal_same_id_record() {
        let store = store().await;
        let original = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(original.clone()).await.unwrap());
        let terminal = store
            .reject_decision(
                original.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
            .unwrap()
            .unwrap();

        assert!(!store.merge_knock(original.clone()).await.unwrap());
        assert_eq!(store.get_knock(original.id).await.unwrap(), Some(terminal));
    }

    #[tokio::test]
    async fn merge_rejects_deleted_ids() {
        let store = store().await;
        let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(record.clone()).await.unwrap());
        store.delete_knock(record.id).await.unwrap();

        assert!(matches!(
            store.merge_knock(record).await,
            Err(StoreError::DeletedKnockId)
        ));
    }

    #[tokio::test]
    async fn merge_preserves_denied_retry_window() {
        let store = store().await;
        let now: i64 = sqlx::query_scalar("SELECT unixepoch()")
            .fetch_one(&store.pool)
            .await
            .unwrap();
        let denied = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                now,
                None,
            )
            .await
            .unwrap();
        store
            .reject_decision(
                denied.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: now,
                },
            )
            .await
            .unwrap()
            .unwrap();

        let retry = pending_record(
            Uuid::new_v4(),
            "node-a",
            "canvas-1",
            now.saturating_add(DEFAULT_KNOCK_RETRY_AFTER_SECONDS * 2),
        );
        assert!(matches!(
            store.merge_knock(retry).await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn concurrent_same_id_merges_insert_exactly_once() {
        let store = store().await;
        let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        let (first, second) =
            tokio::join!(store.merge_knock(record.clone()), store.merge_knock(record));
        let outcomes = [first.unwrap(), second.unwrap()];
        assert_eq!(outcomes.iter().filter(|inserted| **inserted).count(), 1);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_different_id_merges_share_one_pending_scope() {
        let store = store().await;
        let first = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        let second = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 101);
        let (first, second) = tokio::join!(store.merge_knock(first), store.merge_knock(second));
        let outcomes = [first.unwrap(), second.unwrap()];
        assert_eq!(outcomes.iter().filter(|inserted| **inserted).count(), 1);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn merge_creates_ready_decision_journal_for_claiming() {
        let store = store().await;
        let record = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        assert!(store.merge_knock(record.clone()).await.unwrap());

        let claim = store
            .claim_decision(
                record.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
            .unwrap();
        assert!(claim.is_some());
        let state: String =
            sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
                .bind(record.id.to_string())
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(state, "not_started");
    }

    #[tokio::test]
    async fn merge_rejects_non_pending_or_already_decided_records() {
        let store = store().await;
        let mut invalid = pending_record(Uuid::new_v4(), "node-a", "canvas-1", 100);
        invalid.direction = KnockDirection::Outbound;
        assert!(matches!(
            store.merge_knock(invalid).await,
            Err(StoreError::Conflict(_))
        ));

        let mut invalid = pending_record(Uuid::new_v4(), "node-a", "canvas-2", 100);
        invalid.processed_at = Some(101);
        assert!(matches!(
            store.merge_knock(invalid).await,
            Err(StoreError::Conflict(_))
        ));

        let mut invalid = pending_record(Uuid::new_v4(), "node-a", "canvas-3", 100);
        invalid.decisions.push(KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        });
        assert!(matches!(
            store.merge_knock(invalid).await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn merge_rejects_empty_node_id() {
        let store = store().await;
        let mut record = pending_record(Uuid::new_v4(), "", "canvas-1", 100);

        assert!(matches!(
            store.merge_knock(record.clone()).await,
            Err(StoreError::Conflict(message)) if message == "knock merge record requires a node id"
        ));
        assert!(store.list_all().await.unwrap().is_empty());
        record.node_id = "node-a".to_string();
        assert!(store.merge_knock(record).await.unwrap());
    }

    #[tokio::test]
    async fn get_knock_missing_returns_none() {
        let store = store().await;
        assert!(store.get_knock(Uuid::new_v4()).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn dedup_rejects_a_second_active_knock_for_same_node_and_scope() {
        let store = store().await;
        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let err = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "second".to_string(),
                101,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Conflict(_)));
    }

    #[tokio::test]
    async fn dedup_allows_different_scopes_for_the_same_node() {
        let store = store().await;
        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-2"),
                "second".to_string(),
                101,
                None,
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn denied_retry_requires_the_wait() {
        let store = store().await;
        let first = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        store
            .reject_decision(
                first.id,
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
            .unwrap()
            .unwrap();

        store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "second attempt".to_string(),
                102,
                None,
            )
            .await
            .unwrap_err();
        let err = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "eligible attempt".to_string(),
                86501,
                None,
            )
            .await;
        assert!(err.is_ok());
    }

    #[tokio::test]
    async fn concurrent_denial_and_retry_creation_preserve_the_boundary() {
        let store = store().await;
        let scope = resource_scope("canvas-1");
        let first = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                scope.clone(),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let denial = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 101,
        };
        let (denied, retry) = tokio::join!(
            store.reject_decision(first.id, denial),
            store.create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                scope,
                "retry".to_string(),
                86_501,
                86_400,
                None,
            )
        );
        assert_eq!(denied.unwrap().unwrap().status, KnockStatus::Denied);
        match retry {
            Ok(retry) => {
                assert_eq!(retry.status, KnockStatus::Pending);
                assert_eq!(store.list_pending().await.unwrap(), vec![retry]);
            }
            Err(StoreError::Conflict(_)) => {
                assert!(store.list_pending().await.unwrap().is_empty());
            }
            Err(error) => panic!("unexpected retry result: {error}"),
        }
    }

    #[tokio::test]
    async fn list_pending_excludes_resolved_knocks() {
        let store = store().await;
        let pending = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "pending".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let resolved = store
            .create_knock(
                "node-b",
                KnockDirection::Inbound,
                resource_scope("canvas-2"),
                "resolved".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let claim = KnockDecision {
            by_node_id: "admin-1".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store
            .claim_decision(resolved.id, claim)
            .await
            .unwrap()
            .unwrap();
        assert!(store
            .start_accept_effect(resolved.id, claim_id)
            .await
            .unwrap());
        store
            .complete_decision(resolved.id, claim_id, Some("member".to_string()))
            .await
            .unwrap();

        let listed = store.list_pending().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, pending.id);
    }

    #[tokio::test]
    async fn public_record_decision_rejects_inbound_bypass() {
        let store = store().await;
        let knock = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let error = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: Some("member".to_string()),
                    at: 101,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(error, StoreError::Conflict(_)));
        let unchanged = store.get_knock(knock.id).await.unwrap().unwrap();
        assert_eq!(unchanged.status, KnockStatus::Pending);
        assert!(unchanged.decisions.is_empty());
        let state: String =
            sqlx::query_scalar("SELECT state FROM knock_decision_journalz WHERE knock_id = ?1")
                .bind(knock.id.to_string())
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert_eq!(state, "ready");
    }

    #[tokio::test]
    async fn outbound_public_record_decision_keeps_first_decision_wins() {
        let store = store().await;
        let knock = store
            .create_knock(
                "node-a",
                KnockDirection::Outbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();

        let after_first = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "peer".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: Some("member".to_string()),
                    at: 101,
                },
            )
            .await
            .unwrap();
        assert_eq!(after_first.status, KnockStatus::Accepted);
        assert_eq!(after_first.decisions.len(), 1);

        let late = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "peer".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 102,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(late, StoreError::Conflict(_)));
        assert_eq!(
            store.get_knock(knock.id).await.unwrap().unwrap(),
            after_first
        );
    }

    #[tokio::test]
    async fn record_decision_on_missing_knock_returns_not_found() {
        let store = store().await;
        let err = store
            .record_decision(
                Uuid::new_v4(),
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: None,
                    at: 1,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::NotFound));
    }

    #[tokio::test]
    async fn stable_id_retry_returns_the_existing_record() {
        let store = store().await;
        let id = Uuid::parse_str("00000000-0000-4000-8000-000000000001").unwrap();
        let first = store
            .create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                86_400,
                None,
            )
            .await
            .unwrap();
        let retry = store
            .create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "retry".to_string(),
                101,
                86_400,
                None,
            )
            .await
            .unwrap();
        assert_eq!(retry.id, first.id);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_same_id_creation_returns_one_record() {
        let store = store().await;
        let id = Uuid::new_v4();
        let scope = resource_scope("canvas-1");
        let (first, retry) = tokio::join!(
            store.create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                scope.clone(),
                "first".to_string(),
                100,
                86_400,
                None,
            ),
            store.create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Inbound,
                scope,
                "retry".to_string(),
                101,
                86_400,
                None,
            )
        );
        assert_eq!(first.unwrap().id, retry.unwrap().id);
        assert_eq!(store.list_all().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn concurrent_accept_claim_and_denial_have_one_winner() {
        let store = store().await;
        let record = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let accepted = KnockDecision {
            by_node_id: "acceptor".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let denied = KnockDecision {
            by_node_id: "denier".to_string(),
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 102,
        };
        let (claim_result, reject_result) = tokio::join!(
            store.claim_decision(record.id, accepted),
            store.reject_decision(record.id, denied)
        );
        let claim_won = claim_result.unwrap().is_some();
        let reject_won = matches!(&reject_result, Ok(Some(_)));
        assert_ne!(claim_won, reject_won);
        if reject_won {
            assert_eq!(
                store.get_knock(record.id).await.unwrap().unwrap().status,
                KnockStatus::Denied
            );
        } else {
            assert!(matches!(
                &reject_result,
                Ok(None) | Err(StoreError::KnockDecisionUnavailable)
            ));
            assert_eq!(
                store.get_knock(record.id).await.unwrap().unwrap().status,
                KnockStatus::Pending
            );
        }
    }

    #[tokio::test]
    async fn quarantined_and_claimed_knocks_cannot_be_recorded_or_deleted() {
        let store = store().await;
        let quarantined = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "legacy".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        sqlx::query("DELETE FROM knock_decision_journalz WHERE knock_id = ?1")
            .bind(quarantined.id.to_string())
            .execute(&store.pool)
            .await
            .unwrap();
        let decision = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 101,
        };
        assert!(matches!(
            store.record_decision(quarantined.id, decision).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.delete_knock(quarantined.id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store
                .create_knock(
                    "node-a",
                    KnockDirection::Inbound,
                    resource_scope("canvas-1"),
                    "new".to_string(),
                    102,
                    None,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));

        let held = store
            .create_knock(
                "node-b",
                KnockDirection::Inbound,
                resource_scope("canvas-2"),
                "held".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let claim = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store.claim_decision(held.id, claim).await.unwrap().unwrap();
        assert!(matches!(
            store
                .record_decision(
                    held.id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Denied,
                        granted_role: None,
                        at: 102,
                    }
                )
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.complete_decision(held.id, Uuid::new_v4(), None).await,
            Err(StoreError::Conflict(_))
        ));
        assert!(matches!(
            store.delete_knock(held.id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(store.start_accept_effect(held.id, claim_id).await.unwrap());
    }

    #[tokio::test]
    async fn legacy_pending_rows_without_journals_stay_quarantined_after_upgrade() {
        let store = store().await;
        let id = Uuid::new_v4();
        let scope = resource_scope("canvas-legacy");
        let scope_json = serde_json::to_string(&scope).unwrap();
        sqlx::query(
            r#"INSERT INTO knockz
               (id, node_id, direction, scope_key, scope_json, message, status, created_at, decisions_json)
               VALUES (?1, 'node-legacy', 'inbound', ?2, ?3, 'old', 'pending', 100, '[]')"#,
        )
        .bind(id.to_string())
        .bind(&scope_json)
        .bind(&scope_json)
        .execute(&store.pool)
        .await
        .unwrap();

        assert!(matches!(
            store
                .claim_decision(
                    id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Accepted,
                        granted_role: None,
                        at: 101,
                    }
                )
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.delete_knock(id).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store
                .create_knock_with_id(
                    Uuid::new_v4(),
                    "node-legacy",
                    KnockDirection::Inbound,
                    scope,
                    "new".to_string(),
                    102,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    #[tokio::test]
    async fn deletion_retains_record_and_journal_but_filters_normal_reads() {
        let store = store().await;
        let record = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let claim = KnockDecision {
            by_node_id: "sensitive-admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store
            .claim_decision(record.id, claim)
            .await
            .unwrap()
            .unwrap();
        store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap();
        let accepted = store
            .complete_decision(record.id, claim_id, Some("admin".to_string()))
            .await
            .unwrap();
        store.delete_knock(record.id).await.unwrap();
        assert!(store.get_knock(record.id).await.unwrap().is_none());
        assert!(matches!(
            store
                .create_knock_with_id(
                    record.id,
                    "node-a",
                    KnockDirection::Inbound,
                    resource_scope("canvas-1"),
                    "reused".to_string(),
                    200,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::DeletedKnockId)
        ));
        let deleted_at: Option<i64> =
            sqlx::query_scalar("SELECT deleted_at FROM knockz WHERE id = ?1")
                .bind(record.id.to_string())
                .fetch_one(&store.pool)
                .await
                .unwrap();
        assert!(deleted_at.is_some());
        let retained: (String, String, String, String, String, Option<String>) = sqlx::query_as(
            "SELECT node_id, status, scope_json, message, decisions_json, metadata_json FROM knockz WHERE id = ?1",
        )
        .bind(record.id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(retained.0, "node-a");
        assert_eq!(retained.1, KnockStatus::Accepted.as_str());
        assert_eq!(
            retained.2,
            serde_json::to_string(&resource_scope("canvas-1")).unwrap()
        );
        assert_eq!(retained.3, "let me in");
        assert_eq!(
            serde_json::from_str::<Vec<KnockDecision>>(&retained.4).unwrap(),
            accepted.decisions
        );
        assert_eq!(retained.5, None);
        let journal: (String, Option<String>, Option<String>) = sqlx::query_as(
            "SELECT state, claim_id, claim_json FROM knock_decision_journalz WHERE knock_id = ?1",
        )
        .bind(record.id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert_eq!(journal.0, "finalized");
        assert_eq!(journal.1.as_deref(), Some(claim_id.to_string().as_str()));
        assert!(journal.2.is_some());
        assert!(store.list_all().await.unwrap().is_empty());
        assert!(store.list_pending().await.unwrap().is_empty());
        assert!(store.find_by_node_id("node-a").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn deleted_pending_scope_allows_fresh_id_but_never_reuses_deleted_id() {
        let store = store().await;
        let deleted = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                86_400,
                None,
            )
            .await
            .unwrap();
        store.delete_knock(deleted.id).await.unwrap();
        assert!(matches!(
            store
                .create_knock_with_id(
                    deleted.id,
                    "node-a",
                    KnockDirection::Inbound,
                    resource_scope("canvas-1"),
                    "same id".to_string(),
                    101,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::DeletedKnockId)
        ));
        let fresh = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "fresh id".to_string(),
                102,
                86_400,
                None,
            )
            .await
            .unwrap();
        assert_ne!(fresh.id, deleted.id);
        assert_eq!(store.list_pending().await.unwrap(), vec![fresh.clone()]);
        assert_eq!(store.find_by_node_id("node-a").await.unwrap(), Some(fresh));
    }

    #[tokio::test]
    async fn delete_and_claim_race_cannot_leave_a_deleted_claim_active() {
        let store = store().await;
        let record = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let decision = KnockDecision {
            by_node_id: "admin".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let (claim, deletion) = tokio::join!(
            store.claim_decision(record.id, decision),
            store.delete_knock(record.id)
        );
        match (claim, deletion) {
            (Ok(Some(_)), Err(StoreError::KnockDecisionUnavailable)) => {
                assert!(store.get_knock(record.id).await.unwrap().is_some());
            }
            (Err(StoreError::NotFound), Ok(())) => {
                assert!(store.get_knock(record.id).await.unwrap().is_none());
            }
            outcome => panic!("unexpected delete/claim outcome: {outcome:?}"),
        }
    }

    #[tokio::test]
    async fn outbound_deletion_keeps_the_id_fence_without_a_journal() {
        let store = store().await;
        let id = Uuid::new_v4();
        store
            .create_knock_with_id(
                id,
                "node-a",
                KnockDirection::Outbound,
                resource_scope("canvas-1"),
                "outbound".to_string(),
                100,
                86_400,
                None,
            )
            .await
            .unwrap();
        let journal: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM knock_decision_journalz WHERE knock_id = ?1)",
        )
        .bind(id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert!(!journal);

        store.delete_knock(id).await.unwrap();
        assert!(matches!(
            store
                .create_knock_with_id(
                    id,
                    "node-a",
                    KnockDirection::Outbound,
                    resource_scope("canvas-1"),
                    "reuse".to_string(),
                    200,
                    86_400,
                    None,
                )
                .await,
            Err(StoreError::DeletedKnockId)
        ));
        let fresh = store
            .create_knock(
                "node-a",
                KnockDirection::Outbound,
                resource_scope("canvas-1"),
                "fresh".to_string(),
                201,
                None,
            )
            .await
            .unwrap();
        assert_ne!(fresh.id, id);
    }

    #[tokio::test]
    async fn claims_are_durable_and_not_released_after_a_lost_start() {
        let store = store().await;
        let record = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let first = KnockDecision {
            by_node_id: "admin-1".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let second = KnockDecision {
            by_node_id: "admin-2".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 102,
        };
        let claim_id = store
            .claim_decision(record.id, first.clone())
            .await
            .unwrap()
            .unwrap();
        let restarted_before_start = SqliteKnockStore::new(store.pool.clone());
        assert!(matches!(
            restarted_before_start
                .claim_decision(record.id, first.clone())
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(store.claim_decision(record.id, second).await.is_err());
        assert!(!store
            .start_accept_effect(record.id, Uuid::new_v4())
            .await
            .unwrap());
        assert!(store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        assert!(!store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        let restarted = SqliteKnockStore::new(store.pool.clone());
        assert!(matches!(
            restarted
                .claim_decision(
                    record.id,
                    KnockDecision {
                        by_node_id: "restarted".to_string(),
                        outcome: KnockStatus::Accepted,
                        granted_role: None,
                        at: 102,
                    }
                )
                .await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        assert!(matches!(
            store.claim_decision(record.id, first).await,
            Err(StoreError::KnockDecisionUnavailable)
        ));
        let held = store.get_knock(record.id).await.unwrap().unwrap();
        assert_eq!(held.status, KnockStatus::Pending);
        assert!(held.decisions.is_empty());
        assert_eq!(held.processed_at, None);
        assert_eq!(held.processed_by, None);
    }

    #[tokio::test]
    async fn different_id_cannot_join_a_pending_scope_and_pending_never_expires() {
        let store = store().await;
        let pending = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "first".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let conflict = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "different id".to_string(),
                i64::MAX,
                86_400,
                None,
            )
            .await
            .unwrap_err();
        assert!(matches!(conflict, StoreError::Conflict(_)));
        assert_eq!(
            store.get_knock(pending.id).await.unwrap().unwrap().status,
            KnockStatus::Pending
        );
    }

    #[tokio::test]
    async fn complete_claim_audits_the_actual_role() {
        let store = store().await;
        let record = store
            .create_knock(
                "node-a",
                KnockDirection::Inbound,
                resource_scope("canvas-1"),
                "let me in".to_string(),
                100,
                None,
            )
            .await
            .unwrap();
        let claim = KnockDecision {
            by_node_id: "admin-1".to_string(),
            outcome: KnockStatus::Accepted,
            granted_role: None,
            at: 101,
        };
        let claim_id = store
            .claim_decision(record.id, claim.clone())
            .await
            .unwrap()
            .unwrap();
        assert!(store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
        let completed = store
            .complete_decision(record.id, claim_id, Some("admin".to_string()))
            .await
            .unwrap();
        assert_eq!(completed.status, KnockStatus::Accepted);
        assert_eq!(completed.decisions.len(), 1);
        assert_eq!(
            completed.decisions[0].granted_role.as_deref(),
            Some("admin")
        );
        assert_eq!(completed.decisions[0].by_node_id, "admin-1");
        let claim_json: String = sqlx::query_scalar(
            "SELECT claim_json FROM knock_decision_journalz WHERE knock_id = ?1",
        )
        .bind(record.id.to_string())
        .fetch_one(&store.pool)
        .await
        .unwrap();
        assert!(store
            .finalized_result_matches(record.id, claim_id, &claim_json, &completed)
            .await
            .unwrap());
        let mut mismatched_result = completed.clone();
        mismatched_result.decisions[0].granted_role = Some("viewer".to_string());
        assert!(!store
            .finalized_result_matches(record.id, claim_id, &claim_json, &mismatched_result)
            .await
            .unwrap());
        assert!(!store
            .start_accept_effect(record.id, claim_id)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn lifecycle_fixture_covers_stable_retry_and_wait() {
        let path = format!(
            "{}/fixtures/knock/k1-lifecycle.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let fixture = std::fs::read_to_string(path).unwrap();
        let json: serde_json::Value = serde_json::from_str(&fixture).unwrap();
        assert_eq!(json["retry_after_seconds"], 86_400);
        assert_eq!(json["events"].as_array().unwrap().len(), 9);
    }
}
