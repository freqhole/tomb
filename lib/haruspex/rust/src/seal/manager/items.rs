//! `on_items`: the batch algorithm of contracts 6.5 and the ack table of 6.4. dedupe by item id
//! before any crypto (D13), welcomes first, then per thread by `(epoch, handshake first, hash)`;
//! items that cannot be read yet wait in `orphans` and are retried until nothing moves. commits
//! unknown state ids wait in `orphans` until the missing state arrives.

use std::collections::BTreeSet;
use zeroize::Zeroizing;

use super::book::{Book, ThreadBook, SEEN_RING};
use super::types::{AllowedDevices, Delivery, Effects, HeldItem, Notice};
use super::{Seal, MLS_KIND};
use crate::seal::device::{Device, REKEY_CONTENT_TYPE};
use crate::seal::error::SealError;
use crate::seal::model::{hex, DeviceRef, Envelope, EnvelopeKind, Opened};

/// what became of an item.
pub(super) enum Fate {
    /// the peer core may ack it (relay-taken).
    Taken,
    /// not readable by this build; left with the relay until its ttl.
    Held,
    /// may become readable after a commit or welcome.
    Orphan(Option<String>),
}

impl Seal {
    pub(super) fn open_checked(
        &mut self,
        envelope: &Envelope,
        allowed: &[DeviceRef],
        now: u64,
    ) -> Result<Opened, SealError> {
        let before = Zeroizing::new(self.device.export_state());
        let lineage = (envelope.kind == EnvelopeKind::Welcome)
            .then(|| self.book.threads.get(&hex(&envelope.thread)))
            .flatten()
            .map(|book| book.lineage.clone());
        let lineage = lineage.as_deref();
        let lineage = self.device.epoch(&envelope.thread).and(lineage);
        match self
            .device
            .open_with_record_and_lineage(envelope, allowed, now, lineage)
            .map(|(opened, _)| opened)
        {
            Ok(opened) => Ok(opened),
            Err(error) => {
                self.device.import_state(&before)?;
                Err(error)
            }
        }
    }

    pub(super) fn items_received(
        &mut self,
        items: Vec<HeldItem>,
        allowed: &AllowedDevices,
        now: u64,
    ) -> Effects {
        let mut effects = Effects::default();
        self.book.allowed = allowed.clone();
        let allowed = self.allowed_refs(allowed);
        let mut in_batch = BTreeSet::new();
        let mut fresh = Vec::new();
        for item in items {
            if !in_batch.insert(item.id.clone()) {
                continue;
            }
            if self.book.seen.contains(&item.id) {
                let waiting = self.book.orphans.iter().any(|o| o.item.id == item.id);
                if !waiting {
                    effects.taken.push(item.id);
                }
                continue;
            }
            Book::remember(&mut self.book.seen, item.id.clone(), SEEN_RING);
            match Envelope::from_bytes(&item.payload) {
                Ok(envelope) if item.kind == MLS_KIND && envelope.suite == item.suite => {
                    fresh.push((item, envelope));
                }
                _ => {
                    effects.errors.push(SealError::MalformedEnvelope);
                    effects.taken.push(item.id);
                }
            }
        }
        fresh.sort_by_cached_key(|(item, envelope)| order(item, envelope));
        for (item, envelope) in fresh {
            if let Fate::Orphan(wait_for) =
                self.open_item(&item, &envelope, &allowed, now, &mut effects)
            {
                // behind on a thread it holds: a state, not an error (plan 2.11)
                if wait_for.is_none()
                    && envelope.kind != EnvelopeKind::Welcome
                    && self.device.epoch(&envelope.thread).is_some()
                {
                    let thread = hex(&envelope.thread);
                    if let Some(book) = self.book.threads.get_mut(&thread) {
                        book.behind_since.get_or_insert(now);
                    }
                    effects.emit_once(Notice::ThreadState {
                        thread,
                        state: "catching_up".into(),
                    });
                }
                self.book.orphan(item, now, wait_for);
            }
        }
        self.retry_orphans(&allowed, now, &mut effects);
        effects
    }

    /// retries every orphan, in batch order, until a pass opens none.
    pub(super) fn retry_orphans(&mut self, allowed: &[DeviceRef], now: u64, effects: &mut Effects) {
        loop {
            let mut orphans = std::mem::take(&mut self.book.orphans);
            orphans.sort_by_cached_key(|orphan| {
                Envelope::from_bytes(&orphan.item.payload)
                    .map(|envelope| order(&orphan.item, &envelope))
                    .ok()
            });
            let mut moved = false;
            for mut orphan in orphans {
                if orphan
                    .wait_for
                    .as_ref()
                    .is_some_and(|device| !allowed.iter().any(|allowed| allowed.device == *device))
                {
                    self.book.orphans.push(orphan);
                    continue;
                }
                let fate = match Envelope::from_bytes(&orphan.item.payload) {
                    Ok(envelope) => self.open_item(&orphan.item, &envelope, allowed, now, effects),
                    Err(_) => Fate::Taken,
                };
                match fate {
                    Fate::Orphan(wait_for) => {
                        orphan.wait_for = wait_for;
                        self.book.orphans.push(orphan);
                    }
                    _ => moved = true,
                }
            }
            if !moved {
                return;
            }
        }
    }

    fn open_item(
        &mut self,
        item: &HeldItem,
        envelope: &Envelope,
        allowed: &[DeviceRef],
        now: u64,
        effects: &mut Effects,
    ) -> Fate {
        self.intent_item_received(envelope, now, effects);
        if envelope.kind == EnvelopeKind::Commit {
            return self.apply_commit(item, envelope, allowed, now, effects);
        }
        let thread_id = hex(&envelope.thread);
        if envelope.state_ids.first().is_some_and(|state| {
            self.book
                .threads
                .get(&thread_id)
                .is_some_and(|book| book.rejected_ids.contains(&hex(state)))
        }) {
            effects.taken.push(item.id.clone());
            return Fate::Taken;
        }
        if let Some(fate) = self.classify_state(envelope, now, effects) {
            return fate;
        }
        let fate = match self.open_checked(envelope, allowed, now) {
            Ok(Opened::Message {
                thread,
                content_type,
                ..
            }) if content_type == REKEY_CONTENT_TYPE => {
                // the library marked the thread superseded; the new thread's welcome follows
                effects.emit.push(Notice::ThreadState {
                    thread: hex(&thread),
                    state: "superseded".into(),
                });
                Fate::Taken
            }
            Ok(Opened::Message {
                thread,
                content_type,
                bytes,
                sender,
            }) => {
                effects.deliver.push(Delivery {
                    item: item.id.clone(),
                    thread: hex(&thread),
                    content_type,
                    body: bytes,
                    sender,
                });
                Fate::Taken
            }
            Ok(Opened::Commit { thread, .. }) => {
                let thread_id = hex(&thread);
                let state_id = blake3::hash(&envelope.body).to_hex().to_string();
                let keep = self.options.retention_epochs.saturating_add(1);
                if let Some(book) = self.book.threads.get_mut(&thread_id) {
                    if book.lineage.last() != Some(&state_id) {
                        book.lineage.push(state_id);
                        if book.lineage.len() > keep {
                            book.lineage.drain(..book.lineage.len() - keep);
                        }
                    }
                    book.behind_since = None;
                }
                Fate::Taken
            }
            Ok(Opened::Joined { thread, suite }) => {
                self.joined(&thread, &suite, &envelope.state_ids, now, effects);
                Fate::Taken
            }
            Ok(Opened::Removed { thread }) => {
                let thread = hex(&thread);
                if let Some(book) = self.book.threads.get_mut(&thread) {
                    book.archived = true;
                }
                effects.emit.push(Notice::Removed { thread });
                Fate::Taken
            }
            Err(SealError::Behind) => Fate::Orphan(None),
            Err(SealError::NotAllowed { device }) => Fate::Orphan(Some(device)),
            Err(SealError::UnknownThread) if envelope.kind != EnvelopeKind::Welcome => {
                Fate::Orphan(None)
            }
            Err(SealError::AlreadyOpened) => Fate::Taken,
            // a welcome naming a ticket this device no longer holds: ask to be added again at
            // once (R5), so the sender re-adds this device from a fresh ticket. the ask is kept
            // only when the welcome names a ticket issued to an allowed device, and counts
            // against that device's identity (D49); the thread may be unknown here (D46).
            Err(SealError::NoTicket)
                if envelope.kind == EnvelopeKind::Welcome
                    && self.device.epoch(&envelope.thread).is_none() =>
            {
                effects.errors.push(SealError::NoTicket);
                if let Some(by) = self.welcome_sender(envelope, allowed) {
                    self.resync(&thread_id, &by, now, effects);
                }
                Fate::Taken
            }
            Err(error @ (SealError::UnknownSuite(_) | SealError::SuiteMismatch { .. })) => {
                effects.errors.push(error);
                Fate::Held
            }
            Err(error) => {
                effects.errors.push(error);
                Fate::Taken
            }
        };
        if let Fate::Taken = fate {
            effects.taken.push(item.id.clone());
        }
        fate
    }

    fn classify_state(
        &mut self,
        envelope: &Envelope,
        now: u64,
        effects: &mut Effects,
    ) -> Option<Fate> {
        if envelope.kind == EnvelopeKind::Welcome {
            return None;
        }
        let thread = hex(&envelope.thread);
        let state_id = envelope.state_ids.first()?;
        let state = hex(state_id);
        let Some(book) = self.book.threads.get_mut(&thread) else {
            return Some(Fate::Orphan(None));
        };
        if book.lineage.contains(&state) {
            return None;
        }
        book.behind_since.get_or_insert(now);
        effects.emit_once(Notice::ThreadState {
            thread,
            state: "catching_up".into(),
        });
        Some(Fate::Orphan(None))
    }

    /// the identity of the allowed device (not this one) that one of this device's normal
    /// tickets named in an unopened welcome was issued to.
    fn welcome_sender(&self, envelope: &Envelope, allowed: &[DeviceRef]) -> Option<String> {
        self.device
            .welcome_tickets(envelope)
            .iter()
            .filter_map(|hash| self.book.issued_to(&hex(hash)))
            .filter(|device| **device != self.me.device)
            .find_map(|device| allowed.iter().find(|allowed| allowed.device == *device))
            .map(|device| device.identity.clone())
    }

    /// a welcome made this device a member: book the thread under the other identity in it,
    /// then add this identity's other devices if this device is their committer.
    fn joined(
        &mut self,
        thread: &[u8],
        suite: &str,
        lineage: &[[u8; 32]],
        now: u64,
        effects: &mut Effects,
    ) {
        let members = self.device.members(thread).unwrap_or_default();
        let peer = members
            .iter()
            .map(|member| &member.identity)
            .find(|identity| **identity != self.me.identity)
            .unwrap_or(&self.me.identity)
            .clone();
        let id = hex(thread);
        // a resynced thread is joined again under the same id (R5): its old book is replaced
        self.book.resync_asks.remove(&id);
        let mut book = ThreadBook::new(&peer);
        book.lineage = lineage.iter().map(|state| hex(state)).collect();
        self.book.threads.insert(id.clone(), book);
        self.track_joined(&id, now);
        effects.emit.push(Notice::ThreadReady {
            thread: id.clone(),
            peer,
            suite: suite.to_string(),
        });
        self.reconcile(&id, now, effects);
    }
}

/// welcomes first; then by thread, epoch, handshake before application, and payload hash.
fn order(item: &HeldItem, envelope: &Envelope) -> (bool, Vec<u8>, u64, bool, [u8; 32]) {
    let hash = *blake3::hash(&item.payload).as_bytes();
    if envelope.kind == EnvelopeKind::Welcome {
        return (false, Vec::new(), 0, false, hash);
    }
    let (epoch, handshake) = Device::peek(envelope).unwrap_or((u64::MAX, false));
    (true, envelope.thread.clone(), epoch, !handshake, hash)
}
