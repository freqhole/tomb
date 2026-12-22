//! in-memory knock adapter for tests and ephemeral simulations.
//!
//! claims are serialized within this instance only; this adapter is not
//! durable and must not be used to protect effects across process restarts.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};

use uuid::Uuid;

use super::rules::{retry_seconds, unprocessed_inbound, DEFAULT_RETRY_SECONDS};
use super::{KnockDecision, KnockDirection, KnockRecord, KnockScope, KnockStatus};
use crate::error::StoreError;

mod store;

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
            if record.processed_by.as_deref().is_none_or(str::is_empty) {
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
