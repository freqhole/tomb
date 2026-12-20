//! retry policy and transactional inbound knock merging.

use super::super::queries::{get_knock_on, latest_denial_on};
use super::super::rules::{retry_ready, retry_seconds, same_request, validate_merge};
use super::super::KnockRecord;
use super::SqliteKnockStore;
use crate::error::StoreError;

#[cfg(test)]
#[path = "retry_tests.rs"]
mod tests;

pub(super) enum MergeClock {
    Database,
    #[cfg(test)]
    Fixed(i64),
}

impl SqliteKnockStore {
    /// set the app-owned retry interval for creation and inbound merging.
    ///
    /// explicit intervals passed to `create_knock_with_id` or
    /// `submit_with_retry` remain authoritative for those calls.
    pub fn with_retry_after_hours(mut self, hours: u32) -> Result<Self, StoreError> {
        self.retry_after_seconds = retry_seconds(hours)?;
        Ok(self)
    }

    pub(super) async fn merge_knock_inner(
        &self,
        record: KnockRecord,
        clock: MergeClock,
    ) -> Result<bool, StoreError> {
        validate_merge(&record)?;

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
            if same_request(&existing, &record.node_id, record.direction, &record.scope) {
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

        let latest_denial = latest_denial_on(&mut tx, &record.node_id, &scope_json).await?;
        if let Some(processed_at) = latest_denial {
            let now: i64 = match clock {
                #[cfg(test)]
                MergeClock::Fixed(now) => now,
                MergeClock::Database => {
                    sqlx::query_scalar("SELECT unixepoch()")
                        .fetch_one(&mut *tx)
                        .await?
                }
            };
            if !retry_ready(now, processed_at, self.retry_after_seconds) {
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
}
