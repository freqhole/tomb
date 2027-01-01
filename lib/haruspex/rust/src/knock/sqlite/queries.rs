//! sqlite knock record and stable-create queries.

use uuid::Uuid;

use super::super::rules::{retry_ready, same_request, validate_interval};
use super::super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus};
use crate::error::StoreError;

#[derive(sqlx::FromRow)]
pub(super) struct KnockRow {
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

pub(crate) async fn get_knock_on(
    connection: &mut sqlx::SqliteConnection,
    knock_id: Uuid,
) -> Result<Option<KnockRecord>, StoreError> {
    let row: Option<KnockRow> = sqlx::query_as(
        r#"SELECT id, node_id, direction, scope_json, message, status, created_at,
                  processed_at, processed_by, decisions_json, metadata_json
           FROM knockz WHERE id = ?1 AND deleted_at IS NULL"#,
    )
    .bind(knock_id.to_string())
    .fetch_optional(connection)
    .await?;
    row.map(TryInto::try_into).transpose()
}

/// pending inbound knocks on an existing connection or transaction, oldest first.
pub(super) async fn pending_inbound_on(
    connection: &mut sqlx::SqliteConnection,
) -> Result<Vec<KnockRecord>, StoreError> {
    let rows: Vec<KnockRow> = sqlx::query_as(
        r#"SELECT id, node_id, direction, scope_json, message, status, created_at,
                  processed_at, processed_by, decisions_json, metadata_json
           FROM knockz WHERE status = 'pending' AND direction = 'inbound' AND deleted_at IS NULL
           ORDER BY created_at ASC"#,
    )
    .fetch_all(connection)
    .await?;
    rows.into_iter().map(TryInto::try_into).collect()
}

pub(super) async fn get_knock(
    pool: &sqlx::SqlitePool,
    knock_id: Uuid,
) -> Result<Option<KnockRecord>, StoreError> {
    let row: Option<KnockRow> = sqlx::query_as(
        r#"SELECT id, node_id, direction, scope_json, message, status, created_at,
                  processed_at, processed_by, decisions_json, metadata_json
           FROM knockz WHERE id = ?1 AND deleted_at IS NULL"#,
    )
    .bind(knock_id.to_string())
    .fetch_optional(pool)
    .await?;
    row.map(TryInto::try_into).transpose()
}

pub(super) async fn list_pending_on(
    pool: &sqlx::SqlitePool,
) -> Result<Vec<KnockRecord>, StoreError> {
    let rows: Vec<KnockRow> = sqlx::query_as(
        r#"SELECT id, node_id, direction, scope_json, message, status, created_at,
                  processed_at, processed_by, decisions_json, metadata_json
           FROM knockz WHERE status = 'pending' AND deleted_at IS NULL
           ORDER BY created_at ASC"#,
    )
    .fetch_all(pool)
    .await?;
    rows.into_iter().map(TryInto::try_into).collect()
}

pub(super) async fn list_all_on(pool: &sqlx::SqlitePool) -> Result<Vec<KnockRecord>, StoreError> {
    let rows: Vec<KnockRow> = sqlx::query_as(
        r#"SELECT id, node_id, direction, scope_json, message, status, created_at,
                  processed_at, processed_by, decisions_json, metadata_json
           FROM knockz WHERE deleted_at IS NULL ORDER BY created_at DESC"#,
    )
    .fetch_all(pool)
    .await?;
    rows.into_iter().map(TryInto::try_into).collect()
}

pub(super) async fn find_by_node_on(
    pool: &sqlx::SqlitePool,
    node_id: &str,
) -> Result<Option<KnockRecord>, StoreError> {
    let row: Option<KnockRow> = sqlx::query_as(
        r#"SELECT id, node_id, direction, scope_json, message, status, created_at,
                  processed_at, processed_by, decisions_json, metadata_json
           FROM knockz WHERE node_id = ?1 AND deleted_at IS NULL
           ORDER BY created_at DESC LIMIT 1"#,
    )
    .bind(node_id)
    .fetch_optional(pool)
    .await?;
    row.map(TryInto::try_into).transpose()
}

pub(super) async fn latest_denial_on(
    connection: &mut sqlx::SqliteConnection,
    node_id: &str,
    scope_key: &str,
) -> Result<Option<i64>, StoreError> {
    let (latest, invalid): (Option<i64>, i64) = sqlx::query_as(
        r#"SELECT MAX(processed_at),
                  COUNT(CASE WHEN processed_at IS NULL OR processed_at < 0
                                  OR processed_by IS NULL OR processed_by = ''
                             THEN 1 END)
           FROM knockz
           WHERE node_id = ?1 AND scope_key = ?2 AND status = 'denied'
             AND deleted_at IS NULL"#,
    )
    .bind(node_id)
    .bind(scope_key)
    .fetch_one(connection)
    .await?;
    if invalid != 0 {
        return Err(StoreError::Conflict(
            "invalid denied knock history".to_string(),
        ));
    }
    Ok(latest)
}

pub(super) struct NewKnock<'a> {
    pub id: Uuid,
    pub node_id: &'a str,
    pub direction: KnockDirection,
    pub scope: KnockScope,
    pub message: String,
    pub created_at: i64,
    pub retry_after_seconds: i64,
    pub metadata: Option<serde_json::Value>,
}

pub(super) async fn create_knock_with_id_on(
    connection: &mut sqlx::SqliteConnection,
    new_knock: NewKnock<'_>,
) -> Result<KnockRecord, StoreError> {
    let NewKnock {
        id,
        node_id,
        direction,
        scope,
        message,
        created_at,
        retry_after_seconds,
        metadata,
    } = new_knock;
    validate_interval(retry_after_seconds)?;
    let id_str = id.to_string();
    let existing = get_knock_on(connection, id).await?;
    if let Some(existing) = existing {
        if same_request(&existing, node_id, direction, &scope) {
            return Ok(existing);
        }
        return Err(StoreError::Conflict(
            "knock id is already used for a different request".to_string(),
        ));
    }
    let deleted_at: Option<Option<i64>> =
        sqlx::query_scalar("SELECT deleted_at FROM knockz WHERE id = ?1")
            .bind(&id_str)
            .fetch_optional(&mut *connection)
            .await?;
    if deleted_at.flatten().is_some() {
        return Err(StoreError::DeletedKnockId);
    }
    if deleted_at.is_some() {
        return Err(StoreError::Conflict(
            "knock id is already used for a different request".to_string(),
        ));
    }

    let scope_key = serde_json::to_string(&scope)?;
    let pending: Option<String> = sqlx::query_scalar(
        r#"SELECT id FROM knockz
           WHERE node_id = ?1 AND scope_key = ?2 AND status = 'pending'
             AND deleted_at IS NULL LIMIT 1"#,
    )
    .bind(node_id)
    .bind(&scope_key)
    .fetch_optional(&mut *connection)
    .await?;
    if pending.is_some() {
        return Err(StoreError::Conflict(
            "an active knock already exists for node + this scope".to_string(),
        ));
    }

    if let Some(processed_at) = latest_denial_on(connection, node_id, &scope_key).await? {
        if !retry_ready(created_at, processed_at, retry_after_seconds) {
            return Err(StoreError::Conflict("knock retry is too early".to_string()));
        }
    }

    let metadata_json = metadata.map(|m| serde_json::to_string(&m)).transpose()?;
    let result = sqlx::query(
        r#"INSERT INTO knockz
           (id, node_id, direction, scope_key, scope_json, message, status, created_at, decisions_json, metadata_json)
           VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, '[]', ?8)"#,
    )
    .bind(&id_str)
    .bind(node_id)
    .bind(direction.as_str())
    .bind(&scope_key)
    .bind(&message)
    .bind(KnockStatus::Pending.as_str())
    .bind(created_at)
    .bind(&metadata_json)
    .execute(&mut *connection)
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
        .execute(&mut *connection)
        .await?;
    }
    get_knock_on(connection, id)
        .await?
        .ok_or(StoreError::NotFound)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knock::{sqlite::SqliteKnockStore, KnockStore, ManagedKnockStore};

    #[tokio::test]
    async fn configurable_retry_matches_shared_fixture() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../fixtures/knock/retry-policy.json"))
                .unwrap();
        for case in cases {
            let store = SqliteKnockStore::new(crate::sqlite::test_pool().await);
            let interval = case["retry_hours"].as_i64().unwrap() * 3600;
            let first = store
                .create_knock_with_id(
                    Uuid::new_v4(),
                    "peer",
                    KnockDirection::Inbound,
                    KnockScope::Browse,
                    String::new(),
                    1000,
                    interval,
                    None,
                )
                .await
                .unwrap();
            store
                .reject_decision(
                    first.id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Denied,
                        granted_role: None,
                        at: 1000,
                    },
                )
                .await
                .unwrap()
                .unwrap();
            let result = store
                .create_knock_with_id(
                    Uuid::new_v4(),
                    "peer",
                    KnockDirection::Inbound,
                    KnockScope::Browse,
                    String::new(),
                    1000 + case["elapsed_seconds"].as_i64().unwrap(),
                    interval,
                    None,
                )
                .await;
            assert_eq!(result.is_ok(), case["allowed"].as_bool().unwrap());
            assert_eq!(
                store.get_knock(first.id).await.unwrap().unwrap().status,
                KnockStatus::Denied
            );
        }
    }

    #[tokio::test]
    async fn malformed_denial_blocks_creation_and_merge() {
        for missing_time in [true, false] {
            let pool = crate::sqlite::test_pool().await;
            let store = SqliteKnockStore::new(pool.clone());
            let first = store
                .create_knock(
                    "peer",
                    KnockDirection::Inbound,
                    KnockScope::Browse,
                    String::new(),
                    1,
                    None,
                )
                .await
                .unwrap();
            store
                .reject_decision(
                    first.id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Denied,
                        granted_role: None,
                        at: 1,
                    },
                )
                .await
                .unwrap()
                .unwrap();
            let second = store
                .create_knock_with_id(
                    Uuid::new_v4(),
                    "peer",
                    KnockDirection::Inbound,
                    KnockScope::Browse,
                    String::new(),
                    100_000,
                    3600,
                    None,
                )
                .await
                .unwrap();
            store
                .reject_decision(
                    second.id,
                    KnockDecision {
                        by_node_id: "admin".to_string(),
                        outcome: KnockStatus::Denied,
                        granted_role: None,
                        at: 100_000,
                    },
                )
                .await
                .unwrap()
                .unwrap();
            let query = if missing_time {
                sqlx::query("UPDATE knockz SET processed_at = NULL WHERE id = ?")
            } else {
                sqlx::query("UPDATE knockz SET processed_by = NULL WHERE id = ?")
            };
            query
                .bind(first.id.to_string())
                .execute(&pool)
                .await
                .unwrap();
            assert!(matches!(
                store
                    .create_knock_with_id(
                        Uuid::new_v4(),
                        "peer",
                        KnockDirection::Inbound,
                        KnockScope::Browse,
                        String::new(),
                        200_000,
                        3600,
                        None,
                    )
                    .await,
                Err(StoreError::Conflict(_))
            ));
            let mut imported = first;
            imported.id = Uuid::new_v4();
            assert!(matches!(
                store.merge_knock(imported).await,
                Err(StoreError::Conflict(_))
            ));
        }
    }

    #[tokio::test]
    async fn managed_retry_uses_the_most_recent_denial_time_across_account_scopes() {
        let store = SqliteKnockStore::new(crate::sqlite::test_pool().await);
        let first = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "peer",
                KnockDirection::Inbound,
                KnockScope::Account {
                    requested_username: Some("alice".to_string()),
                },
                String::new(),
                100,
                3600,
                None,
            )
            .await
            .unwrap();
        store
            .reject_decision(
                first.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 10_000,
                },
            )
            .await
            .unwrap()
            .unwrap();
        let second = store
            .create_knock_with_id(
                Uuid::new_v4(),
                "peer",
                KnockDirection::Inbound,
                KnockScope::Account {
                    requested_username: Some("bob".to_string()),
                },
                String::new(),
                200,
                3600,
                None,
            )
            .await
            .unwrap();
        store
            .reject_decision(
                second.id,
                KnockDecision {
                    by_node_id: "admin".to_string(),
                    outcome: KnockStatus::Denied,
                    granted_role: None,
                    at: 200,
                },
            )
            .await
            .unwrap()
            .unwrap();

        let (record, created) = store
            .submit_with_retry("peer", "alice", "", 10_001, 3600)
            .await
            .unwrap();
        assert_eq!(record.id, first.id);
        assert!(!created);
    }
}
