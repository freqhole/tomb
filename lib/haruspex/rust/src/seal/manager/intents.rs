//! R4: every handshake this device originates is an intent (D6). it is staged in the library
//! (not merged), persisted with the state, and put to the other members; the first successful ack
//! or an item built on the commit merges it and releases its welcomes. a put that fails, or is
//! refused as rate limited, is put again with backoff; one refused for any other reason is given
//! up, and an intent whose every put was given up fails (`commit_failed`).
//!
//! assumption (CHAT): pending CHAT-ORDER (HP-1): the whole intent life cycle of R4.

use super::book::{Gated, Intent, IntentOut, IntentState, Op, StoredTicket, ThreadUndo};
use super::types::{
    AckResult, DeviceKey, Effects, Gate, IntentPolicy, Notice, OutId, DAY_MS, DEFAULT_TTL_MS,
};
use super::Seal;
use crate::seal::error::SealError;
use crate::seal::model::{unhex, DeviceRef, Envelope, Ticket};

impl Seal {
    /// a commit in flight in the thread (one at a time, R4): staged or waiting to be rebuilt.
    /// assumption (CHAT): a thread behind (items waiting for a missed commit) commits nothing
    /// either: a commit built on the stale epoch could only lose, or fork (R3, R5).
    pub(super) fn busy(&self, thread: &str) -> bool {
        self.book
            .threads
            .get(thread)
            .is_some_and(|book| book.behind_since.is_some())
            || self
                .book
                .intents
                .iter()
                .any(|intent| intent.thread == thread)
    }

    /// builds and stages one commit: `adds` from their tickets, `removes` by their leaves. the
    /// removed devices get the commit too (they learn they were removed), except a device added
    /// back in the same commit (R5), which gets the welcome. a commit nobody else must see (a
    /// new thread, a member alone) is merged at once.
    pub(super) fn commit(
        &mut self,
        thread: &str,
        op: Op,
        adds: Vec<(DeviceRef, StoredTicket)>,
        removes: Vec<DeviceRef>,
        now: u64,
        effects: &mut Effects,
    ) -> bool {
        let Some(id) = unhex(thread) else {
            return false;
        };
        let (Ok(members), Some(epoch)) = (self.device.members(&id), self.device.epoch(&id)) else {
            return false;
        };
        let tickets: Vec<Ticket> = adds
            .iter()
            .map(|(_, stored)| Ticket::new(&stored.suite, stored.bytes.clone()))
            .collect();
        let allowed = self.known_allowed();
        let mut staged = match self
            .device
            .stage_commit(&id, &tickets, &removes, &allowed, now)
        {
            Ok(staged) => staged,
            Err(error) => {
                effects.errors.push(error);
                return false;
            }
        };
        for (device, stored) in &adds {
            self.consume_ticket(&device.device, stored);
        }
        let new: Vec<DeviceRef> = adds.into_iter().map(|(device, _)| device).collect();
        let recipients: Vec<DeviceRef> = members
            .into_iter()
            .filter(|member| {
                *member != self.me && !new.contains(member) && allowed.contains(member)
            })
            .collect();
        let hash = blake3::hash(&staged.commit.body).to_hex().to_string();
        let parent = self
            .book
            .threads
            .get(thread)
            .and_then(|book| book.lineage.last())
            .and_then(|state| unhex(state))
            .and_then(|state| state.try_into().ok());
        if let Some(parent) = parent {
            staged.commit.state_ids = vec![parent];
        }
        let attempts = self
            .book
            .threads
            .get_mut(thread)
            .map(|book| std::mem::take(&mut book.attempts))
            .unwrap_or(0);
        if recipients.is_empty() {
            let undo = ThreadUndo::capture(
                self.book
                    .threads
                    .get(thread)
                    .expect("commit thread was checked"),
            );
            match self.device.merge_own_with_record(&id, now) {
                Ok((merged, record)) => {
                    let parent = self
                        .book
                        .threads
                        .get(thread)
                        .and_then(|book| book.lineage.last())
                        .cloned()
                        .unwrap_or_default();
                    self.remember_merge(thread, &hash, &parent, now, undo, record);
                    let readded = self.merged_own(thread, &op, epoch, &hash, merged, effects);
                    if let Some(mut welcome) = staged.welcome {
                        welcome.state_ids = self.welcome_lineage(thread, &hash);
                        self.welcome(effects, &welcome, &new, Vec::new());
                    }
                    self.resend_to_readded(thread, &readded, now, effects);
                }
                Err(error) => {
                    effects.errors.push(error);
                    return false;
                }
            }
            return true;
        }
        let welcome_ids = self.welcome_lineage(thread, &hash);
        if let Some(welcome) = staged.welcome.as_mut() {
            welcome.state_ids = welcome_ids;
        }
        if staged.commit.state_ids.len() != 1 {
            effects.errors.push(SealError::MalformedEnvelope);
            let _ = self.device.clear_own(&id);
            return false;
        }
        let outs = self.put_to(effects, &staged.commit, &recipients, DEFAULT_TTL_MS);
        if let Some(welcome) = &staged.welcome {
            self.welcome(effects, welcome, &new, outs.clone());
        }
        let intent_id = self.book.next_intent;
        self.book.next_intent += 1;
        self.book.intents.push(Intent {
            id: intent_id,
            thread: thread.to_string(),
            op,
            built_on_epoch: epoch,
            state: IntentState::Staged,
            attempts,
            next_try_at: 0,
            hash,
            commit: staged.commit.to_bytes(),
            suite: staged.commit.suite.clone(),
            outs: outs
                .iter()
                .zip(&recipients)
                .map(|(out, target)| IntentOut {
                    out: *out,
                    target: target.device.clone(),
                    tries: 0,
                    retry_at: None,
                    done: false,
                    given_up: false,
                })
                .collect(),
        });
        true
    }

    /// after this device's own commit was merged: remember it (R3 forks), and finish its op.
    /// returns the devices it added again (R5), whose retained messages go out after the welcome.
    pub(super) fn merged_own(
        &mut self,
        thread: &str,
        op: &Op,
        _built_on: u64,
        hash: &str,
        epoch: u64,
        effects: &mut Effects,
    ) -> Vec<DeviceKey> {
        let keep = self.options.retention_epochs.saturating_add(1);
        let mut readded = Vec::new();
        if let Some(book) = self.book.threads.get_mut(thread) {
            let lineage = &mut book.lineage;
            if let Some(state_id) = unhex(hash) {
                lineage.push(crate::seal::model::hex(&state_id));
                if lineage.len() > keep {
                    lineage.drain(..lineage.len() - keep);
                }
            }
            if let Op::Readd { device } = op {
                book.readd.remove(device);
                readded.push(device.clone());
            }

            if let Op::Change { adds, .. } = op {
                for device in adds {
                    if book.readd.remove(device).is_some() {
                        readded.push(device.clone());
                    }
                }
            }
        }
        if *op == Op::SelfUpdate {
            effects.emit.push(Notice::Rotated {
                thread: thread.to_string(),
                epoch,
            });
        }
        readded
    }

    /// R5 with R8: each device added again gets the thread's retained messages, sealed again.
    /// D48: the re-add is counted for the device's daily limit.
    pub(super) fn resend_to_readded(
        &mut self,
        thread: &str,
        devices: &[DeviceKey],
        now: u64,
        effects: &mut Effects,
    ) {
        for device in devices {
            if let Some(book) = self.book.threads.get_mut(thread) {
                let times = book.readds.entry(device.clone()).or_default();
                times.retain(|at| at.saturating_add(DAY_MS) > now);
                times.push(now);
            }
            self.resend_to(thread, device, effects);
        }
    }

    fn welcome_lineage(&self, thread: &str, commit_id: &str) -> Vec<[u8; 32]> {
        let mut lineage: Vec<[u8; 32]> = self
            .book
            .threads
            .get(thread)
            .into_iter()
            .flat_map(|book| book.lineage.iter())
            .filter_map(|state| unhex(state)?.try_into().ok())
            .collect();
        let next: Option<[u8; 32]> = unhex(commit_id).and_then(|bytes| bytes.try_into().ok());
        if let Some(state_id) = next.filter(|state_id| lineage.last() != Some(state_id)) {
            lineage.push(state_id);
        }
        let from = lineage.len().saturating_sub(3);
        lineage.drain(..from);
        lineage
    }

    pub(super) fn intent_acked(
        &mut self,
        out: OutId,
        result: &AckResult,
        now: u64,
        effects: &mut Effects,
    ) {
        let policy = self.options.intents.clone();
        let Some(at) = self
            .book
            .intents
            .iter()
            .position(|intent| intent.outs.iter().any(|o| o.out == out))
        else {
            return;
        };
        if self.book.intents[at].state != IntentState::Staged {
            return;
        }
        match result {
            AckResult::Stored | AckResult::Duplicate | AckResult::Delivered => {
                let intent_id = self.book.intents[at].id;
                if let Err(error) = self.merge_intent(intent_id, now, effects) {
                    effects.errors.push(error);
                }
                return;
            }
            AckResult::Failed => {
                let Some(put) = self.book.intents[at].outs.iter_mut().find(|o| o.out == out) else {
                    return;
                };
                retry_or_give_up(put, &policy, now);
            }
            AckResult::Refused { reason } if reason == "rate_limited" => {
                let Some(put) = self.book.intents[at].outs.iter_mut().find(|o| o.out == out) else {
                    return;
                };
                retry_or_give_up(put, &policy, now)
            }
            AckResult::Refused { .. } => {
                let Some(put) = self.book.intents[at].outs.iter_mut().find(|o| o.out == out) else {
                    return;
                };
                put.given_up = true;
                put.retry_at = None;
            }
        }
        if self.book.intents[at].state == IntentState::Staged
            && self.book.intents[at].outs.iter().all(|o| o.given_up)
        {
            let intent = self.book.intents.remove(at);
            self.intent_failed(intent, now, effects);
        }
    }

    /// drops a commit that cannot go through: its pending state, its gated welcomes, and says so.
    pub(super) fn intent_failed(&mut self, intent: Intent, now: u64, effects: &mut Effects) {
        let thread = intent.thread.clone();
        if let Some(id) = unhex(&intent.thread) {
            if intent.state != IntentState::Superseded {
                if let Err(error) = self.device.clear_own(&id) {
                    effects.errors.push(error);
                }
            }
        }
        self.drop_gated(&intent);
        let update_every = self.options.rotation.update_every_ms;
        if let Some(book) = self.book.threads.get_mut(&intent.thread) {
            match intent.op {
                Op::SelfUpdate => book.rotate_after = now + update_every,
                _ => book.stalled = true,
            }
        }
        effects.errors.push(SealError::CommitFailed);
        self.process_rejected_after_failure(&thread, now, effects);
    }

    /// a commit of another member won the epoch this device's commit was built on: the pending
    /// commit is already gone (merging theirs dropped it); rebuild after backoff, at most
    /// `max_retries` times. a self-update has one retry, then waits for its next interval (R2).
    pub(super) fn supersede_own(&mut self, thread: &str, now: u64, effects: &mut Effects) {
        let Some(at) = self.book.intents.iter().position(|intent| {
            intent.thread == thread && matches!(intent.state, IntentState::Staged)
        }) else {
            return;
        };
        let policy = self.options.intents.clone();
        let mut intent = self.book.intents.remove(at);
        self.drop_gated(&intent);
        intent.state = IntentState::Superseded;
        intent.attempts += 1;
        let limit = match intent.op {
            Op::SelfUpdate => 1,
            _ => policy.max_retries,
        };
        if intent.attempts > limit {
            if intent.op == Op::SelfUpdate {
                // not an error: rotation is never urgent
                let update_every = self.options.rotation.update_every_ms;
                if let Some(book) = self.book.threads.get_mut(thread) {
                    book.rotate_after = now + update_every;
                }
                return;
            }
            return self.intent_failed(intent, now, effects);
        }
        intent.next_try_at = now + policy.backoff(intent.attempts);
        for put in &mut intent.outs {
            put.retry_at = None;
        }
        self.book.intents.push(intent);
    }

    /// puts again what failed, once its backoff passed; forgets merged intents with nothing left
    /// to retry.
    pub(super) fn resend_due(&mut self, now: u64, effects: &mut Effects) {
        let mut intents = std::mem::take(&mut self.book.intents);
        for intent in &mut intents {
            if intent.state == IntentState::Superseded {
                continue;
            }
            let Ok(envelope) = Envelope::from_bytes(&intent.commit) else {
                continue;
            };
            for put in &mut intent.outs {
                if put.retry_at.is_none_or(|at| at > now) {
                    continue;
                }
                if !self.target_allowed(&put.target) {
                    put.retry_at = None;
                    put.given_up = true;
                    continue;
                }
                let item = self.out_item(&envelope, &put.target, DEFAULT_TTL_MS, Gate::None);
                for gated in &mut self.book.gated {
                    if gated.commits.contains(&put.out) {
                        gated.commits.push(item.out);
                    }
                }
                put.out = item.out;
                put.retry_at = None;
                effects.put.push(item);
            }
        }
        intents.retain(|intent| {
            intent.state == IntentState::Superseded
                || intent.outs.iter().any(|put| !put.done && !put.given_up)
        });
        let (failed, retained): (Vec<_>, Vec<_>) = intents.into_iter().partition(|intent| {
            intent.state == IntentState::Staged && intent.outs.iter().all(|put| put.given_up)
        });
        self.book.intents = retained;
        for intent in failed {
            self.intent_failed(intent, now, effects);
        }
    }

    fn drop_gated(&mut self, intent: &Intent) {
        let outs: Vec<OutId> = intent.outs.iter().map(|put| put.out).collect();
        self.book
            .gated
            .retain(|gated: &Gated| !gated.commits.iter().any(|out| outs.contains(out)));
    }

    /// forgets everything in flight for a thread this device lost (R5) or left.
    pub(super) fn drop_thread_work(&mut self, thread: &str, _effects: &mut Effects) {
        let (dropped, kept): (Vec<Intent>, Vec<Intent>) = std::mem::take(&mut self.book.intents)
            .into_iter()
            .partition(|intent| intent.thread == thread);
        self.book.intents = kept;
        for intent in &dropped {
            self.drop_gated(intent);
        }
    }
}

fn retry_or_give_up(put: &mut IntentOut, policy: &IntentPolicy, now: u64) {
    put.tries += 1;
    if put.tries <= policy.max_retries {
        put.retry_at = Some(now + policy.backoff(put.tries));
    } else {
        put.given_up = true;
        put.retry_at = None;
    }
}
