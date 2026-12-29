//! R3 and R5: commits of other members are held for the settle window, then the smallest hash
//! for the epoch is merged (this device's own settling commit included); a smaller commit for an
//! epoch this device already merged is a fork, and a fork or a long `behind` is repaired by
//! forgetting the thread and asking to be added again.
//!
//! assumption (CHAT): pending CHAT-ORDER (HP-1): the hold, the settle decision, the fork test
//! and the resync below are R3 and R5 as written in contracts 6.6.

use std::collections::BTreeSet;

use super::book::{HeldCommit, IntentState, Merged};
use super::items::Fate;
use super::types::{Ask, Effects, HeldItem, Notice, Via};
use super::Seal;
use crate::seal::device::Device;
use crate::seal::error::SealError;
use crate::seal::model::{hex, unhex, Envelope, EnvelopeKind, Opened};

/// one commit that may win an epoch.
enum Candidate {
    Own,
    Held(Box<HeldCommit>),
}

impl Seal {
    /// a commit is held when it is for this device's current epoch; one for an earlier epoch is
    /// dropped (past epoch), or is a fork when this device merged a larger one for that epoch.
    /// `None`: not a commit this decides about, open it as usual.
    pub(super) fn hold_commit(
        &mut self,
        item: &HeldItem,
        envelope: &Envelope,
        now: u64,
        effects: &mut Effects,
    ) -> Option<Fate> {
        if envelope.kind != EnvelopeKind::Commit {
            return None;
        }
        let thread = hex(&envelope.thread);
        let current = self.device.epoch(&envelope.thread)?;
        let book = self
            .book
            .threads
            .get(&thread)
            .filter(|book| !book.archived)?;
        let (epoch, _) = Device::peek(envelope)?;
        let hash = blake3::hash(&envelope.body).to_hex().to_string();
        if epoch == current {
            if !self.book.held.iter().any(|held| held.item.id == item.id) {
                self.book.held.push(HeldCommit {
                    item: item.clone(),
                    thread,
                    epoch,
                    hash,
                    seen_at: now,
                });
            }
            return Some(Fate::Pending);
        }
        if epoch > current {
            return None;
        }
        let forked = book
            .merged
            .as_ref()
            .is_some_and(|merged| merged.epoch == epoch && hash < merged.hash);
        if forked {
            self.resync(&thread, now, effects);
        }
        // a commit that lost its epoch: useless forever, never applied
        effects.taken.push(item.id.clone());
        Some(Fate::Taken)
    }

    /// merges the winner of every epoch whose settle window passed, until nothing moves.
    pub(super) fn settle(&mut self, now: u64, effects: &mut Effects) {
        loop {
            let threads: BTreeSet<String> = self
                .book
                .held
                .iter()
                .map(|held| held.thread.clone())
                .chain(
                    self.book
                        .intents
                        .iter()
                        .filter(|intent| matches!(intent.state, IntentState::Settling { .. }))
                        .map(|intent| intent.thread.clone()),
                )
                .collect();
            let mut moved = false;
            for thread in threads {
                moved |= self.settle_thread(&thread, now, effects);
            }
            if !moved {
                break;
            }
        }
        // a thread with no item left waiting for a commit is no longer behind
        let waiting: BTreeSet<String> = self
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

    fn settle_thread(&mut self, thread: &str, now: u64, effects: &mut Effects) -> bool {
        let Some(id) = unhex(thread) else {
            return false;
        };
        let current = self.device.epoch(&id);
        let (stale, held): (Vec<HeldCommit>, Vec<HeldCommit>) = std::mem::take(&mut self.book.held)
            .into_iter()
            .partition(|held| held.thread == thread && Some(held.epoch) != current);
        self.book.held = held;
        let mut moved = !stale.is_empty();
        for held in stale {
            effects.taken.push(held.item.id);
        }
        let Some(current) = current else {
            return moved;
        };
        let held: Vec<HeldCommit> = self
            .book
            .held
            .iter()
            .filter(|held| held.thread == thread)
            .cloned()
            .collect();
        let own = self.own_intent(thread).cloned();
        // only an acked own commit competes; one still staged loses to a held commit (HP-8)
        let settling = own.as_ref().and_then(|intent| match intent.state {
            IntentState::Settling { until } if intent.built_on_epoch == current => {
                Some((until, intent.hash.clone()))
            }
            _ => None,
        });
        let settle_ms = self.options.intents.settle_ms;
        let deadline = held
            .iter()
            .map(|held| held.seen_at + settle_ms)
            .chain(settling.as_ref().map(|(until, _)| *until))
            .min();
        let Some(deadline) = deadline else {
            return moved;
        };
        // the only commit for the epoch, handed over directly, and nothing of this device's
        // racing it: no window to wait for (6.5 item 4)
        let immediate = held.len() == 1 && held[0].item.via == Via::Direct && own.is_none();
        if !immediate && now < deadline {
            return moved;
        }
        let mut candidates: Vec<(String, Candidate)> = held
            .into_iter()
            .map(|held| (held.hash.clone(), Candidate::Held(Box::new(held))))
            .collect();
        if let Some((_, hash)) = &settling {
            candidates.push((hash.clone(), Candidate::Own));
        }
        candidates.sort_by(|a, b| a.0.cmp(&b.0));
        let mut changed = false;
        for (_, candidate) in candidates {
            match candidate {
                Candidate::Own => {
                    if self.merge_settled(thread, &id, now, effects) {
                        moved = true;
                        changed = true;
                        break;
                    }
                }
                Candidate::Held(held) => {
                    moved = true;
                    match self.open_held(thread, *held, now, effects) {
                        Some(true) => {
                            changed = true;
                            break;
                        }
                        None => break,
                        Some(false) => {}
                    }
                }
            }
        }
        if changed {
            let allowed = self.allowed_refs(&self.book.allowed.clone());
            self.retry_orphans(&allowed, now, effects);
            if self
                .book
                .threads
                .get(thread)
                .is_some_and(|book| !book.archived)
            {
                self.reconcile(thread, now, effects);
            }
        }
        moved
    }

    /// this device's own settling commit won its epoch.
    fn merge_settled(&mut self, thread: &str, id: &[u8], now: u64, effects: &mut Effects) -> bool {
        let Some(at) = self.book.intents.iter().position(|intent| {
            intent.thread == thread && matches!(intent.state, IntentState::Settling { .. })
        }) else {
            return false;
        };
        match self.device.merge_own(id, now) {
            Ok(epoch) => {
                let intent = &mut self.book.intents[at];
                intent.state = IntentState::Merged;
                let (op, built_on, hash) = (
                    intent.op.clone(),
                    intent.built_on_epoch,
                    intent.hash.clone(),
                );
                self.merged_own(thread, &op, built_on, &hash, epoch, effects);
                true
            }
            Err(error) => {
                effects.errors.push(error);
                let intent = self.book.intents.remove(at);
                self.intent_failed(intent, now, effects);
                false
            }
        }
    }

    /// opens a held commit that won its epoch; `false` when it could not be applied.
    fn open_held(
        &mut self,
        thread: &str,
        held: HeldCommit,
        now: u64,
        effects: &mut Effects,
    ) -> Option<bool> {
        self.book.held.retain(|kept| kept.item.id != held.item.id);
        let Ok(envelope) = Envelope::from_bytes(&held.item.payload) else {
            effects.taken.push(held.item.id);
            return Some(false);
        };
        let allowed = self.allowed_refs(&self.book.allowed.clone());
        let opened = self.open_checked(&envelope, &allowed, now);
        if let Err(SealError::NotAllowed { device }) = &opened {
            self.book.orphan(held.item, now, Some(device.clone()));
            return None;
        }
        effects.taken.push(held.item.id);
        Some(match opened {
            Ok(Opened::Commit { .. }) => {
                if let Some(book) = self.book.threads.get_mut(thread) {
                    book.merged = Some(Merged {
                        epoch: held.epoch,
                        hash: held.hash,
                    });
                }
                self.supersede_own(thread, now, effects);
                true
            }
            Ok(Opened::Removed { .. }) => {
                if let Some(book) = self.book.threads.get_mut(thread) {
                    book.archived = true;
                }
                self.drop_thread_work(thread, effects);
                effects.emit.push(Notice::Removed {
                    thread: thread.to_string(),
                });
                true
            }
            Ok(_) => false,
            Err(error) => {
                effects.errors.push(error);
                false
            }
        })
    }

    /// R5: forget the thread and ask to be added to it again, through a fresh ticket bundle that
    /// names it (its members' committers re-add this device, R1 ranks).
    pub(super) fn resync(&mut self, thread: &str, now: u64, effects: &mut Effects) {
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
        self.book.resync.insert(thread.to_string());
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

    /// R5: threads behind for longer than `behind_timeout_ms` are resynced.
    pub(super) fn resync_behind(&mut self, now: u64, effects: &mut Effects) {
        let timeout = self.options.behind_timeout_ms;
        let due: Vec<String> = self
            .book
            .threads
            .iter()
            .filter(|(_, book)| {
                !book.archived
                    && book
                        .behind_since
                        .is_some_and(|since| since.saturating_add(timeout) <= now)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for thread in due {
            self.resync(&thread, now, effects);
        }
    }
}
