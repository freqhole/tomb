//! optimistic in-memory implementation of the non-claim social store port.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;

use super::super::core::contract::{
    apply_tombstone, compare_exchange_opaque, list_opaque, load_opaque, rate_windows_map,
    record_json, snapshot_from, upsert, DeltaOperation, OpaqueSocialRecord, RecordMap, SocialDelta,
    SocialScope, SocialSnapshot, SocialStore, SocialStoreError, SocialTransaction,
    STORED_DECISION_CLAIMS, STORED_RATE_WINDOWS,
};
use super::super::core::ordered::{
    check_entry, check_name, check_page, select_ordered_page, OrderedEntry, OrderedPage,
};
use super::super::{
    Decision, DecisionClaimState, EffectReport, RateWindow, RecordId, SocialOwner,
    SocialServiceResult,
};
use crate::record::RecordLimits;

#[derive(Clone)]
pub struct MemorySocialStore {
    owner: SocialOwner,
    inner: Arc<Mutex<MemoryState>>,
}

#[derive(Clone, Default)]
struct MemoryState {
    version: u64,
    records: RecordMap,
    rate_windows: BTreeMap<String, RateWindow>,
    claims: BTreeMap<String, DecisionClaimState>,
    claim_targets: BTreeMap<String, String>,
    ordered: Ordered,
}

/// (kind, stream) to the stream's entries by id.
type Ordered = BTreeMap<(String, String), BTreeMap<String, OrderedEntry>>;

impl MemorySocialStore {
    pub fn new(owner: crate::identity::PeerKey) -> Result<Self, SocialStoreError> {
        Self::with_owner(SocialOwner::peer(owner))
    }

    pub fn with_owner(owner: SocialOwner) -> Result<Self, SocialStoreError> {
        owner
            .try_partition_key()
            .map_err(|error| SocialStoreError::InvalidScope {
                reason: error.to_string(),
            })?;
        Ok(Self {
            owner,
            inner: Arc::new(Mutex::new(MemoryState::default())),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, MemoryState>, SocialStoreError> {
        self.inner
            .lock()
            .map_err(|_| SocialStoreError::Unavailable {
                operation: "memory store lock".to_owned(),
            })
    }
}

#[async_trait]
impl SocialStore for MemorySocialStore {
    async fn begin(&self) -> Result<Box<dyn SocialTransaction>, SocialStoreError> {
        let state = self.lock()?.clone();
        Ok(Box::new(MemoryTransaction {
            store: self.inner.clone(),
            owner: self.owner.clone(),
            base_version: state.version,
            records: state.records,
            rate_windows: state.rate_windows,
            claims: state.claims,
            claim_targets: state.claim_targets,
            ordered: state.ordered,
            dirty: false,
        }))
    }
}

struct MemoryTransaction {
    store: Arc<Mutex<MemoryState>>,
    owner: SocialOwner,
    base_version: u64,
    records: RecordMap,
    rate_windows: BTreeMap<String, RateWindow>,
    claims: BTreeMap<String, DecisionClaimState>,
    claim_targets: BTreeMap<String, String>,
    ordered: Ordered,
    dirty: bool,
}

#[async_trait]
impl SocialTransaction for MemoryTransaction {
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
        load_opaque(&self.records, kind, id, limits)
    }

    async fn list_opaque(
        &mut self,
        kind: &str,
        limits: RecordLimits,
    ) -> Result<Vec<OpaqueSocialRecord>, SocialStoreError> {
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
        check_name(kind)?;
        check_name(stream)?;
        check_entry(&entry)?;
        let entries = self
            .ordered
            .entry((kind.to_owned(), stream.to_owned()))
            .or_default();
        if entries.contains_key(&entry.id) {
            return Ok(false);
        }
        entries.insert(entry.id.clone(), entry);
        self.dirty = true;
        Ok(true)
    }

    async fn replace_ordered(
        &mut self,
        kind: &str,
        stream: &str,
        id: &str,
        value: serde_json::Value,
    ) -> Result<bool, SocialStoreError> {
        check_name(kind)?;
        check_name(stream)?;
        check_name(id)?;
        let Some(entry) = self
            .ordered
            .get_mut(&(kind.to_owned(), stream.to_owned()))
            .and_then(|entries| entries.get_mut(id))
        else {
            return Ok(false);
        };
        entry.value = value;
        self.dirty = true;
        Ok(true)
    }

    async fn page_ordered(
        &mut self,
        kind: &str,
        stream: &str,
        page: &OrderedPage,
    ) -> Result<Vec<OrderedEntry>, SocialStoreError> {
        check_name(kind)?;
        check_name(stream)?;
        check_page(page)?;
        Ok(self
            .ordered
            .get(&(kind.to_owned(), stream.to_owned()))
            .map(|entries| select_ordered_page(entries.values(), page))
            .unwrap_or_default())
    }

    /// counts the JSON text the SQLite adapter would persist for the same rows.
    async fn stored_bytes(&mut self) -> Result<Option<BTreeMap<String, u64>>, SocialStoreError> {
        let mut bytes = BTreeMap::<String, u64>::new();
        let mut add =
            |kind: &str, len: usize| *bytes.entry(kind.to_owned()).or_default() += len as u64;
        for ((kind, _), record) in &self.records {
            add(kind, record_json(record)?.len());
        }
        for ((kind, _), entries) in &self.ordered {
            for entry in entries.values() {
                add(kind, json_len(&entry.value)?);
            }
        }
        for window in self.rate_windows.values() {
            add(STORED_RATE_WINDOWS, json_len(window)?);
        }
        for state in self.claims.values() {
            let decision = match state {
                DecisionClaimState::Pending { decision } => decision,
                DecisionClaimState::Finalized { result } => &result.decision,
            };
            add(
                STORED_DECISION_CLAIMS,
                json_len(decision)? + json_len(state)?,
            );
        }
        Ok(Some(bytes))
    }

    async fn apply(&mut self, delta: SocialDelta) -> Result<(), SocialStoreError> {
        if delta.claim.is_some() {
            return Err(SocialStoreError::Unavailable {
                operation: "first-wins claim application is not implemented".to_owned(),
            });
        }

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

        let windows = rate_windows_map(delta.rate_windows)?;
        for (peer, window) in windows {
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
        Ok(self.claims.get(claim_id.as_str()).cloned())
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
        if let Some(state) = self.claims.get(claim.id.as_str()) {
            let saved = match state {
                DecisionClaimState::Pending { decision } => decision,
                DecisionClaimState::Finalized { result } => &result.decision,
            };
            if saved != decision {
                return Err(SocialStoreError::ClaimMismatch {
                    claim_id: claim.id.as_str().to_owned(),
                });
            }
            return Ok(state.clone());
        }
        if self.claim_targets.contains_key(&claim.target) {
            return Err(SocialStoreError::ClaimConflict {
                target: claim.target.clone(),
            });
        }
        self.claim_targets
            .insert(claim.target.clone(), claim.id.as_str().to_owned());
        let state = DecisionClaimState::Pending {
            decision: decision.clone(),
        };
        self.claims
            .insert(claim.id.as_str().to_owned(), state.clone());
        self.dirty = true;
        Ok(state)
    }

    async fn apply_and_finalize(
        &mut self,
        claim_id: &RecordId,
        effect_reports: Vec<EffectReport>,
    ) -> Result<SocialServiceResult, SocialStoreError> {
        let Some(state) = self.claims.get(claim_id.as_str()).cloned() else {
            return Err(SocialStoreError::Unavailable {
                operation: format!("memory decision claim not found: {}", claim_id.as_str()),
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
        let expected: Vec<_> = decision
            .effects
            .iter()
            .map(|effect| effect.id.as_str())
            .collect();
        let actual: Vec<_> = effect_reports
            .iter()
            .map(|report| match report {
                EffectReport::Executed(receipt) => receipt.effect_id.as_str(),
            })
            .collect();
        if expected != actual {
            return Err(SocialStoreError::Unavailable {
                operation: "effect reports do not match the saved decision".to_owned(),
            });
        }
        let mut delta = decision.delta.clone();
        delta.claim = None;
        self.apply(delta).await?;
        let result = SocialServiceResult {
            decision,
            effect_reports,
        };
        self.claims.insert(
            claim_id.as_str().to_owned(),
            DecisionClaimState::Finalized {
                result: result.clone(),
            },
        );
        self.dirty = true;
        Ok(result)
    }

    async fn commit(self: Box<Self>) -> Result<(), SocialStoreError> {
        if !self.dirty {
            return Ok(());
        }
        let mut state = self
            .store
            .lock()
            .map_err(|_| SocialStoreError::Unavailable {
                operation: "memory store lock".to_owned(),
            })?;
        if state.version != self.base_version {
            return Err(SocialStoreError::Conflict {
                record_id: "transaction".to_owned(),
            });
        }
        let next_version =
            state
                .version
                .checked_add(1)
                .ok_or_else(|| SocialStoreError::Unavailable {
                    operation: "memory store version exhausted".to_owned(),
                })?;
        state.records = self.records;
        state.rate_windows = self.rate_windows;
        state.claims = self.claims;
        state.claim_targets = self.claim_targets;
        state.ordered = self.ordered;
        state.version = next_version;
        Ok(())
    }

    async fn rollback(self: Box<Self>) {}
}

fn json_len(value: &impl serde::Serialize) -> Result<usize, SocialStoreError> {
    serde_json::to_string(value)
        .map(|json| json.len())
        .map_err(|error| SocialStoreError::Unavailable {
            operation: format!("measure memory social rows: {error}"),
        })
}

#[cfg(test)]
mod tests;
