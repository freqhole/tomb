//! sqlite-backed social record, rate-window, and claim adapter.

use std::collections::BTreeMap;

use async_trait::async_trait;
use sqlx::{SqlitePool, Transaction};

mod ordered;

use super::super::core::contract::{
    apply_tombstone, compare_exchange_opaque, ensure_supported, list_opaque, load_opaque,
    rate_windows_map, record_json, snapshot_from, upsert, upsert_loaded, DeltaOperation,
    OpaqueSocialRecord, RecordMap, SocialDelta, SocialScope, SocialSnapshot, SocialStore,
    SocialStoreError, SocialTransaction, STORED_DECISION_CLAIMS, STORED_RATE_WINDOWS,
};
use super::super::core::ordered::{OrderedEntry, OrderedPage};
use super::super::{
    Decision, DecisionClaimState, EffectReport, RecordId, SocialOwner, SocialPolicy, SocialRecord,
    SocialRecordKind, SocialServiceResult,
};
use crate::identity::PeerKey;
use crate::record::RecordLimits;
use serde_json::Value;
use sqlx::SqliteConnection;

pub struct SqliteSocialStore {
    pool: SqlitePool,
    owner: SocialOwner,
}

type SqliteSocialRecordRow = (
    String,
    String,
    i64,
    i64,
    Option<i64>,
    i64,
    String,
    String,
    Option<String>,
);

fn retryable_sqlite_busy(error: &sqlx::Error) -> bool {
    let Some(code) = error.as_database_error().and_then(|error| error.code()) else {
        return false;
    };
    let code = code.as_ref();
    matches!(code, "5" | "6" | "517" | "262")
        || code.starts_with("SQLITE_BUSY")
        || code.starts_with("SQLITE_LOCKED")
}

fn record_sql_error(error: sqlx::Error, record_id: &str, operation: &str) -> SocialStoreError {
    if retryable_sqlite_busy(&error) {
        SocialStoreError::Conflict {
            record_id: record_id.to_owned(),
        }
    } else {
        SocialStoreError::Unavailable {
            operation: format!("{operation}: {error}"),
        }
    }
}

fn decode_opaque_record_row(
    kind: String,
    id: String,
    revision: i64,
    updated_at: i64,
    deleted_at: Option<i64>,
    version: i64,
    json: &str,
) -> Result<SocialRecord, SocialStoreError> {
    let value =
        serde_json::from_str::<Value>(json).map_err(|error| SocialStoreError::CorruptRecord {
            record_id: id.clone(),
            reason: error.to_string(),
        })?;
    let is_wrapper = value.as_object().is_some_and(|object| {
        object.contains_key("record_kind")
            || object.get("kind").and_then(Value::as_str) == Some("unknown")
    });
    let payload = if is_wrapper {
        let object = value.as_object().expect("wrapper must be an object");
        if object.get("kind").and_then(Value::as_str) != Some("unknown") {
            return Err(SocialStoreError::CorruptRecord {
                record_id: id,
                reason: "opaque record wrapper has an invalid kind".to_owned(),
            });
        }
        let wrapper_kind = object
            .get("record_kind")
            .and_then(Value::as_str)
            .ok_or_else(|| SocialStoreError::CorruptRecord {
                record_id: id.clone(),
                reason: "opaque record wrapper has no record kind".to_owned(),
            })?;
        let wrapper_id = object.get("id").and_then(Value::as_str).ok_or_else(|| {
            SocialStoreError::CorruptRecord {
                record_id: id.clone(),
                reason: "opaque record wrapper has no id".to_owned(),
            }
        })?;
        let wrapper_revision = object
            .get("revision")
            .and_then(Value::as_i64)
            .ok_or_else(|| SocialStoreError::CorruptRecord {
                record_id: id.clone(),
                reason: "opaque record wrapper has no revision".to_owned(),
            })?;
        let wrapper_updated_at = object
            .get("updated_at")
            .and_then(Value::as_i64)
            .ok_or_else(|| SocialStoreError::CorruptRecord {
                record_id: id.clone(),
                reason: "opaque record wrapper has no update time".to_owned(),
            })?;
        let wrapper_deleted_at = match object.get("deleted_at") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_i64()
                    .ok_or_else(|| SocialStoreError::CorruptRecord {
                        record_id: id.clone(),
                        reason: "opaque record wrapper has an invalid deletion time".to_owned(),
                    })?,
            ),
        };
        let wrapper_version = object.get("v").and_then(Value::as_i64).ok_or_else(|| {
            SocialStoreError::CorruptRecord {
                record_id: id.clone(),
                reason: "opaque record wrapper has no version".to_owned(),
            }
        })?;
        if wrapper_kind != kind
            || wrapper_id != id
            || wrapper_revision != revision
            || wrapper_updated_at != updated_at
            || wrapper_deleted_at != deleted_at
            || wrapper_version != version
        {
            return Err(SocialStoreError::CorruptRecord {
                record_id: id,
                reason: "opaque record wrapper does not match its stored envelope columns"
                    .to_owned(),
            });
        }
        object
            .get("value")
            .cloned()
            .ok_or_else(|| SocialStoreError::CorruptRecord {
                record_id: wrapper_id.to_owned(),
                reason: "opaque record wrapper has no value".to_owned(),
            })?
    } else {
        value
    };
    let revision = u64::try_from(revision).map_err(|error| SocialStoreError::CorruptRecord {
        record_id: id.clone(),
        reason: error.to_string(),
    })?;
    let version = u32::try_from(version).map_err(|error| SocialStoreError::CorruptRecord {
        record_id: id.clone(),
        reason: error.to_string(),
    })?;
    let record_id =
        RecordId::new(id.clone()).map_err(|reason| SocialStoreError::CorruptRecord {
            record_id: id.clone(),
            reason: reason.to_owned(),
        })?;
    let record = OpaqueSocialRecord::new(
        kind, record_id, revision, updated_at, deleted_at, version, payload,
    )
    .map_err(|reason| SocialStoreError::CorruptRecord {
        record_id: id,
        reason: reason.to_owned(),
    })?;
    Ok(record.into_social_record())
}

fn record_clock(record: &SocialRecord) -> (&str, Option<&str>) {
    let envelope = match record {
        SocialRecord::FriendEdge(row) => return (&row.hlc, row.origin.as_deref()),
        SocialRecord::PendingRequest(row) => &row.envelope,
        SocialRecord::OutboundRequest(row) => &row.envelope,
        _ => return ("", None),
    };
    (&envelope.hlc, envelope.origin.as_deref())
}

fn decode_record_row(
    (kind, id, revision, updated_at, deleted_at, version, json, hlc, origin): SqliteSocialRecordRow,
) -> Result<SocialRecord, SocialStoreError> {
    let known_kind = !matches!(SocialRecordKind::parse(&kind), SocialRecordKind::Unknown(_));
    let record = if known_kind {
        serde_json::from_str::<SocialRecord>(&json).map_err(|error| {
            SocialStoreError::CorruptRecord {
                record_id: id.clone(),
                reason: error.to_string(),
            }
        })?
    } else {
        decode_opaque_record_row(
            kind.clone(),
            id.clone(),
            revision,
            updated_at,
            deleted_at,
            version,
            &json,
        )?
    };
    if record.kind().as_str() != kind
        || record.id() != id
        || i64::try_from(record.revision()).ok() != Some(revision)
        || record.updated_at() != updated_at
        || record.deleted_at() != deleted_at
        || i64::from(record.version()) != version
        || record_clock(&record) != (hlc.as_str(), origin.as_deref())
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
        "SELECT record_kind, record_id, rev, updated_at, deleted_at, v, record_json, hlc, origin \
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
    )?;
    Ok(snapshot.policy)
}

impl SqliteSocialStore {
    pub fn new(
        pool: SqlitePool,
        owner: crate::identity::PeerKey,
    ) -> Result<Self, SocialStoreError> {
        Self::with_owner(pool, SocialOwner::peer(owner))
    }

    pub fn with_owner(pool: SqlitePool, owner: SocialOwner) -> Result<Self, SocialStoreError> {
        owner
            .try_partition_key()
            .map_err(|error| SocialStoreError::InvalidScope {
                reason: error.to_string(),
            })?;
        Ok(Self { pool, owner })
    }
}

#[async_trait]
impl SocialStore for SqliteSocialStore {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
        let tx = self
            .pool
            .begin()
            .await
            .map_err(|error| SocialStoreError::Unavailable {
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
    owner: SocialOwner,
    tx: Transaction<'static, sqlx::Sqlite>,
    records: RecordMap,
    base_revisions: BTreeMap<(String, String), i64>,
    rate_windows: BTreeMap<String, super::super::RateWindow>,
    base_rate_windows: BTreeMap<String, String>,
    loaded: bool,
    dirty: bool,
}

impl SqliteSocialTransaction {
    fn owner_text(&self) -> Result<String, SocialStoreError> {
        self.owner
            .try_partition_key()
            .map_err(|error| SocialStoreError::InvalidScope {
                reason: error.to_string(),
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
        row.map(
            |(target, decision_name, decided_at, decision_json, state_json)| {
                let saved_decision: Decision =
                    serde_json::from_str(&decision_json).map_err(|error| {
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
                        reason: "stored decision claim does not match its indexed fields"
                            .to_owned(),
                    });
                }
                Ok(state)
            },
        )
        .transpose()
    }

    async fn load_state(&mut self) -> Result<(), SocialStoreError> {
        if self.loaded {
            return Ok(());
        }
        let owner = self.owner_text()?;
        let rows = sqlx::query_as::<_, SqliteSocialRecordRow>(
            "SELECT record_kind, record_id, rev, updated_at, deleted_at, v, record_json, hlc, origin \
             FROM social_records WHERE owner_peer_key = ?1",
        )
        .bind(&owner)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(|error| {
            record_sql_error(error, "owner transaction", "load sqlite social records")
        })?;
        for row in rows {
            let revision = row.2;
            let record = decode_record_row(row)?;
            self.base_revisions.insert(
                (record.kind().as_str().to_owned(), record.id().to_owned()),
                revision,
            );
            upsert_loaded(&mut self.records, record)?;
        }
        let windows = sqlx::query_as::<_, (String, String)>(
            "SELECT peer_key, attempts_json FROM social_rate_windows WHERE owner_peer_key = ?1",
        )
        .bind(&owner)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(|error| {
            record_sql_error(
                error,
                "owner transaction",
                "load sqlite social rate windows",
            )
        })?;
        for (peer, json) in windows {
            let window: super::super::RateWindow =
                serde_json::from_str(&json).map_err(|error| SocialStoreError::CorruptRecord {
                    record_id: peer.clone(),
                    reason: error.to_string(),
                })?;
            let canonical_peer =
                window
                    .peer
                    .canonical_text()
                    .map_err(|_| SocialStoreError::CorruptRecord {
                        record_id: peer.clone(),
                        reason: "invalid rate-window peer key".to_owned(),
                    })?;
            if canonical_peer != peer {
                return Err(SocialStoreError::CorruptRecord {
                    record_id: peer,
                    reason: "rate-window peer does not match its storage key".to_owned(),
                });
            }
            window
                .validate()
                .map_err(|reason| SocialStoreError::CorruptRecord {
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
        scope
            .validate()
            .map_err(|reason| SocialStoreError::InvalidScope {
                reason: reason.to_owned(),
            })?;
        if self
            .owner
            .peer_key()
            .is_some_and(|owner_peer| scope.local_peer != *owner_peer)
        {
            return Err(SocialStoreError::InvalidScope {
                reason: "scope local_peer does not match the peer store owner".to_owned(),
            });
        }
        self.load_state().await?;
        snapshot_from(
            scope.local_peer.clone(),
            &self.records,
            &self.rate_windows,
            scope,
        )
    }

    async fn load_opaque(
        &mut self,
        kind: &str,
        id: &RecordId,
        limits: RecordLimits,
    ) -> Result<Option<OpaqueSocialRecord>, SocialStoreError> {
        self.load_state().await?;
        load_opaque(&self.records, kind, id, limits)
    }

    async fn list_opaque(
        &mut self,
        kind: &str,
        limits: RecordLimits,
    ) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError> {
        self.load_state().await?;
        list_opaque(&self.records, kind, limits)
    }

    async fn compare_exchange_opaque(
        &mut self,
        kind: &str,
        id: &RecordId,
        expected_revision: Option<u64>,
        next: OpaqueSocialRecord,
        limits: RecordLimits,
    ) -> Result<(), SocialStoreError> {
        self.load_state().await?;
        compare_exchange_opaque(&mut self.records, kind, id, expected_revision, next, limits)?;
        self.dirty = true;
        Ok(())
    }

    async fn put_ordered(
        &mut self,
        kind: &str,
        stream: &str,
        entry: OrderedEntry,
    ) -> Result<bool, SocialStoreError> {
        let owner = self.owner_text()?;
        ordered::put(&mut self.tx, &owner, kind, stream, entry).await
    }

    async fn replace_ordered(
        &mut self,
        kind: &str,
        stream: &str,
        id: &str,
        value: serde_json::Value,
    ) -> Result<bool, SocialStoreError> {
        let owner = self.owner_text()?;
        ordered::replace(&mut self.tx, &owner, kind, stream, id, value).await
    }

    async fn page_ordered(
        &mut self,
        kind: &str,
        stream: &str,
        page: &OrderedPage,
    ) -> Result<Vec<OrderedEntry>, SocialStoreError> {
        let owner = self.owner_text()?;
        ordered::page(&mut self.tx, &owner, kind, stream, page).await
    }

    async fn stored_bytes(&mut self) -> Result<Option<BTreeMap<String, u64>>, SocialStoreError> {
        let owner = self.owner_text()?;
        let rows = sqlx::query_as::<_, (String, Option<i64>)>(
            "SELECT record_kind, SUM(length(CAST(record_json AS BLOB))) FROM social_records
               WHERE owner_peer_key = ?1 GROUP BY record_kind
             UNION ALL SELECT kind, SUM(length(CAST(value_json AS BLOB))) FROM social_ordered
               WHERE owner_peer_key = ?1 GROUP BY kind
             UNION ALL SELECT ?2, SUM(length(CAST(attempts_json AS BLOB))) FROM social_rate_windows
               WHERE owner_peer_key = ?1
             UNION ALL SELECT ?3, SUM(length(CAST(decision_json AS BLOB)) + length(CAST(state AS BLOB)))
               FROM social_claims WHERE owner_peer_key = ?1",
        )
        .bind(owner)
        .bind(STORED_RATE_WINDOWS)
        .bind(STORED_DECISION_CLAIMS)
        .fetch_all(&mut *self.tx)
        .await
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("measure sqlite social rows: {error}"),
        })?;
        let mut bytes = BTreeMap::new();
        for (kind, sum) in rows {
            if let Some(sum) = sum {
                *bytes.entry(kind).or_default() += sum.unsigned_abs();
            }
        }
        Ok(Some(bytes))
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
        let claim = decision
            .delta
            .claim
            .as_ref()
            .ok_or_else(|| SocialStoreError::Unavailable {
                operation: "claim_first_wins requires a decision claim".to_owned(),
            })?;
        if claim.target.is_empty() {
            return Err(SocialStoreError::Unavailable {
                operation: "claim target must not be empty".to_owned(),
            });
        }
        let owner = self.owner_text()?;
        let decision_json =
            serde_json::to_string(decision).map_err(|error| SocialStoreError::CorruptRecord {
                record_id: claim.id.as_str().to_owned(),
                reason: format!("cannot encode decision claim: {error}"),
            })?;
        let pending = DecisionClaimState::Pending {
            decision: decision.clone(),
        };
        let state_json =
            serde_json::to_string(&pending).map_err(|error| SocialStoreError::CorruptRecord {
                record_id: claim.id.as_str().to_owned(),
                reason: format!("cannot encode pending decision claim: {error}"),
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
    ) -> Result<super::super::SocialServiceResult, SocialStoreError> {
        let Some(state) = self.read_claim_state(claim_id).await? else {
            return Err(SocialStoreError::Unavailable {
                operation: format!("sqlite decision claim not found: {}", claim_id.as_str()),
            });
        };
        let decision = match state {
            DecisionClaimState::Finalized { result } => return Ok(result),
            DecisionClaimState::Pending { decision } => decision,
        };
        let claim =
            decision
                .delta
                .claim
                .as_ref()
                .ok_or_else(|| SocialStoreError::CorruptRecord {
                    record_id: claim_id.as_str().to_owned(),
                    reason: "pending decision has no claim".to_owned(),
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
        let state_json =
            serde_json::to_string(&state).map_err(|error| SocialStoreError::CorruptRecord {
                record_id: claim_id.as_str().to_owned(),
                reason: format!("cannot encode finalized decision claim: {error}"),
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
            return self
                .tx
                .commit()
                .await
                .map_err(|error| SocialStoreError::Unavailable {
                    operation: format!("commit empty sqlite social transaction: {error}"),
                });
        }
        let write_result = async {
            let owner = self.owner_text()?;
            for ((kind, record_id), record) in &self.records {
                // a record from a newer build is left exactly as stored.
                if ensure_supported(record).is_err() {
                    continue;
                }
                let persisted_rev: Option<i64> = sqlx::query_scalar(
                    "SELECT rev FROM social_records WHERE owner_peer_key = ?1 AND record_kind = ?2 AND record_id = ?3",
                )
                .bind(&owner)
                .bind(kind)
                .bind(record.id())
                .fetch_optional(&mut *self.tx)
                .await
                .map_err(|error| {
                    record_sql_error(error, record.id(), "check sqlite social revision")
                })?;
                if persisted_rev
                    != self
                        .base_revisions
                        .get(&(kind.clone(), record_id.clone()))
                        .copied()
                {
                    return Err(SocialStoreError::Conflict {
                        record_id: record.id().to_owned(),
                    });
                }
                let json = record_json(record)?;
                let revision = i64::try_from(record.revision()).map_err(|error| {
                    SocialStoreError::CorruptRecord {
                        record_id: record.id().to_owned(),
                        reason: error.to_string(),
                    }
                })?;
                let (hlc, origin) = record_clock(record);
                sqlx::query(
                    r#"INSERT INTO social_records
                       (owner_peer_key, record_kind, record_id, rev, updated_at, deleted_at, v, record_json, hlc, origin)
                       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                       ON CONFLICT(owner_peer_key, record_kind, record_id) DO UPDATE SET
                       rev=excluded.rev, updated_at=excluded.updated_at,
                       deleted_at=excluded.deleted_at, v=excluded.v, record_json=excluded.record_json,
                       hlc=excluded.hlc, origin=excluded.origin"#,
                )
                .bind(&owner)
                .bind(kind)
                .bind(record.id())
                .bind(revision)
                .bind(record.updated_at())
                .bind(record.deleted_at())
                .bind(record.version())
                .bind(json)
                .bind(hlc)
                .bind(origin)
                .execute(&mut *self.tx)
                .await
                .map_err(|error| {
                    record_sql_error(error, record.id(), "write sqlite social record")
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
                .map_err(|error| {
                    record_sql_error(error, peer, "check sqlite social rate window")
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
                .map_err(|error| {
                    record_sql_error(error, peer, "write sqlite social rate window")
                })?;
            }
            Ok::<(), SocialStoreError>(())
        }
        .await;
        if let Err(error) = write_result {
            return match self.rollback_checked().await {
                Ok(()) => Err(error),
                Err(rollback_error) => Err(rollback_error),
            };
        }
        self.tx
            .commit()
            .await
            .map_err(|error| SocialStoreError::Unavailable {
                operation: format!("commit sqlite social transaction: {error}"),
            })
    }

    async fn rollback(self: Box<Self>) {
        let _ = self.rollback_checked().await;
    }

    async fn rollback_checked(mut self: Box<Self>) -> Result<(), SocialStoreError> {
        self.tx
            .rollback()
            .await
            .map_err(|error| SocialStoreError::Unavailable {
                operation: format!("rollback sqlite social transaction: {error}"),
            })
    }
}

#[cfg(test)]
mod tests;
