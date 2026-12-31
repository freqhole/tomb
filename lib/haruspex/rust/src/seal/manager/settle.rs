//! commit application, sibling selection and revert-record retention (contracts 3.5 and 6.6).

use super::book::{IntentState, RejectedCommit, RevertRecord, ThreadUndo};
use super::items::Fate;
use super::types::{Ask, Effects, HeldItem, Notice};
use super::Seal;
use crate::seal::device::MergeRecord;
use crate::seal::error::SealError;
use crate::seal::model::{hex, unhex, Envelope, Opened};
use zeroize::Zeroizing;

const MAX_REJECTED_COMMITS: usize = 16;
const MAX_REJECTED_BYTES: usize = 2 * 1024 * 1024;

impl Seal {
    /// expires old revert material using only the injected clock.
    pub(super) fn settle(&mut self, now: u64, _effects: &mut Effects) {
        let retention = self.options.retention_epochs;
        let revert_ms = self.options.intents.revert_ms;
        for book in self.book.threads.values_mut() {
            let (expired, live): (Vec<_>, Vec<_>) = std::mem::take(&mut book.records)
                .into_iter()
                .partition(|record| record.created_at.saturating_add(revert_ms) <= now);
            book.records = live;
            book.expired_ids
                .extend(expired.into_iter().map(|record| record.parent_id));
            if book.records.len() > retention {
                let remove = book.records.len() - retention;
                let dropped: Vec<_> = book.records.drain(..remove).collect();
                book.expired_ids
                    .extend(dropped.into_iter().map(|record| record.parent_id));
            }
            if book.expired_ids.len() > MAX_REJECTED_COMMITS {
                let remove = book.expired_ids.len() - MAX_REJECTED_COMMITS;
                book.expired_ids.drain(..remove);
            }
            if let Some(current) = book.lineage.last().cloned() {
                book.lineage.retain(|state| {
                    state == &current
                        || book.records.iter().any(|record| &record.parent_id == state)
                });
            }
            while book.rejected.len() > MAX_REJECTED_COMMITS
                || book
                    .rejected
                    .iter()
                    .map(|rejected| rejected.item.payload.len())
                    .sum::<usize>()
                    > MAX_REJECTED_BYTES
            {
                if book.rejected.is_empty() {
                    break;
                }
                let dropped = book.rejected.remove(0);
                book.rejected_ids.retain(|state| state != &dropped.state_id);
            }
            if book.rejected_ids.len() > MAX_REJECTED_COMMITS {
                let remove = book.rejected_ids.len() - MAX_REJECTED_COMMITS;
                book.rejected_ids.drain(..remove);
            }
        }
        self.book
            .sent
            .retain(|sent| sent.at.saturating_add(revert_ms) > now);

        let waiting: std::collections::BTreeSet<String> = self
            .book
            .orphans
            .iter()
            .filter_map(|orphan| Envelope::from_bytes(&orphan.item.payload).ok())
            .map(|envelope| hex(&envelope.thread))
            .collect();
        for (id, book) in self.book.threads.iter_mut() {
            if !waiting.contains(id) {
                book.behind_since = None;
            }
        }
    }

    pub(super) fn apply_commit(
        &mut self,
        item: &HeldItem,
        envelope: &Envelope,
        allowed: &[crate::seal::model::DeviceRef],
        now: u64,
        effects: &mut Effects,
    ) -> Fate {
        let thread = hex(&envelope.thread);
        let Some(parent) = envelope.state_ids.first().map(|state| hex(state)) else {
            effects.errors.push(SealError::MalformedEnvelope);
            effects.taken.push(item.id.clone());
            return Fate::Taken;
        };
        let state_id = blake3::hash(&envelope.body).to_hex().to_string();

        if self.book.threads.get(&thread).is_some_and(|book| {
            book.rejected_ids.contains(&parent)
                || book
                    .rejected
                    .iter()
                    .any(|rejected| rejected.state_id == parent)
        }) {
            self.remember_rejected(&thread, item, &state_id, &parent);
            effects.taken.push(item.id.clone());
            return Fate::Taken;
        }

        let Some(parent_at) = self
            .book
            .threads
            .get(&thread)
            .and_then(|book| book.lineage.iter().position(|state| state == &parent))
        else {
            if self.book.threads[&thread].expired_ids.contains(&parent) {
                let peer = self.book.threads[&thread].peer.clone();
                self.resync(&thread, &peer, now, effects);
                effects.taken.push(item.id.clone());
                return Fate::Taken;
            }
            return Fate::Orphan(None);
        };
        let current_at = self
            .book
            .threads
            .get(&thread)
            .map_or(0, |book| book.lineage.len().saturating_sub(1));

        if parent_at < current_at {
            let existing = self.book.threads[&thread].lineage[parent_at + 1].clone();
            if state_id >= existing {
                self.remember_rejected(&thread, item, &state_id, &parent);
                effects.taken.push(item.id.clone());
                return Fate::Taken;
            }
            let snapshot = Zeroizing::new(self.device.export_state());
            let old_book = self.book.clone();
            if self
                .book
                .intents
                .iter()
                .any(|intent| intent.thread == thread && intent.state == IntentState::Staged)
            {
                if let Err(error) = self.device.clear_own(&envelope.thread) {
                    let _ = self.device.import_state(&snapshot);
                    self.book = old_book;
                    effects.errors.push(error);
                    return Fate::Held;
                }
                self.supersede_own(&thread, now, effects);
            }
            match self.revert_to(&thread, parent_at) {
                Ok(()) => {}
                Err(error) => {
                    let _ = self.device.import_state(&snapshot);
                    self.book = old_book;
                    effects.errors.push(error);
                    return Fate::Held;
                }
            }
            let reverted_state = Zeroizing::new(self.device.export_state());
            let reverted_book = self.book.clone();
            let errors_before = effects.errors.len();
            match self.open_commit_record(item, envelope, allowed, now, effects) {
                Fate::Taken => {
                    if effects.errors.len() > errors_before {
                        self.device
                            .import_state(&reverted_state)
                            .expect("restore reverted state");
                        self.book = reverted_book;
                        if let Some(book) = self.book.threads.get_mut(&thread) {
                            book.behind_since.get_or_insert(now);
                        }
                    }
                    Fate::Taken
                }
                Fate::Orphan(wait_for) => {
                    self.device
                        .import_state(&reverted_state)
                        .expect("restore reverted state");
                    self.book = reverted_book;
                    if let Some(book) = self.book.threads.get_mut(&thread) {
                        book.behind_since.get_or_insert(now);
                    }
                    Fate::Orphan(wait_for)
                }
                Fate::Held => {
                    self.device
                        .import_state(&reverted_state)
                        .expect("restore reverted state");
                    self.book = reverted_book;
                    if let Some(book) = self.book.threads.get_mut(&thread) {
                        book.behind_since.get_or_insert(now);
                    }
                    Fate::Held
                }
            }
        } else {
            if let Some(intent) = self
                .book
                .intents
                .iter()
                .find(|intent| {
                    intent.thread == thread
                        && intent.state == IntentState::Staged
                        && intent.built_on_epoch == self.device.epoch(&envelope.thread).unwrap_or(0)
                })
                .cloned()
            {
                if intent.hash < state_id {
                    self.remember_rejected(&thread, item, &state_id, &parent);
                    effects.taken.push(item.id.clone());
                    return Fate::Taken;
                }
                if let Err(error) = self.device.clear_own(&envelope.thread) {
                    effects.errors.push(error);
                    return Fate::Held;
                }
                self.supersede_own(&thread, now, effects);
            }
            self.open_commit_record(item, envelope, allowed, now, effects)
        }
    }

    fn open_commit_record(
        &mut self,
        item: &HeldItem,
        envelope: &Envelope,
        allowed: &[crate::seal::model::DeviceRef],
        now: u64,
        effects: &mut Effects,
    ) -> Fate {
        let thread = hex(&envelope.thread);
        let parent = envelope
            .state_ids
            .first()
            .map(|state| hex(state))
            .unwrap_or_default();
        let state_id = blake3::hash(&envelope.body).to_hex().to_string();
        let undo = self
            .book
            .threads
            .get(&thread)
            .map(ThreadUndo::capture)
            .ok_or(SealError::UnknownThread);
        let undo = match undo {
            Ok(undo) => undo,
            Err(error) => {
                effects.errors.push(error);
                return Fate::Taken;
            }
        };
        let before = Zeroizing::new(self.device.export_state());
        let opened = self.device.open_with_record(envelope, allowed, now);
        if opened.is_err() {
            self.device
                .import_state(&before)
                .expect("restore failed commit open");
        }
        match opened {
            Ok((Opened::Commit { thread: opened, .. }, record)) => {
                if let Some(record) = record {
                    self.remember_merge(&thread, &state_id, &parent, now, undo, record);
                }
                if let Some(book) = self.book.threads.get_mut(&hex(&opened)) {
                    if book.lineage.last() != Some(&state_id) {
                        book.lineage.push(state_id);
                    }
                    book.behind_since = None;
                }
                self.settle(now, &mut Effects::default());
                effects.taken.push(item.id.clone());
                Fate::Taken
            }
            Ok((Opened::Removed { thread: removed }, record)) => {
                if let Some(record) = record {
                    self.remember_merge(&thread, &state_id, &parent, now, undo, record);
                }
                if let Some(book) = self.book.threads.get_mut(&thread) {
                    book.archived = true;
                }
                self.drop_thread_work(&thread, effects);
                effects.emit.push(Notice::Removed {
                    thread: hex(&removed),
                });
                effects.taken.push(item.id.clone());
                Fate::Taken
            }
            Ok(_) => {
                let _ = self.device.import_state(&before);
                effects.errors.push(SealError::MalformedEnvelope);
                effects.taken.push(item.id.clone());
                Fate::Taken
            }
            Err(SealError::NotAllowed { device }) => Fate::Orphan(Some(device)),
            Err(SealError::Behind | SealError::UnknownThread) => Fate::Orphan(None),
            Err(error @ (SealError::UnknownSuite(_) | SealError::SuiteMismatch { .. })) => {
                effects.errors.push(error);
                Fate::Held
            }
            Err(SealError::AlreadyOpened | SealError::PastEpoch) => {
                effects.taken.push(item.id.clone());
                Fate::Taken
            }
            Err(error) => {
                let _ = self.device.import_state(&before);
                effects.errors.push(error);
                effects.taken.push(item.id.clone());
                Fate::Taken
            }
        }
    }

    pub(super) fn remember_merge(
        &mut self,
        thread: &str,
        state_id: &str,
        parent_id: &str,
        now: u64,
        undo: ThreadUndo,
        record: MergeRecord,
    ) {
        if let Some(book) = self.book.threads.get_mut(thread) {
            book.records.push(RevertRecord {
                state_id: state_id.to_string(),
                parent_id: parent_id.to_string(),
                created_at: now,
                undo,
                record,
            });
        }
        self.track_joined(thread, now);
        self.settle(now, &mut Effects::default());
    }

    /// D48: when each current member of `thread` was first seen in it; a device that left and
    /// came back is seen again from now, so it is never sent what was sealed before.
    pub(super) fn track_joined(&mut self, thread: &str, now: u64) {
        let Some(members) = unhex(thread).and_then(|id| self.device.members(&id).ok()) else {
            return;
        };
        if let Some(book) = self.book.threads.get_mut(thread) {
            book.joined
                .retain(|device, _| members.iter().any(|member| member.device == *device));
            book.readds
                .retain(|device, _| members.iter().any(|member| member.device == *device));
            for member in members {
                book.joined.entry(member.device).or_insert(now);
            }
        }
    }

    fn revert_to(&mut self, thread: &str, state_at: usize) -> Result<(), SealError> {
        let discarded = {
            let book = self
                .book
                .threads
                .get(thread)
                .ok_or(SealError::UnknownThread)?;
            book.lineage
                .get(state_at)
                .ok_or(SealError::MalformedEnvelope)?;
            book.lineage[state_at + 1..].to_vec()
        };
        let book = self
            .book
            .threads
            .get_mut(thread)
            .ok_or(SealError::UnknownThread)?;
        let (mut reverting, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut book.records)
            .into_iter()
            .partition(|record| discarded.contains(&record.state_id));
        book.records = kept;
        reverting.sort_by_key(|record| std::cmp::Reverse(record.record.to_epoch));
        for record in reverting {
            let undo = record.undo.clone();
            self.device.revert(record.record)?;
            if let Some(book) = self.book.threads.get_mut(thread) {
                undo.restore(book);
            }
        }
        let book = self
            .book
            .threads
            .get_mut(thread)
            .ok_or(SealError::UnknownThread)?;
        book.lineage.truncate(state_at + 1);
        book.rejected_ids.extend(discarded.iter().cloned());
        book.rejected_ids.sort();
        book.rejected_ids.dedup();
        Ok(())
    }

    fn remember_rejected(&mut self, thread: &str, item: &HeldItem, state_id: &str, parent: &str) {
        let Some(book) = self.book.threads.get_mut(thread) else {
            return;
        };
        if book
            .rejected
            .iter()
            .any(|rejected| rejected.state_id == state_id)
        {
            return;
        }
        book.rejected_ids.push(state_id.to_string());
        book.rejected_ids.sort();
        book.rejected_ids.dedup();
        book.rejected.push(RejectedCommit {
            state_id: state_id.to_string(),
            parent_id: parent.to_string(),
            item: item.clone(),
        });
    }

    pub(super) fn merge_intent(
        &mut self,
        intent_id: u64,
        now: u64,
        effects: &mut Effects,
    ) -> Result<(), SealError> {
        let at = self
            .book
            .intents
            .iter()
            .position(|intent| intent.id == intent_id)
            .ok_or(SealError::CommitFailed)?;
        let intent = self.book.intents.remove(at);
        let thread_id = unhex(&intent.thread).ok_or(SealError::MalformedEnvelope)?;
        let undo = ThreadUndo::capture(
            self.book
                .threads
                .get(&intent.thread)
                .ok_or(SealError::UnknownThread)?,
        );
        let parent = self
            .book
            .threads
            .get(&intent.thread)
            .and_then(|book| book.lineage.last())
            .cloned()
            .unwrap_or_default();
        match self.device.merge_own_with_record(&thread_id, now) {
            Ok((epoch, record)) => {
                self.remember_merge(&intent.thread, &intent.hash, &parent, now, undo, record);
                let readded = self.merged_own(
                    &intent.thread,
                    &intent.op,
                    intent.built_on_epoch,
                    &intent.hash,
                    epoch,
                    effects,
                );
                self.resend_to_readded(&intent.thread, &readded, now, effects);
                Ok(())
            }
            Err(error) => {
                self.intent_failed(intent, now, effects);
                Err(error)
            }
        }
    }

    pub(super) fn intent_item_received(
        &mut self,
        envelope: &Envelope,
        now: u64,
        effects: &mut Effects,
    ) {
        let thread = hex(&envelope.thread);
        let id = self.book.intents.iter().find_map(|intent| {
            (intent.thread == thread
                && intent.state == IntentState::Staged
                && envelope
                    .state_ids
                    .first()
                    .is_some_and(|state| hex(state) == intent.hash))
            .then_some(intent.id)
        });
        if let Some(id) = id {
            if let Err(error) = self.merge_intent(id, now, effects) {
                effects.errors.push(error);
            }
        }
    }

    pub(super) fn process_rejected_after_failure(
        &mut self,
        thread: &str,
        now: u64,
        effects: &mut Effects,
    ) {
        let current = self
            .book
            .threads
            .get(thread)
            .and_then(|book| book.lineage.last())
            .cloned();
        let Some(current) = current else { return };
        let mut retry = Vec::new();
        if let Some(book) = self.book.threads.get_mut(thread) {
            let (eligible, retained): (Vec<_>, Vec<_>) = std::mem::take(&mut book.rejected)
                .into_iter()
                .partition(|rejected| rejected.parent_id == current);
            book.rejected = retained;
            retry = eligible;
        }
        let allowed = self.allowed_refs(&self.book.allowed.clone());
        for rejected in retry {
            if let Some(book) = self.book.threads.get_mut(thread) {
                book.rejected_ids
                    .retain(|state| state != &rejected.state_id);
            }
            if let Ok(envelope) = Envelope::from_bytes(&rejected.item.payload) {
                let _ = self.apply_commit(&rejected.item, &envelope, &allowed, now, effects);
            }
        }
    }

    /// R5: forgets the thread and asks to be added to it again, the ask counted against `by`.
    pub(super) fn resync(&mut self, thread: &str, by: &str, now: u64, effects: &mut Effects) {
        let Some(id) = unhex(thread) else { return };
        if let Some(book) = self.book.threads.get_mut(thread) {
            book.archived = true;
            book.changes.clear();
            book.readd.clear();
            book.behind_since = None;
            book.rekey_since = None;
        }
        if let Err(error) = self.device.forget(&id) {
            effects.errors.push(error);
        }
        let (dropped, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut self.book.orphans)
            .into_iter()
            .partition(|orphan| {
                Envelope::from_bytes(&orphan.item.payload)
                    .is_ok_and(|envelope| envelope.thread == id)
            });
        self.book.orphans = kept;
        for orphan in dropped {
            effects.taken.push(orphan.item.id);
        }
        self.drop_thread_work(thread, effects);
        self.book.ask_resync(thread, by, now);
        effects.emit.push(Notice::ThreadState {
            thread: thread.to_string(),
            state: "resync".into(),
        });
        let bundle = self.bundle(now);
        effects
            .ask
            .retain(|ask| !matches!(ask, Ask::Publish { .. }));
        effects.ask.push(Ask::Publish { bundle });
    }

    pub(super) fn resync_behind(&mut self, now: u64, effects: &mut Effects) {
        let timeout = self.options.behind_timeout_ms;
        let mut due: std::collections::BTreeMap<String, String> = self
            .book
            .threads
            .iter()
            .filter(|(_, book)| {
                !book.archived
                    && book
                        .behind_since
                        .is_some_and(|since| since.saturating_add(timeout) <= now)
            })
            .map(|(id, book)| (id.clone(), book.peer.clone()))
            .collect();
        for orphan in &self.book.orphans {
            if orphan.seen_at.saturating_add(timeout) > now {
                continue;
            }
            let Ok(envelope) = Envelope::from_bytes(&orphan.item.payload) else {
                continue;
            };
            if self.device.epoch(&envelope.thread).is_none() {
                let thread = hex(&envelope.thread);
                let peer = self.thread_peer(&thread).unwrap_or_default().to_string();
                due.entry(thread).or_insert(peer);
            }
        }
        for (thread, by) in due {
            self.resync(&thread, &by, now, effects);
        }
    }
}
