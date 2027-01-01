//! `tick`, in the order of contracts 6.3: expire revert records, retry puts and rebuild
//! superseded intents (R4), take over changes nobody committed (R1), lazy rotation (R2), re-key
//! to the current suite, ticket refill, expiry, and `behind` past its timeout (R5). every time is
//! the `now` passed in: nothing here reads a clock.

use super::book::{IntentState, Op};
use super::types::{Ask, Effects, Notice};
use super::Seal;
use crate::seal::model::{hex, unhex, DeviceRef, Ticket};
use crate::seal::suite::{self, SuiteStatus};

fn jitter(device_key: &str, thread: &[u8], every: u64) -> u64 {
    let span = every / 10;
    if span == 0 {
        return 0;
    }
    let mut hasher = blake3::Hasher::new();
    hasher.update(device_key.as_bytes());
    hasher.update(thread);
    let hash = hasher.finalize();
    let mut head = [0u8; 8];
    head.copy_from_slice(&hash.as_bytes()[..8]);
    u64::from_be_bytes(head) % span
}

impl Seal {
    pub(super) fn ticked(&mut self, now: u64) -> Effects {
        let mut effects = Effects::default();
        self.settle(now, &mut effects);
        self.resend_due(now, &mut effects);
        self.rebuild_due(now, &mut effects);
        self.take_over(now, &mut effects);
        self.rotate_due(now, &mut effects);
        self.rekey_due(now, &mut effects);
        self.refill_into(now, &mut effects);
        self.expire(now, &mut effects);
        self.resync_behind(now, &mut effects);
        self.book.expire_resync(now);
        effects
    }

    /// live threads (not archived, not superseded), in id order.
    fn live(&self) -> Vec<String> {
        self.book
            .threads
            .iter()
            .filter(|(id, book)| {
                !book.archived
                    && unhex(id)
                        .and_then(|id| self.device.thread_meta(&id))
                        .is_some_and(|meta| meta.superseded_by.is_none())
            })
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// R4: a superseded intent is rebuilt on the epoch that won, once its backoff passed. a
    /// membership change is recomputed from the device log (the winner may have covered it).
    fn rebuild_due(&mut self, now: u64, effects: &mut Effects) {
        let (due, kept) = std::mem::take(&mut self.book.intents)
            .into_iter()
            .partition(|intent| {
                intent.state == IntentState::Superseded && intent.next_try_at <= now
            });
        self.book.intents = kept;
        let due: Vec<_> = due;
        for intent in due {
            let Some(book) = self.book.threads.get_mut(&intent.thread) else {
                continue;
            };
            if book.archived {
                continue;
            }
            book.attempts = intent.attempts;
            match intent.op {
                Op::SelfUpdate => {
                    self.commit(
                        &intent.thread,
                        Op::SelfUpdate,
                        Vec::new(),
                        Vec::new(),
                        now,
                        effects,
                    );
                }
                _ => self.reconcile(&intent.thread, now, effects),
            }
            if let Some(book) = self.book.threads.get_mut(&intent.thread) {
                book.attempts = 0;
            }
        }
    }

    /// R1: changes another device should have committed are committed here once this device's
    /// rank delay passed. assumption: pending a decision on chat ordering (HP-1).
    fn take_over(&mut self, now: u64, effects: &mut Effects) {
        for thread in self.live() {
            let waiting = self.book.threads.get(&thread).is_some_and(|book| {
                !book.stalled && (!book.changes.is_empty() || !book.readd.is_empty())
            });
            if waiting {
                self.reconcile(&thread, now, effects);
            }
        }
    }

    /// R2: a self-update when `now >= rotated_at + update_every_ms + jitter`, the jitter fixed
    /// per device and thread. assumption: pending a decision on chat ordering (HP-1).
    fn rotate_due(&mut self, now: u64, effects: &mut Effects) {
        let every = self.options.rotation.update_every_ms;
        if every == 0 {
            return;
        }
        for thread in self.live() {
            let Some(peer) = self.book.threads.get(&thread).map(|book| book.peer.clone()) else {
                continue;
            };
            if self.primary(&peer).as_deref() != Some(&thread) {
                continue;
            }
            let Some(id) = unhex(&thread) else { continue };
            let Some(meta) = self.device.thread_meta(&id) else {
                continue;
            };
            let after = self.book.threads.get(&thread).map_or(0, |b| b.rotate_after);
            let due = meta.rotated_at.max(meta.created_at) + every + self.jitter(&id, every);
            if now < due || now < after || self.busy(&thread) {
                continue;
            }
            self.commit(
                &thread,
                Op::SelfUpdate,
                Vec::new(),
                Vec::new(),
                now,
                effects,
            );
        }
    }

    /// `blake3(device key || thread id) mod 10 percent of update_every_ms`; the device key is its
    /// text form, the thread id its 16 bytes. assumption: the encoding of the two inputs is
    /// chosen here (HP-9).
    fn jitter(&self, thread: &[u8], every: u64) -> u64 {
        jitter(&self.me.device, thread, every)
    }

    /// a thread off the current suite (with `follow_current`), on a retired suite, or written by
    /// another library moves to a new thread on the current suite, once every other member has a
    /// ticket for it. the members commit it by rank, all members together (HP-6).
    /// assumption: pending a decision on chat ordering (HP-1).
    fn rekey_due(&mut self, now: u64, effects: &mut Effects) {
        let current = self.options.current_suite.clone();
        if suite::creatable(&current).is_err() {
            return;
        }
        for thread in self.live() {
            let Some(peer) = self.book.threads.get(&thread).map(|book| book.peer.clone()) else {
                continue;
            };
            if self.primary(&peer).as_deref() != Some(&thread) {
                continue;
            }
            let Some(id) = unhex(&thread) else { continue };
            let (Some(meta), Ok(members)) =
                (self.device.thread_meta(&id), self.device.members(&id))
            else {
                continue;
            };
            let retired =
                suite::lookup(&meta.suite).map_or(true, |info| info.status == SuiteStatus::Retired);
            let needed = retired
                || meta.library != suite::LIBRARY
                || (self.options.rotation.follow_current && meta.suite != current);
            let Some(book) = self.book.threads.get_mut(&thread) else {
                continue;
            };
            if !needed {
                book.rekey_since = None;
                continue;
            }
            let since = *book.rekey_since.get_or_insert(now);
            let mut ranked = members.clone();
            ranked.sort();
            let rank = ranked
                .iter()
                .position(|member| *member == self.me)
                .unwrap_or(0) as u64;
            if since + self.options.takeover_ms.saturating_mul(rank) > now || self.busy(&thread) {
                continue;
            }
            let others: Vec<DeviceRef> = members
                .iter()
                .filter(|member| **member != self.me)
                .cloned()
                .collect();
            let picked: Vec<_> = others
                .iter()
                .map(|member| (member, self.pick_ticket(&member.device, &current, now)))
                .collect();
            if picked.iter().any(|(_, ticket)| ticket.is_none()) {
                for (member, _) in picked.iter().filter(|(_, ticket)| ticket.is_none()) {
                    effects.ask_once(Ask::Tickets {
                        device: member.device.clone(),
                    });
                }
                continue;
            }
            let picked: Vec<_> = picked
                .into_iter()
                .filter_map(|(member, ticket)| Some((member.clone(), ticket?)))
                .collect();
            self.rekey_thread(&thread, &id, &current, picked, &members, now, effects);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn rekey_thread(
        &mut self,
        thread: &str,
        old: &[u8],
        current: &str,
        picked: Vec<(DeviceRef, super::book::StoredTicket)>,
        members: &[DeviceRef],
        now: u64,
        effects: &mut Effects,
    ) {
        let new = match self.random16() {
            Ok(new) => new.to_vec(),
            Err(error) => return effects.errors.push(error),
        };
        let tickets: Vec<Ticket> = picked
            .iter()
            .map(|(_, stored)| Ticket::new(&stored.suite, stored.bytes.clone()))
            .collect();
        let allowed = self.known_allowed();
        let rekeyed = match self
            .device
            .rekey(old, current, &new, &tickets, &allowed, now)
        {
            Ok(rekeyed) => rekeyed,
            Err(error) => return effects.errors.push(error),
        };
        for (member, stored) in &picked {
            self.consume_ticket(&member.device, stored);
        }
        let peer = self.book.threads[thread].peer.clone();
        let fresh = hex(&new);
        let mut thread_book = super::book::ThreadBook::new(&peer);
        if let Some(meta) = self.device.thread_meta(&new) {
            thread_book.lineage = meta.lineage;
        }
        self.book.threads.insert(fresh.clone(), thread_book);
        self.track_joined(&fresh, now);
        if let Some(book) = self.book.threads.get_mut(thread) {
            book.rekey_since = None;
        }
        self.put_to(effects, &rekeyed.notice, members, super::DEFAULT_TTL_MS);
        let joiners: Vec<DeviceRef> = picked.into_iter().map(|(member, _)| member).collect();
        self.welcome(effects, &rekeyed.welcome, &joiners, Vec::new());
        effects.emit.push(Notice::ThreadReady {
            thread: fresh,
            peer,
            suite: current.to_string(),
        });
        effects.emit.push(Notice::ThreadState {
            thread: thread.to_string(),
            state: "superseded".into(),
        });
    }

    /// tickets of other devices past their lifetime are dropped (and said so, so the app can
    /// fetch fresh ones), and orphans past the item ttl are forgotten.
    fn expire(&mut self, now: u64, effects: &mut Effects) {
        for (device, held) in self.book.theirs.iter_mut() {
            let before = held.tickets.len();
            held.tickets.retain(|ticket| ticket.not_after_ms > now);
            let count = before - held.tickets.len();
            if count == 0 {
                continue;
            }
            effects.emit.push(Notice::TicketsExpired {
                device: device.clone(),
                count,
            });
            if held.tickets.is_empty() {
                effects.ask_once(Ask::Tickets {
                    device: device.clone(),
                });
            }
        }
        let before = self.book.orphans.len();
        self.book
            .orphans
            .retain(|orphan| orphan.seen_at.saturating_add(super::DEFAULT_TTL_MS) > now);
        self.book.dropped_orphans += (before - self.book.orphans.len()) as u64;
    }
}

#[cfg(test)]
mod tests {
    use super::jitter;

    #[test]
    fn jitter_encoding_matches_the_fixed_vector() {
        assert_eq!(
            jitter(
                "ed25519-v1:0000000000000000000000000000000000000000000000000000000000000000",
                &[0x10; 16],
                604_800_000,
            ),
            46_856_960,
        );
    }
}
