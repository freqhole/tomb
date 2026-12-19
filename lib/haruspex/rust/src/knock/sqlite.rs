//! sqlite-backed `KnockStore`.
//!
//! implements first-wins decisions. a responder claims a pending knock
//! before running an accept effect; only the matching claim can finalize
//! or release the record.

use async_trait::async_trait;
use sqlx::SqlitePool;
use std::collections::HashMap;
use tokio::sync::Mutex;
use uuid::Uuid;

use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
use crate::error::StoreError;

pub struct SqliteKnockStore {
    pub(super) pool: SqlitePool,
    claims: Mutex<HashMap<Uuid, KnockDecision>>,
}

/// append a decision to a knock's audit log and resolve its status, on an
/// existing connection or transaction.
pub(super) async fn record_decision_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
    decision: &KnockDecision,
) -> Result<(), StoreError> {
    let id_str = knock_id.to_string();
    let existing: Option<(String, String, Option<i64>, Option<String>)> = sqlx::query_as(
        r#"SELECT decisions_json, status, processed_at, processed_by
           FROM knockz WHERE id = ?1"#,
    )
    .bind(&id_str)
    .fetch_optional(&mut *connection)
    .await?;
    let existing = existing.ok_or(StoreError::NotFound)?;
    let (existing, status, processed_at, processed_by) = existing;
    if status != KnockStatus::Pending.as_str() || processed_at.is_some() || processed_by.is_some() {
        return Err(StoreError::Conflict(
            "knock already processed or claimed".to_string(),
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
          AND processed_at IS NULL AND processed_by IS NULL
        "#,
    )
    .bind(decision.outcome.as_str())
    .bind(decision.at)
    .bind(&decision.by_node_id)
    .bind(&decisions_json)
    .bind(&id_str)
    .execute(connection)
    .await?;
    if result.rows_affected() == 0 {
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
        FROM knockz WHERE id = ?1
        "#,
    )
    .bind(knock_id.to_string())
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

impl SqliteKnockStore {
    pub fn new(pool: SqlitePool) -> Self {
        Self {
            pool,
            claims: Mutex::new(HashMap::new()),
        }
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
            86_400,
            metadata,
        )
        .await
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
        if let Some(existing) = self.get_knock(id).await? {
            if existing.node_id == node_id
                && existing.direction == direction
                && existing.scope == scope
            {
                return Ok(existing);
            }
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
               LIMIT 1"#,
        )
        .bind(node_id)
        .bind(&scope_key)
        .fetch_optional(&self.pool)
        .await?;
        if pending.is_some() {
            return Err(StoreError::Conflict(
                "an active knock already exists for node + this scope".to_string(),
            ));
        }

        let latest_denial: Option<i64> = sqlx::query_scalar(
            r#"SELECT processed_at FROM knockz
               WHERE node_id = ?1 AND scope_key = ?2 AND status = 'denied'
               ORDER BY processed_at DESC LIMIT 1"#,
        )
        .bind(node_id)
        .bind(&scope_key)
        .fetch_optional(&self.pool)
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
        .execute(&self.pool)
        .await;

        match result {
            Ok(_) => {}
            Err(sqlx::Error::Database(db_err)) if db_err.is_unique_violation() => {
                return Err(StoreError::Conflict(format!(
                    "an active knock already exists for node {node_id} + this scope"
                )));
            }
            Err(e) => return Err(e.into()),
        }

        self.get_knock(id).await?.ok_or(StoreError::NotFound)
    }

    async fn get_knock(&self, knock_id: Uuid) -> Result<Option<KnockRecord>, StoreError> {
        let id = knock_id.to_string();
        let row: Option<KnockRow> = sqlx::query_as(
            r#"
            SELECT id, node_id, direction, scope_json, message, status, created_at,
                   processed_at, processed_by, decisions_json, metadata_json
            FROM knockz WHERE id = ?1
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
            FROM knockz WHERE status = 'pending'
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
        let mut tx = self.pool.begin().await?;
        record_decision_on(&mut tx, knock_id, &decision).await?;
        tx.commit().await?;

        self.get_knock(knock_id).await?.ok_or(StoreError::NotFound)
    }

    async fn claim_decision(
        &self,
        knock_id: Uuid,
        decision: KnockDecision,
    ) -> Result<bool, StoreError> {
        let id = knock_id.to_string();
        let mut tx = self.pool.begin().await?;
        let row: Option<(String, Option<i64>, Option<String>)> = sqlx::query_as(
            r#"SELECT status, processed_at, processed_by
               FROM knockz WHERE id = ?1"#,
        )
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((status, processed_at, processed_by)) = row else {
            return Ok(false);
        };
        if status != KnockStatus::Pending.as_str()
            || processed_at.is_some()
            || processed_by.is_some()
        {
            return Ok(false);
        }

        let result = sqlx::query(
            r#"UPDATE knockz
               SET processed_at = ?1, processed_by = ?2
               WHERE id = ?3 AND status = 'pending'
                 AND processed_at IS NULL AND processed_by IS NULL"#,
        )
        .bind(decision.at)
        .bind(&decision.by_node_id)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Ok(false);
        }
        tx.commit().await?;
        self.claims.lock().await.insert(knock_id, decision);
        Ok(true)
    }

    async fn complete_decision(
        &self,
        knock_id: Uuid,
        claim: &KnockDecision,
        granted_role: Option<String>,
    ) -> Result<KnockRecord, StoreError> {
        {
            let claims = self.claims.lock().await;
            if claims.get(&knock_id) != Some(claim) {
                return Err(StoreError::Conflict(
                    "decision claim does not match the outstanding claim".to_string(),
                ));
            }
        }

        let id = knock_id.to_string();
        let mut tx = self.pool.begin().await?;
        let existing: Option<(String, String, Option<i64>, Option<String>)> = sqlx::query_as(
            r#"SELECT decisions_json, status, processed_at, processed_by
               FROM knockz WHERE id = ?1"#,
        )
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((existing, status, processed_at, processed_by)) = existing else {
            return Err(StoreError::NotFound);
        };
        if status != KnockStatus::Pending.as_str()
            || processed_at != Some(claim.at)
            || processed_by.as_deref() != Some(claim.by_node_id.as_str())
        {
            return Err(StoreError::Conflict(
                "decision claim is no longer outstanding".to_string(),
            ));
        }

        let mut decisions: Vec<KnockDecision> = serde_json::from_str(&existing)?;
        let final_decision = KnockDecision {
            by_node_id: claim.by_node_id.clone(),
            outcome: claim.outcome,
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
                 AND processed_at = ?2 AND processed_by = ?3"#,
        )
        .bind(claim.outcome.as_str())
        .bind(claim.at)
        .bind(&claim.by_node_id)
        .bind(&decisions_json)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Err(StoreError::Conflict(
                "decision claim is no longer outstanding".to_string(),
            ));
        }
        tx.commit().await?;
        self.claims.lock().await.remove(&knock_id);
        self.get_knock(knock_id).await?.ok_or(StoreError::NotFound)
    }

    async fn release_decision(
        &self,
        knock_id: Uuid,
        claim: &KnockDecision,
    ) -> Result<(), StoreError> {
        {
            let claims = self.claims.lock().await;
            if claims.get(&knock_id) != Some(claim) {
                return Err(StoreError::Conflict(
                    "decision claim does not match the outstanding claim".to_string(),
                ));
            }
        }

        let id = knock_id.to_string();
        let mut tx = self.pool.begin().await?;
        let result = sqlx::query(
            r#"UPDATE knockz
               SET processed_at = NULL, processed_by = NULL
               WHERE id = ?1 AND status = 'pending'
                 AND processed_at = ?2 AND processed_by = ?3"#,
        )
        .bind(&id)
        .bind(claim.at)
        .bind(&claim.by_node_id)
        .execute(&mut *tx)
        .await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            return Err(StoreError::Conflict(
                "decision claim is no longer outstanding".to_string(),
            ));
        }
        tx.commit().await?;
        self.claims.lock().await.remove(&knock_id);
        Ok(())
    }

    async fn list_all(&self) -> Result<Vec<KnockRecord>, StoreError> {
        let rows: Vec<KnockRow> = sqlx::query_as(
            r#"
            SELECT id, node_id, direction, scope_json, message, status, created_at,
                   processed_at, processed_by, decisions_json, metadata_json
            FROM knockz ORDER BY created_at DESC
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
            FROM knockz WHERE node_id = ?1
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
        let result = sqlx::query("DELETE FROM knockz WHERE id = ?1")
            .bind(&id)
            .execute(&self.pool)
            .await?;

        if result.rows_affected() == 0 {
            return Err(StoreError::NotFound);
        }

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

    fn resource_scope(resource_id: &str) -> KnockScope {
        KnockScope::Resource {
            resource_id: resource_id.to_string(),
            requested_role: Some(Role::Member),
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
            .record_decision(
                first.id,
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 101,
                },
            )
            .await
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
        store
            .record_decision(
                resolved.id,
                KnockDecision {
                    by_node_id: "admin-1".to_string(),
                    outcome: KnockStatus::Accepted,
                    granted_role: Some("member".to_string()),
                    at: 101,
                },
            )
            .await
            .unwrap();

        let listed = store.list_pending().await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, pending.id);
    }

    #[tokio::test]
    async fn record_decision_is_first_decision_wins() {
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

        let after_first = store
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
            .unwrap();
        assert_eq!(after_first.status, KnockStatus::Accepted);
        assert_eq!(after_first.decisions.len(), 1);

        let late = store
            .record_decision(
                knock.id,
                KnockDecision {
                    by_node_id: "admin-2".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 102,
                },
            )
            .await
            .unwrap_err();
        assert!(matches!(late, StoreError::Conflict(_)));

        let unchanged = store.get_knock(knock.id).await.unwrap().unwrap();
        assert_eq!(unchanged.status, KnockStatus::Accepted);
        assert_eq!(unchanged.decisions.len(), 1);
        assert_eq!(unchanged.processed_by.as_deref(), Some("admin-1"));
        assert_eq!(unchanged.processed_at, Some(101));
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
    async fn concurrent_claim_has_one_winner_and_failed_claim_leaves_pending() {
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
            outcome: KnockStatus::Denied,
            granted_role: None,
            at: 102,
        };
        assert!(store
            .claim_decision(record.id, first.clone())
            .await
            .unwrap());
        assert!(!store.claim_decision(record.id, second).await.unwrap());
        store.release_decision(record.id, &first).await.unwrap();
        let released = store.get_knock(record.id).await.unwrap().unwrap();
        assert_eq!(released.status, KnockStatus::Pending);
        assert!(released.decisions.is_empty());
        assert_eq!(released.processed_at, None);
        assert_eq!(released.processed_by, None);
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
        assert!(store
            .claim_decision(record.id, claim.clone())
            .await
            .unwrap());
        let completed = store
            .complete_decision(record.id, &claim, Some("admin".to_string()))
            .await
            .unwrap();
        assert_eq!(completed.status, KnockStatus::Accepted);
        assert_eq!(completed.decisions.len(), 1);
        assert_eq!(
            completed.decisions[0].granted_role.as_deref(),
            Some("admin")
        );
        assert_eq!(completed.decisions[0].by_node_id, "admin-1");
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
