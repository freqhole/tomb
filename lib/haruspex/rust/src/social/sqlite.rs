//! sqlite-backed social record, rate-window, and claim adapter.

use std::collections::BTreeMap;

use async_trait::async_trait;
use sqlx::{SqlitePool, Transaction};

use super::contract::{
    apply_tombstone, rate_windows_map, snapshot_from, upsert, DeltaOperation, RecordMap,
    SocialDelta, SocialScope, SocialSnapshot, SocialStore, SocialStoreError, SocialTransaction,
};
use super::{
    Decision, DecisionClaimState, EffectReport, RecordId, SocialPolicy, SocialRecord,
    SocialRecordKind, SocialServiceResult,
};
use crate::identity::PeerKey;
use serde_json::Value;
use sqlx::SqliteConnection;

pub struct SqliteSocialStore {
    pool: SqlitePool,
    owner: crate::identity::PeerKey,
}

type SqliteSocialRecordRow = (String, String, i64, i64, Option<i64>, i64, String);

fn decode_record_row(
    (kind, id, revision, updated_at, deleted_at, version, json): SqliteSocialRecordRow,
) -> Result<SocialRecord, SocialStoreError> {
    let known_kind = !matches!(SocialRecordKind::parse(&kind), SocialRecordKind::Unknown(_));
    let parsed = serde_json::from_str::<SocialRecord>(&json);
    let record = match parsed {
        Ok(record) => record,
        Err(_error) if !known_kind => {
            let value = serde_json::from_str::<Value>(&json).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: id.clone(),
                    reason: error.to_string(),
                }
            })?;
            let opaque_revision = u64::try_from(revision).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: id.clone(),
                    reason: error.to_string(),
                }
            })?;
            let opaque_version = u32::try_from(version).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: id.clone(),
                    reason: error.to_string(),
                }
            })?;
            SocialRecord::Unknown {
                kind: kind.clone(),
                id: id.clone(),
                revision: opaque_revision,
                updated_at,
                deleted_at,
                v: opaque_version,
                value,
            }
        }
        Err(error) => {
            return Err(SocialStoreError::CorruptRecord {
                record_id: id,
                reason: error.to_string(),
            });
        }
    };
    if record.kind().as_str() != kind
        || record.id() != id
        || i64::try_from(record.revision()).ok() != Some(revision)
        || record.updated_at() != updated_at
        || record.deleted_at() != deleted_at
        || i64::from(record.version()) != version
    {
        return Err(SocialStoreError::CorruptRecord {
            record_id: id,
            reason: "record payload does not match its stored envelope columns".to_owned(),
        });
    }
    Ok(record)
}

/// loads the effective persisted social policy using a caller-owned sqlite connection.
pub async fn load_policy_in_transaction(
    conn: &mut SqliteConnection,
    owner: &PeerKey,
) -> Result<SocialPolicy, SocialStoreError> {
    let owner_text = owner
        .canonical_text()
        .map_err(|_| SocialStoreError::InvalidScope {
            reason: "invalid owner peer key".to_owned(),
        })?;
    let rows = sqlx::query_as::<_, SqliteSocialRecordRow>(
        "SELECT record_kind, record_id, rev, updated_at, deleted_at, v, record_json \
         FROM social_records \
         WHERE owner_peer_key = ?1 AND record_kind = 'social_policy'",
    )
    .bind(&owner_text)
    .fetch_all(conn)
    .await
    .map_err(|error| SocialStoreError::Unavailable {
        operation: format!("load social policy in caller transaction: {error}"),
    })?;
    let mut records = BTreeMap::new();
    for row in rows {
        let record = decode_record_row(row)?;
        if !matches!(record, SocialRecord::SocialPolicy(_)) {
            return Err(SocialStoreError::CorruptRecord {
                record_id: record.id().to_owned(),
                reason: "social policy row contains a non-policy record".to_owned(),
            });
        }
        upsert(&mut records, record)?;
    }
    let snapshot = snapshot_from(
        owner.clone(),
        &records,
        &BTreeMap::new(),
        &SocialScope {
            local_peer: owner.clone(),
            peers: Vec::new(),
            record_kinds: Vec::new(),
            group_ids: Vec::new(),
        },
    );
    Ok(snapshot.policy)
}

impl SqliteSocialStore {
    pub fn new(pool: SqlitePool, owner: crate::identity::PeerKey) -> Result<Self, SocialStoreError> {
        owner.canonical_text().map_err(|_| SocialStoreError::InvalidScope {
            reason: "sqlite store owner must be a valid peer key".to_owned(),
        })?;
        Ok(Self { pool, owner })
    }
}

#[async_trait]
impl SocialStore for SqliteSocialStore {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
        let tx = self.pool.begin().await.map_err(|error| SocialStoreError::Unavailable {
            operation: format!("begin sqlite social transaction: {error}"),
        })?;
        Ok(Box::new(SqliteSocialTransaction {
            owner: self.owner.clone(),
            tx,
            records: BTreeMap::new(),
            base_revisions: BTreeMap::new(),
            rate_windows: BTreeMap::new(),
            base_rate_windows: BTreeMap::new(),
            loaded: false,
            dirty: false,
        }))
    }
}

struct SqliteSocialTransaction {
    owner: crate::identity::PeerKey,
    tx: Transaction<'static, sqlx::Sqlite>,
    records: RecordMap,
    base_revisions: BTreeMap<(String, String), i64>,
    rate_windows: BTreeMap<String, super::RateWindow>,
    base_rate_windows: BTreeMap<String, String>,
    loaded: bool,
    dirty: bool,
}

impl SqliteSocialTransaction {
    fn owner_text(&self) -> Result<String, SocialStoreError> {
        self.owner
            .canonical_text()
            .map_err(|_| SocialStoreError::InvalidScope {
                reason: "invalid owner peer key".to_owned(),
            })
    }

    async fn read_claim_state(
        &mut self,
        claim_id: &RecordId,
    ) -> Result<Option<DecisionClaimState>, SocialStoreError> {
        let owner = self.owner_text()?;
        let row = sqlx::query_as::<_, (String, String, i64, String, String)>(
            "SELECT target, decision, decided_at, decision_json, state \
             FROM social_claims WHERE owner_peer_key = ?1 AND claim_id = ?2",
        )
        .bind(owner)
        .bind(claim_id.as_str())
        .fetch_optional(&mut *self.tx)
        .await
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("load sqlite social claim: {error}"),
        })?;
        row.map(|(target, decision_name, decided_at, decision_json, state_json)| {
            let saved_decision: Decision = serde_json::from_str(&decision_json).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: claim_id.as_str().to_owned(),
                    reason: format!("invalid stored decision: {error}"),
                }
            })?;
            let state: DecisionClaimState =
                serde_json::from_str(&state_json).map_err(|error| {
                    SocialStoreError::CorruptRecord {
                        record_id: claim_id.as_str().to_owned(),
                        reason: format!("invalid stored decision claim: {error}"),
                    }
                })?;
            let state_decision = match &state {
                DecisionClaimState::Pending { decision } => decision,
                DecisionClaimState::Finalized { result } => &result.decision,
            };
            let Some(claim) = state_decision.delta.claim.as_ref() else {
                return Err(SocialStoreError::CorruptRecord {
                    record_id: claim_id.as_str().to_owned(),
                    reason: "stored decision claim has no claim metadata".to_owned(),
                });
            };
            if &saved_decision != state_decision
                || &claim.id != claim_id
                || claim.target != target
                || claim.decision != decision_name
                || claim.decided_at.get() != decided_at
            {
                return Err(SocialStoreError::CorruptRecord {
                    record_id: claim_id.as_str().to_owned(),
                    reason: "stored decision claim does not match its indexed fields".to_owned(),
                });
            }
            Ok(state)
        })
        .transpose()
    }

    async fn load_state(&mut self) -> Result<(), SocialStoreError> {
        if self.loaded {
            return Ok(());
        }
        let owner = self.owner.canonical_text().map_err(|_| SocialStoreError::InvalidScope {
            reason: "invalid owner peer key".to_owned(),
        })?;
        let rows = sqlx::query_as::<_, SqliteSocialRecordRow>(
            "SELECT record_kind, record_id, rev, updated_at, deleted_at, v, record_json \
             FROM social_records WHERE owner_peer_key = ?1",
        )
        .bind(&owner)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("load sqlite social records: {error}"),
        })?;
        for row in rows {
            let revision = row.2;
            let record = decode_record_row(row)?;
            self.base_revisions.insert(
                (record.kind().as_str().to_owned(), record.id().to_owned()),
                revision,
            );
            upsert(&mut self.records, record)?;
        }
        let windows = sqlx::query_as::<_, (String, String)>(
            "SELECT peer_key, attempts_json FROM social_rate_windows WHERE owner_peer_key = ?1",
        )
        .bind(&owner)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("load sqlite social rate windows: {error}"),
        })?;
        for (peer, json) in windows {
            let window: super::RateWindow =
                serde_json::from_str(&json).map_err(|error| SocialStoreError::CorruptRecord {
                    record_id: peer.clone(),
                    reason: error.to_string(),
                })?;
            let canonical_peer = window.peer.canonical_text().map_err(|_| {
                SocialStoreError::CorruptRecord {
                    record_id: peer.clone(),
                    reason: "invalid rate-window peer key".to_owned(),
                }
            })?;
            if canonical_peer != peer {
                return Err(SocialStoreError::CorruptRecord {
                    record_id: peer,
                    reason: "rate-window peer does not match its storage key".to_owned(),
                });
            }
            window.validate().map_err(|reason| SocialStoreError::CorruptRecord {
                record_id: peer.clone(),
                reason: reason.to_owned(),
            })?;
            self.rate_windows.insert(peer.clone(), window);
            self.base_rate_windows.insert(peer, json);
        }
        self.loaded = true;
        Ok(())
    }
}

#[async_trait]
impl SocialTransaction for SqliteSocialTransaction {
    async fn load(&mut self, scope: &SocialScope) -> Result<SocialSnapshot, SocialStoreError> {
        scope.validate().map_err(|reason| SocialStoreError::InvalidScope {
            reason: reason.to_owned(),
        })?;
        if scope.local_peer != self.owner {
            return Err(SocialStoreError::InvalidScope {
                reason: "scope local_peer does not match the store owner".to_owned(),
            });
        }
        self.load_state().await?;
        Ok(snapshot_from(
            self.owner.clone(),
            &self.records,
            &self.rate_windows,
            scope,
        ))
    }

    async fn apply(&mut self, delta: SocialDelta) -> Result<(), SocialStoreError> {
        if delta.claim.is_some() {
            return Err(SocialStoreError::Unavailable {
                operation: "sqlite claim application is not implemented".to_owned(),
            });
        }
        self.load_state().await?;
        let mut records = self.records.clone();
        let mut rate_windows = self.rate_windows.clone();
        let mut dirty = self.dirty;
        for operation in delta.operations {
            match operation {
                DeltaOperation::Upsert { record } => {
                    dirty |= upsert(&mut records, record)?;
                }
                DeltaOperation::Tombstone {
                    record_kind,
                    id,
                    expected_rev,
                    deleted_at,
                } => {
                    dirty |=
                        apply_tombstone(&mut records, record_kind, id, expected_rev, deleted_at)?;
                }
            }
        }
        for (peer, window) in rate_windows_map(delta.rate_windows)? {
            if rate_windows.get(&peer) != Some(&window) {
                rate_windows.insert(peer, window);
                dirty = true;
            }
        }
        self.records = records;
        self.rate_windows = rate_windows;
        self.dirty = dirty;
        Ok(())
    }

    async fn load_claim(
        &mut self,
        claim_id: &RecordId,
    ) -> Result<Option<DecisionClaimState>, SocialStoreError> {
        self.read_claim_state(claim_id).await
    }

    async fn claim_first_wins(
        &mut self,
        decision: &Decision,
    ) -> Result<DecisionClaimState, SocialStoreError> {
        let claim = decision.delta.claim.as_ref().ok_or_else(|| {
            SocialStoreError::Unavailable {
                operation: "claim_first_wins requires a decision claim".to_owned(),
            }
        })?;
        if claim.target.is_empty() {
            return Err(SocialStoreError::Unavailable {
                operation: "claim target must not be empty".to_owned(),
            });
        }
        let owner = self.owner_text()?;
        let decision_json = serde_json::to_string(decision).map_err(|error| {
            SocialStoreError::CorruptRecord {
                record_id: claim.id.as_str().to_owned(),
                reason: format!("cannot encode decision claim: {error}"),
            }
        })?;
        let pending = DecisionClaimState::Pending {
            decision: decision.clone(),
        };
        let state_json = serde_json::to_string(&pending).map_err(|error| {
            SocialStoreError::CorruptRecord {
                record_id: claim.id.as_str().to_owned(),
                reason: format!("cannot encode pending decision claim: {error}"),
            }
        })?;
        sqlx::query(
            r#"INSERT OR IGNORE INTO social_claims
               (owner_peer_key, claim_id, target, decision, decided_at, decision_json, state)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
        )
        .bind(owner.clone())
        .bind(claim.id.as_str())
        .bind(&claim.target)
        .bind(&claim.decision)
        .bind(claim.decided_at.get())
        .bind(decision_json)
        .bind(state_json)
        .execute(&mut *self.tx)
        .await
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("claim sqlite social decision: {error}"),
        })?;

        if let Some(state) = self.read_claim_state(&claim.id).await? {
            let saved_decision = match &state {
                DecisionClaimState::Pending { decision } => decision,
                DecisionClaimState::Finalized { result } => &result.decision,
            };
            if saved_decision != decision {
                return Err(SocialStoreError::ClaimMismatch {
                    claim_id: claim.id.as_str().to_owned(),
                });
            }
            return Ok(state);
        }

        let owner = self.owner_text()?;
        let target_owner = sqlx::query_scalar::<_, String>(
            "SELECT claim_id FROM social_claims WHERE owner_peer_key = ?1 AND target = ?2",
        )
        .bind(owner)
        .bind(&claim.target)
        .fetch_optional(&mut *self.tx)
        .await
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("check sqlite social claim target: {error}"),
        })?;
        if target_owner.is_some() {
            return Err(SocialStoreError::ClaimConflict {
                target: claim.target.clone(),
            });
        }
        Err(SocialStoreError::Unavailable {
            operation: "sqlite social claim insert was ignored without a matching row".to_owned(),
        })
    }

    async fn apply_and_finalize(
        &mut self,
        claim_id: &RecordId,
        effect_reports: Vec<EffectReport>,
    ) -> Result<super::SocialServiceResult, SocialStoreError> {
        let Some(state) = self.read_claim_state(claim_id).await? else {
            return Err(SocialStoreError::Unavailable {
                operation: format!("sqlite decision claim not found: {}", claim_id.as_str()),
            });
        };
        let decision = match state {
            DecisionClaimState::Finalized { result } => return Ok(result),
            DecisionClaimState::Pending { decision } => decision,
        };
        let claim = decision.delta.claim.as_ref().ok_or_else(|| {
            SocialStoreError::CorruptRecord {
                record_id: claim_id.as_str().to_owned(),
                reason: "pending decision has no claim".to_owned(),
            }
        })?;
        if &claim.id != claim_id {
            return Err(SocialStoreError::CorruptRecord {
                record_id: claim_id.as_str().to_owned(),
                reason: "decision claim id does not match its stored key".to_owned(),
            });
        }
        let expected_effect_ids: Vec<_> = decision
            .effects
            .iter()
            .map(|effect| effect.id.as_str())
            .collect();
        let actual_effect_ids: Vec<_> = effect_reports
            .iter()
            .map(|report| match report {
                EffectReport::Executed(receipt) => receipt.effect_id.as_str(),
            })
            .collect();
        if expected_effect_ids != actual_effect_ids {
            return Err(SocialStoreError::Unavailable {
                operation: "effect reports do not match the saved decision".to_owned(),
            });
        }
        let pending_json = serde_json::to_string(&DecisionClaimState::Pending {
            decision: decision.clone(),
        })
        .map_err(|error| SocialStoreError::CorruptRecord {
            record_id: claim_id.as_str().to_owned(),
            reason: format!("cannot encode pending decision claim: {error}"),
        })?;

        let previous_records = self.records.clone();
        let previous_rate_windows = self.rate_windows.clone();
        let previous_dirty = self.dirty;
        let mut delta = decision.delta.clone();
        delta.claim = None;
        self.apply(delta).await?;
        let result = SocialServiceResult {
            decision,
            effect_reports,
        };
        let owner = self.owner_text()?;
        let state = DecisionClaimState::Finalized {
            result: result.clone(),
        };
        let state_json = serde_json::to_string(&state).map_err(|error| {
            SocialStoreError::CorruptRecord {
                record_id: claim_id.as_str().to_owned(),
                reason: format!("cannot encode finalized decision claim: {error}"),
            }
        })?;
        let updated = sqlx::query(
            "UPDATE social_claims SET state = ?1 \
             WHERE owner_peer_key = ?2 AND claim_id = ?3 AND state = ?4",
        )
        .bind(state_json)
        .bind(owner)
        .bind(claim_id.as_str())
        .bind(pending_json)
        .execute(&mut *self.tx)
        .await
        .map_err(|error| {
            self.records = previous_records.clone();
            self.rate_windows = previous_rate_windows.clone();
            self.dirty = previous_dirty;
            SocialStoreError::Unavailable {
                operation: format!("finalize sqlite social claim: {error}"),
            }
        })?;
        if updated.rows_affected() != 1 {
            self.records = previous_records;
            self.rate_windows = previous_rate_windows;
            self.dirty = previous_dirty;
            return Err(SocialStoreError::Conflict {
                record_id: claim_id.as_str().to_owned(),
            });
        }
        Ok(result)
    }

    async fn commit(mut self: Box<Self>) -> Result<(), SocialStoreError> {
        if !self.dirty {
            self.tx.commit().await.map_err(|error| SocialStoreError::Unavailable {
                operation: format!("commit empty sqlite social transaction: {error}"),
            })?;
            return Ok(());
        }
        let owner = self.owner.canonical_text().map_err(|_| SocialStoreError::Unavailable {
            operation: "owner peer key canonicalization".to_owned(),
        })?;
        for ((kind, _id), record) in &self.records {
            let persisted_rev: Option<i64> = sqlx::query_scalar(
                "SELECT rev FROM social_records WHERE owner_peer_key = ?1 AND record_kind = ?2 AND record_id = ?3",
            )
            .bind(&owner)
            .bind(kind)
            .bind(record.id())
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(|error| SocialStoreError::Unavailable {
                operation: format!("check sqlite social revision: {error}"),
            })?;
            if persisted_rev != self.base_revisions.get(&(kind.clone(), _id.clone())).copied() {
                return Err(SocialStoreError::Conflict {
                    record_id: record.id().to_owned(),
                });
            }
            let json = serde_json::to_string(record).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: record.id().to_owned(),
                    reason: error.to_string(),
                }
            })?;
            let revision = i64::try_from(record.revision()).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: record.id().to_owned(),
                    reason: error.to_string(),
                }
            })?;
            sqlx::query(
                r#"INSERT INTO social_records
                   (owner_peer_key, record_kind, record_id, rev, updated_at, deleted_at, v, record_json)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                   ON CONFLICT(owner_peer_key, record_kind, record_id) DO UPDATE SET
                   rev=excluded.rev, updated_at=excluded.updated_at,
                   deleted_at=excluded.deleted_at, v=excluded.v, record_json=excluded.record_json"#,
            )
            .bind(&owner)
            .bind(kind)
            .bind(record.id())
            .bind(revision)
            .bind(record.updated_at())
            .bind(record.deleted_at())
            .bind(record.version())
            .bind(json)
            .execute(&mut *self.tx)
            .await
            .map_err(|error| SocialStoreError::Unavailable {
                operation: format!("write sqlite social record: {error}"),
            })?;
        }
        for (peer, window) in &self.rate_windows {
            let persisted: Option<String> = sqlx::query_scalar(
                "SELECT attempts_json FROM social_rate_windows \
                 WHERE owner_peer_key = ?1 AND peer_key = ?2",
            )
            .bind(&owner)
            .bind(peer)
            .fetch_optional(&mut *self.tx)
            .await
            .map_err(|error| SocialStoreError::Unavailable {
                operation: format!("check sqlite social rate window: {error}"),
            })?;
            if persisted != self.base_rate_windows.get(peer).cloned() {
                return Err(SocialStoreError::Conflict {
                    record_id: peer.clone(),
                });
            }
            let json = serde_json::to_string(window).map_err(|error| {
                SocialStoreError::CorruptRecord {
                    record_id: peer.clone(),
                    reason: error.to_string(),
                }
            })?;
            sqlx::query(
                r#"INSERT INTO social_rate_windows (owner_peer_key, peer_key, attempts_json)
                   VALUES (?1, ?2, ?3)
                   ON CONFLICT(owner_peer_key, peer_key) DO UPDATE SET attempts_json=excluded.attempts_json"#,
            )
            .bind(&owner)
            .bind(peer)
            .bind(json)
            .execute(&mut *self.tx)
            .await
            .map_err(|error| SocialStoreError::Unavailable {
                operation: format!("write sqlite social rate window: {error}"),
            })?;
        }
        self.tx.commit().await.map_err(|error| SocialStoreError::Unavailable {
            operation: format!("commit sqlite social transaction: {error}"),
        })
    }

    async fn rollback(mut self: Box<Self>) {
        let _ = self.tx.rollback().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::PeerKey;
    use crate::social::{
        DecisionClaim, DeltaOperation, SocialDelta, SocialRecordKind, UnixMillis,
    };
    use serde_json::json;

    fn peer(seed: char) -> PeerKey {
        PeerKey::parse(&format!("ed25519-v1:{}", seed.to_string().repeat(64))).unwrap()
    }

    fn decision(id: &str, target: &str) -> Decision {
        Decision {
            delta: SocialDelta {
                operations: vec![DeltaOperation::Upsert {
                    record: SocialRecord::Unknown {
                        kind: "future.social.kind".to_owned(),
                        id: "opaque-1".to_owned(),
                        revision: 1,
                        updated_at: 1,
                        deleted_at: None,
                        v: 1,
                        value: json!({"future_field": {"kept": true}}),
                    },
                }],
                claim: Some(DecisionClaim {
                    id: RecordId::new(id).unwrap(),
                    target: target.to_owned(),
                    decision: "accept".to_owned(),
                    decided_at: UnixMillis::new(1).unwrap(),
                }),
                ..SocialDelta::default()
            },
            effects: Vec::new(),
        }
    }

    #[tokio::test]
    async fn conforms_to_the_shared_social_store_suite() {
        let pool = crate::testing::open_in_memory().await;
        let owner = peer('a');
        let store = SqliteSocialStore::new(pool, owner.clone()).unwrap();
        crate::testing::conformance::social::run(&store, owner).await;
    }

    #[tokio::test]
    async fn claims_are_first_wins_and_finalize_records_atomically() {
        let pool = crate::testing::open_in_memory().await;
        let store = SqliteSocialStore::new(pool.clone(), peer('a')).unwrap();
        let first_decision = decision("claim-1", "social/request/opaque-1");

        let mut first = store.begin().await.unwrap();
        assert!(matches!(
            first.claim_first_wins(&first_decision).await.unwrap(),
            DecisionClaimState::Pending { .. }
        ));
        first.commit().await.unwrap();

        let mut replay = store.begin().await.unwrap();
        assert!(matches!(
            replay.claim_first_wins(&first_decision).await.unwrap(),
            DecisionClaimState::Pending { .. }
        ));
        let competing = decision("claim-2", "social/request/opaque-1");
        assert!(matches!(
            replay.claim_first_wins(&competing).await,
            Err(SocialStoreError::ClaimConflict { .. })
        ));
        replay.rollback().await;

        let claim_id = first_decision.delta.claim.as_ref().unwrap().id.clone();
        let mut finalizer = store.begin().await.unwrap();
        let result = finalizer
            .apply_and_finalize(&claim_id, Vec::new())
            .await
            .unwrap();
        finalizer.commit().await.unwrap();
        assert_eq!(result.decision, first_decision);

        let mut verify = store.begin().await.unwrap();
        assert_eq!(
            verify.load_claim(&claim_id).await.unwrap(),
            Some(DecisionClaimState::Finalized { result })
        );
        verify.rollback().await;

        let stored = sqlx::query_as::<_, (String, String)>(
            "SELECT record_kind, record_json FROM social_records \
             WHERE owner_peer_key = ?1 AND record_id = 'opaque-1'",
        )
        .bind(peer('a').canonical_text().unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored.0, "future.social.kind");
        let decoded: SocialRecord = serde_json::from_str(&stored.1).unwrap();
        assert!(matches!(
            decoded,
            SocialRecord::Unknown { kind, value, .. }
                if kind == "future.social.kind" && value == json!({"future_field": {"kept": true}})
        ));
        let mut opaque_reload = store.begin().await.unwrap();
        opaque_reload
            .load(&SocialScope {
                local_peer: peer('a'),
                peers: Vec::new(),
                record_kinds: vec![SocialRecordKind::Unknown(
                    "future.social.kind".to_owned(),
                )],
                group_ids: Vec::new(),
            })
            .await
            .unwrap();
        opaque_reload.rollback().await;
    }

    #[tokio::test]
    async fn policy_loader_uses_the_caller_connection_and_fails_closed_on_corruption() {
        let pool = crate::testing::open_in_memory().await;
        let owner = peer('a');
        let mut conn = pool.acquire().await.unwrap();
        let default = load_policy_in_transaction(&mut conn, &owner).await.unwrap();
        assert_eq!(default, SocialPolicy::default());

        let owner_text = owner.canonical_text().unwrap();
        sqlx::query(
            r#"INSERT INTO social_records
               (owner_peer_key, record_kind, record_id, rev, updated_at, deleted_at, v, record_json)
               VALUES (?1, 'social_policy', 'corrupt', 0, 1, NULL, 1, '{')"#,
        )
        .bind(owner_text)
        .execute(&mut *conn)
        .await
        .unwrap();
        assert!(matches!(
            load_policy_in_transaction(&mut conn, &owner).await,
            Err(SocialStoreError::CorruptRecord { .. })
        ));
    }

    #[tokio::test]
    async fn claims_are_scoped_to_the_owner_peer() {
        let pool = crate::testing::open_in_memory().await;
        let first = SqliteSocialStore::new(pool.clone(), peer('a')).unwrap();
        let second = SqliteSocialStore::new(pool, peer('b')).unwrap();
        let first_decision = decision("claim-shared", "social/request/shared");
        let second_decision = decision("claim-shared", "social/request/shared");

        let mut first_tx = first.begin().await.unwrap();
        first_tx.claim_first_wins(&first_decision).await.unwrap();
        first_tx.commit().await.unwrap();
        let mut second_tx = second.begin().await.unwrap();
        second_tx.claim_first_wins(&second_decision).await.unwrap();
        second_tx.commit().await.unwrap();
    }
}

