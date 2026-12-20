//! in-memory knock adapter for tests and ephemeral simulations.
//!
//! claims are serialized within this instance only; this adapter is not
//! durable and must not be used to protect effects across process restarts.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use async_trait::async_trait;
use uuid::Uuid;

use super::rules::{
    retry_ready, retry_seconds, same_request, unprocessed_inbound, validate_claim,
    validate_interval, validate_merge, validate_outbound_decision, validate_rejection,
    DEFAULT_RETRY_SECONDS,
};
use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus, KnockStore};
use crate::error::StoreError;

enum Journal {
    Ready,
    Claimed {
        id: Uuid,
        decision: KnockDecision,
        started: bool,
    },
    Finalized(Option<Uuid>),
}

struct Entry {
    record: KnockRecord,
    deleted: bool,
    journal: Option<Journal>,
    sequence: u64,
}

#[derive(Default)]
struct State {
    entries: HashMap<Uuid, Entry>,
    next_sequence: u64,
}

impl State {
    fn get(&self, id: Uuid) -> Result<&Entry, StoreError> {
        self.entries
            .get(&id)
            .filter(|entry| !entry.deleted)
            .ok_or(StoreError::NotFound)
    }

    fn get_mut(&mut self, id: Uuid) -> Result<&mut Entry, StoreError> {
        self.entries
            .get_mut(&id)
            .filter(|entry| !entry.deleted)
            .ok_or(StoreError::NotFound)
    }

    fn pending_exists(&self, node_id: &str, scope: &KnockScope) -> bool {
        self.entries.values().any(|entry| {
            !entry.deleted
                && entry.record.node_id == node_id
                && &entry.record.scope == scope
                && entry.record.status == KnockStatus::Pending
        })
    }

    fn latest_denial(&self, node_id: &str, scope: &KnockScope) -> Result<Option<i64>, StoreError> {
        let mut latest: Option<i64> = None;
        for entry in self.entries.values().filter(|entry| {
            !entry.deleted
                && entry.record.node_id == node_id
                && &entry.record.scope == scope
                && entry.record.status == KnockStatus::Denied
        }) {
            let record = &entry.record;
            let at = record
                .processed_at
                .filter(|at| *at >= 0)
                .ok_or_else(|| StoreError::Conflict("invalid denied knock history".to_string()))?;
            if record.processed_by.as_deref().map_or(true, str::is_empty) {
                return Err(StoreError::Conflict(
                    "invalid denied knock history".to_string(),
                ));
            }
            latest = Some(latest.map_or(at, |previous| previous.max(at)));
        }
        Ok(latest)
    }

    fn insert(&mut self, record: KnockRecord) {
        let journal = (record.direction == KnockDirection::Inbound).then_some(Journal::Ready);
        let sequence = self.next_sequence;
        self.next_sequence = self.next_sequence.saturating_add(1);
        self.entries.insert(
            record.id,
            Entry {
                record,
                deleted: false,
                journal,
                sequence,
            },
        );
    }
}

fn ready(entry: &Entry) -> Result<(), StoreError> {
    if !unprocessed_inbound(
        entry.record.direction.as_str(),
        entry.record.status.as_str(),
        entry.record.processed_at,
        entry.record.processed_by.as_deref(),
    ) || !matches!(entry.journal, Some(Journal::Ready))
    {
        return Err(StoreError::KnockDecisionUnavailable);
    }
    Ok(())
}

fn apply_decision(record: &mut KnockRecord, decision: KnockDecision) {
    record.status = decision.outcome;
    record.processed_at = Some(decision.at);
    record.processed_by = Some(decision.by_node_id.clone());
    record.decisions.push(decision);
}

/// an ephemeral, instance-local implementation of `KnockStore`.
pub struct MemoryKnockStore {
    state: Mutex<State>,
    retry_after_seconds: i64,
}

impl Default for MemoryKnockStore {
    fn default() -> Self {
        Self::new()
    }
}

impl MemoryKnockStore {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State::default()),
            retry_after_seconds: DEFAULT_RETRY_SECONDS,
        }
    }

    pub fn with_retry_after_hours(mut self, hours: u32) -> Result<Self, StoreError> {
        self.retry_after_seconds = retry_seconds(hours)?;
        Ok(self)
    }

    fn lock(&self) -> Result<MutexGuard<'_, State>, StoreError> {
        self.state
            .lock()
            .map_err(|_| StoreError::Conflict("knock memory store is unavailable".to_string()))
    }
}

#[async_trait]
impl KnockStore for MemoryKnockStore {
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
        validate_interval(retry_after_seconds)?;
        let mut state = self.lock()?;
        if let Some(entry) = state.entries.get(&id) {
            if entry.deleted {
                return Err(StoreError::DeletedKnockId);
            }
            if same_request(&entry.record, node_id, direction, &scope) {
                return Ok(entry.record.clone());
            }
            return Err(StoreError::Conflict(
                "knock id is already used for a different request".to_string(),
            ));
        }
        if state.pending_exists(node_id, &scope) {
            return Err(StoreError::Conflict(
                "an active knock already exists for node + this scope".to_string(),
            ));
        }
        if let Some(at) = state.latest_denial(node_id, &scope)? {
            if !retry_ready(created_at, at, retry_after_seconds) {
                return Err(StoreError::Conflict("knock retry is too early".to_string()));
            }
        }
        let record = KnockRecord {
            id,
            node_id: node_id.to_string(),
            direction,
            scope,
            message,
            status: KnockStatus::Pending,
            created_at,
            processed_at: None,
            processed_by: None,
            decisions: Vec::new(),
            metadata,
        };
        state.insert(record.clone());
        Ok(record)
    }

    async fn merge_knock(&self, record: KnockRecord) -> Result<bool, StoreError> {
        validate_merge(&record)?;
        let mut state = self.lock()?;
        if let Some(entry) = state.entries.get(&record.id) {
            if entry.deleted {
                return Err(StoreError::DeletedKnockId);
            }
            if same_request(
                &entry.record,
                &record.node_id,
                record.direction,
                &record.scope,
            ) {
                return Ok(false);
            }
            return Err(StoreError::Conflict(
                "knock id is already used for a different request".to_string(),
            ));
        }
        if state.pending_exists(&record.node_id, &record.scope) {
            return Ok(false);
        }
        if let Some(at) = state.latest_denial(&record.node_id, &record.scope)? {
            let now = time::OffsetDateTime::now_utc().unix_timestamp();
            if !retry_ready(now, at, self.retry_after_seconds) {
                return Err(StoreError::Conflict("knock retry is too early".to_string()));
            }
        }
        state.insert(record);
        Ok(true)
    }

    async fn claim_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<Option<Uuid>, StoreError> {
        validate_claim(&decision)?;
        let mut state = self.lock()?;
        let entry = state.get_mut(id)?;
        if entry.record.direction != KnockDirection::Inbound {
            return Err(StoreError::Conflict(
                "only inbound knocks can be claimed".to_string(),
            ));
        }
        if entry.record.status != KnockStatus::Pending {
            return Ok(None);
        }
        ready(entry)?;
        let claim_id = Uuid::new_v4();
        entry.journal = Some(Journal::Claimed {
            id: claim_id,
            decision,
            started: false,
        });
        Ok(Some(claim_id))
    }

    async fn start_accept_effect(&self, id: Uuid, claim_id: Uuid) -> Result<bool, StoreError> {
        let mut state = self.lock()?;
        let entry = state.get_mut(id)?;
        match entry.journal.as_mut() {
            Some(Journal::Claimed { id, started, .. }) if *id == claim_id && !*started => {
                *started = true;
                Ok(true)
            }
            None => Err(StoreError::KnockDecisionUnavailable),
            _ => Ok(false),
        }
    }

    async fn complete_decision(
        &self,
        id: Uuid,
        claim_id: Uuid,
        granted_role: Option<String>,
    ) -> Result<KnockRecord, StoreError> {
        let mut state = self.lock()?;
        let entry = state.get_mut(id)?;
        let claim = match &entry.journal {
            Some(Journal::Claimed { id, decision, .. }) if *id == claim_id => decision.clone(),
            Some(Journal::Finalized(Some(id))) if *id == claim_id => {
                return Err(StoreError::Conflict(
                    "decision claim is not ready to finalize".to_string(),
                ));
            }
            _ => {
                return Err(StoreError::Conflict(
                    "decision claim does not match the outstanding claim".to_string(),
                ));
            }
        };
        if !matches!(entry.journal, Some(Journal::Claimed { started: true, .. }))
            || entry.record.status != KnockStatus::Pending
        {
            return Err(StoreError::Conflict(
                "decision claim is not ready to finalize".to_string(),
            ));
        }
        if entry.record.processed_at.is_some() || entry.record.processed_by.is_some() {
            return Err(StoreError::KnockDecisionUnavailable);
        }
        apply_decision(
            &mut entry.record,
            KnockDecision {
                granted_role,
                ..claim
            },
        );
        entry.journal = Some(Journal::Finalized(Some(claim_id)));
        Ok(entry.record.clone())
    }

    async fn reject_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<Option<KnockRecord>, StoreError> {
        validate_rejection(&decision)?;
        let mut state = self.lock()?;
        let entry = state.get_mut(id)?;
        if entry.record.direction != KnockDirection::Inbound {
            return Err(StoreError::Conflict(
                "only inbound knocks can be rejected".to_string(),
            ));
        }
        if entry.record.status != KnockStatus::Pending {
            return Ok(None);
        }
        ready(entry)?;
        apply_decision(&mut entry.record, decision);
        entry.journal = Some(Journal::Finalized(None));
        Ok(Some(entry.record.clone()))
    }

    async fn get_knock(&self, id: Uuid) -> Result<Option<KnockRecord>, StoreError> {
        let state = self.lock()?;
        Ok(state.get(id).ok().map(|entry| entry.record.clone()))
    }

    async fn list_pending(&self) -> Result<Vec<KnockRecord>, StoreError> {
        let state = self.lock()?;
        let mut entries: Vec<_> = state
            .entries
            .values()
            .filter(|entry| !entry.deleted && entry.record.status == KnockStatus::Pending)
            .collect();
        entries.sort_by_key(|entry| (entry.record.created_at, entry.sequence));
        Ok(entries
            .into_iter()
            .map(|entry| entry.record.clone())
            .collect())
    }

    async fn list_all(&self) -> Result<Vec<KnockRecord>, StoreError> {
        let state = self.lock()?;
        let mut entries: Vec<_> = state
            .entries
            .values()
            .filter(|entry| !entry.deleted)
            .collect();
        entries.sort_by_key(|entry| (std::cmp::Reverse(entry.record.created_at), entry.sequence));
        Ok(entries
            .into_iter()
            .map(|entry| entry.record.clone())
            .collect())
    }

    async fn find_by_node_id(&self, node_id: &str) -> Result<Option<KnockRecord>, StoreError> {
        let state = self.lock()?;
        Ok(state
            .entries
            .values()
            .filter(|entry| !entry.deleted && entry.record.node_id == node_id)
            .max_by_key(|entry| (entry.record.created_at, std::cmp::Reverse(entry.sequence)))
            .map(|entry| entry.record.clone()))
    }

    async fn record_decision(
        &self,
        id: Uuid,
        decision: KnockDecision,
    ) -> Result<KnockRecord, StoreError> {
        let mut state = self.lock()?;
        let entry = state.get_mut(id)?;
        if entry.record.direction == KnockDirection::Inbound {
            if entry.record.status == KnockStatus::Pending {
                ready(entry)?;
            }
            return Err(StoreError::Conflict(
                "inbound decisions require guarded acceptance or rejection".to_string(),
            ));
        }
        validate_outbound_decision(
            entry.record.status.as_str(),
            entry.record.processed_at,
            entry.record.processed_by.as_deref(),
            &decision,
        )?;
        apply_decision(&mut entry.record, decision);
        Ok(entry.record.clone())
    }

    async fn delete_knock(&self, id: Uuid) -> Result<(), StoreError> {
        let mut state = self.lock()?;
        let entry = state.get_mut(id)?;
        if entry.record.direction == KnockDirection::Inbound {
            if matches!(entry.journal, Some(Journal::Claimed { .. })) {
                return Err(StoreError::KnockDecisionUnavailable);
            }
            if entry.record.status == KnockStatus::Pending {
                ready(entry)?;
                entry.journal = Some(Journal::Finalized(None));
            }
        }
        entry.deleted = true;
        Ok(())
    }
}
