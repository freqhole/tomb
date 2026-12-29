//! membership: the device sets of `on_devices`, the tickets of `on_tickets`, and the adds and
//! removes this device commits by the committer rules (R1 with takeover, R5 re-adds).

use std::collections::{BTreeMap, BTreeSet};

use super::book::{Book, Gated, Op, StoredTicket, TheirTickets, USED_RING};
use super::types::{
    AllowedDevices, Ask, BundleTicket, DeviceKey, Effects, Gate, IdentityKey, Notice, TicketBundle,
    TicketKind, DEFAULT_TTL_MS,
};
use super::Seal;
use crate::seal::error::SealError;
use crate::seal::model::{hex, unhex, DeviceRef, Ticket};

impl Seal {
    pub(super) fn devices_changed(
        &mut self,
        identity: &IdentityKey,
        active: &BTreeSet<DeviceKey>,
        now: u64,
    ) -> Effects {
        let mut effects = Effects::default();
        let before = self.book.devices.insert(identity.clone(), active.clone());
        self.book.allowed.0.insert(identity.clone(), active.clone());
        let allowed = self.allowed_refs(&self.book.allowed);
        self.retry_orphans(&allowed, now, &mut effects);
        self.settle(now, &mut effects);
        if before.as_ref() == Some(active) {
            return effects;
        }
        let threads: Vec<String> = self
            .book
            .threads
            .iter()
            .filter(|(_, book)| !book.archived)
            .map(|(id, _)| id.clone())
            .collect();
        for thread in threads {
            if let Some(book) = self.book.threads.get_mut(&thread) {
                book.stalled = false;
            }
            if *identity == self.me.identity {
                self.reconcile(&thread, now, &mut effects);
                continue;
            }
            if self.book.threads[&thread].peer != *identity {
                continue;
            }
            if active.is_empty() {
                // assumption (CHAT): a friend with no devices left (removed or blocked) retires
                // the thread here; nothing is committed, the thread is only archived.
                if let Some(book) = self.book.threads.get_mut(&thread) {
                    book.archived = true;
                }
                self.drop_thread_work(&thread, &mut effects);
                effects.emit.push(Notice::ThreadState {
                    thread,
                    state: "retired".into(),
                });
                continue;
            }
            // the friend's committer adds and removes its own devices (R1); this side only says
            // who is still pending, and starts the clock for a remove it may have to take over
            for pending in self.pending_devices(&thread) {
                if pending.device.identity == *identity {
                    effects.emit_once(Notice::DevicePending {
                        thread: thread.clone(),
                        device: pending.device.device,
                    });
                }
            }
            self.reconcile(&thread, now, &mut effects);
        }
        effects
    }

    pub(super) fn tickets_received(
        &mut self,
        bundle: TicketBundle,
        allowed: &AllowedDevices,
        now: u64,
    ) -> Effects {
        if bundle.v != 1 {
            return Effects::fail(SealError::MalformedEnvelope);
        }
        if bundle.device == self.me.device {
            return Effects::default();
        }
        let claimed = DeviceRef::new(&bundle.identity, &bundle.device);
        if !self.allowed_refs(allowed).contains(&claimed) {
            return Effects::fail(SealError::NotAllowed {
                device: bundle.device,
            });
        }
        let mut effects = Effects::default();
        self.book.allowed = allowed.clone();
        let mut tickets = Vec::new();
        let mut expired = 0;
        for ticket in bundle.tickets {
            let checked = self.device.check_ticket(
                &Ticket::new(&ticket.suite, ticket.bytes.clone()),
                std::slice::from_ref(&claimed),
                now,
            );
            match checked {
                Ok(Some(checked))
                    if checked.last_resort != (ticket.kind == TicketKind::LastResort) =>
                {
                    effects.errors.push(SealError::Tampered);
                }
                Ok(Some(checked)) => {
                    let hash = hex(&checked.hash);
                    if !self.book.used.contains(&hash) {
                        tickets.push(StoredTicket {
                            suite: ticket.suite,
                            last_resort: checked.last_resort,
                            not_after_ms: checked.not_after_ms,
                            hash,
                            bytes: ticket.bytes,
                        });
                    }
                }
                Ok(None) => expired += 1,
                Err(error) => effects.errors.push(error),
            }
        }
        if expired > 0 {
            effects.emit.push(Notice::TicketsExpired {
                device: bundle.device.clone(),
                count: expired,
            });
        }
        // a bundle is the device's whole current set: it replaces what was held
        self.book.theirs.insert(
            bundle.device.clone(),
            TheirTickets {
                identity: bundle.identity.clone(),
                tickets,
            },
        );
        let live: Vec<String> = self
            .book
            .threads
            .iter()
            .filter(|(_, book)| !book.archived)
            .map(|(id, _)| id.clone())
            .collect();
        for thread in live {
            let member = unhex(&thread)
                .and_then(|id| self.device.members(&id).ok())
                .is_some_and(|members| members.contains(&claimed));
            let asks = member && bundle.resync.contains(&thread);
            let readd_cleared = {
                let book = self.book.threads.get_mut(&thread).expect("listed above");
                if asks {
                    // R5: the device lost the thread and asks to be added again.
                    book.readd.entry(bundle.device.clone()).or_insert(now);
                    false
                } else if member {
                    // a later bundle without this thread withdraws the outstanding ask
                    book.readd.remove(&bundle.device).is_some()
                } else {
                    false
                }
            };
            let relevant_identity = self.book.threads.get(&thread).is_some_and(|book| {
                bundle.identity == self.me.identity || bundle.identity == book.peer
            });
            if asks || readd_cleared || relevant_identity {
                if let Some(book) = self.book.threads.get_mut(&thread) {
                    book.stalled = false;
                }
                self.reconcile(&thread, now, &mut effects);
            }
        }
        effects
    }

    /// R1 and R5: reconcile only the primary thread after its rank's takeover delay. eligible
    /// committers are active members of the current state; the changed identity ranks first, and
    /// devices waiting to be re-added do not rank.
    pub(super) fn reconcile(&mut self, thread: &str, now: u64, effects: &mut Effects) {
        let Some(id) = unhex(thread) else { return };
        // nothing is committed for this identity before its device set is known
        if !self.book.devices.contains_key(&self.me.identity) {
            return;
        }
        let (Ok(members), Some(meta)) = (self.device.members(&id), self.device.thread_meta(&id))
        else {
            return;
        };
        let Some(book) = self.book.threads.get(thread).filter(|book| !book.archived) else {
            return;
        };
        let peer = book.peer.clone();
        if self.primary(&peer).as_deref() != Some(thread) {
            return;
        }
        let mut readd = book.readd.clone();
        readd.retain(|device, _| members.iter().any(|member| member.device == *device));
        let mine = self.active(&self.me.identity);
        let missing: Vec<DeviceKey> = mine
            .iter()
            .filter(|device| !members.contains(&DeviceRef::new(&self.me.identity, *device)))
            .cloned()
            .collect();
        let stale: Vec<DeviceRef> = members
            .iter()
            .filter(|member| member.identity == self.me.identity && !mine.contains(&member.device))
            .cloned()
            .collect();
        let foreign: Vec<DeviceRef> = match self.book.devices.get(&peer) {
            Some(theirs) if peer != self.me.identity => members
                .iter()
                .filter(|member| member.identity == peer && !theirs.contains(&member.device))
                .cloned()
                .collect(),
            _ => Vec::new(),
        };
        let foreign_missing: Vec<DeviceKey> = self
            .book
            .devices
            .get(&peer)
            .into_iter()
            .flatten()
            .filter(|device| {
                peer != self.me.identity
                    && !members.contains(&DeviceRef::new(&peer, *device))
                    && !readd.contains_key(*device)
            })
            .cloned()
            .collect();
        let committers = |identity: &str| -> Vec<DeviceKey> {
            self.active(identity)
                .into_iter()
                .filter(|device| {
                    !readd.contains_key(device)
                        && members.contains(&DeviceRef::new(identity, device))
                })
                .collect()
        };
        let Some(my_rank) = committers(&self.me.identity)
            .iter()
            .position(|device| *device == self.me.device)
        else {
            return self.pending(thread, &missing, effects);
        };
        let ahead = if peer == self.me.identity {
            0
        } else {
            committers(&peer).len()
        };
        let delay = |rank: usize| self.options.takeover_ms.saturating_mul(rank as u64);
        let book = self.book.threads.get_mut(thread).expect("checked above");
        book.readd = readd.clone();
        let own_since = since(&mut book.changes, &self.me.identity, now, {
            !missing.is_empty() || !stale.is_empty()
        });
        let foreign_since = since(
            &mut book.changes,
            &peer,
            now,
            !foreign.is_empty() || !foreign_missing.is_empty(),
        );
        let own_due = own_since.is_some_and(|since| since + delay(my_rank) <= now);
        let foreign_due = foreign_since.is_some_and(|since| since + delay(ahead + my_rank) <= now);
        if self.busy(thread) {
            return self.pending(thread, &missing, effects);
        }
        let mut removes = Vec::new();
        let mut adds = Vec::new();
        if own_due {
            removes.extend(stale);
            for device in &missing {
                match self.pick_ticket(device, &meta.suite, now) {
                    Some(ticket) => adds.push((DeviceRef::new(&self.me.identity, device), ticket)),
                    None => self.pending_ask(thread, device, effects),
                }
            }
        } else {
            self.pending(thread, &missing, effects);
        }
        if foreign_due {
            removes.extend(foreign);
            for device in &foreign_missing {
                match self.pick_ticket(device, &meta.suite, now) {
                    Some(ticket) => adds.push((DeviceRef::new(&peer, device), ticket)),
                    None => self.pending_ask(thread, device, effects),
                }
            }
        }
        for (device, since) in &readd {
            let Some(old) = members.iter().find(|member| member.device == *device) else {
                continue;
            };
            let rank = match old.identity == self.me.identity {
                true => my_rank,
                false => ahead + my_rank,
            };
            if since + delay(rank) > now {
                continue;
            }
            match self.pick_ticket(device, &meta.suite, now) {
                Some(ticket) => {
                    removes.push(old.clone());
                    adds.push((old.clone(), ticket));
                }
                None => effects.ask_once(Ask::Tickets {
                    device: device.clone(),
                }),
            }
        }
        if removes.is_empty() && adds.is_empty() {
            return;
        }
        let op = match (adds.as_slice(), removes.as_slice()) {
            ([(added, _)], [removed]) if added == removed => Op::Readd {
                device: added.device.clone(),
            },
            _ => Op::Change {
                adds: adds
                    .iter()
                    .map(|(device, _)| device.device.clone())
                    .collect(),
                removes: removes.iter().map(|device| device.device.clone()).collect(),
            },
        };
        self.commit(thread, op, adds, removes, now, effects);
    }

    fn pending(&self, thread: &str, devices: &[DeviceKey], effects: &mut Effects) {
        for device in devices {
            effects.emit_once(Notice::DevicePending {
                thread: thread.to_string(),
                device: device.clone(),
            });
        }
    }

    fn pending_ask(&self, thread: &str, device: &str, effects: &mut Effects) {
        effects.ask_once(Ask::Tickets {
            device: device.to_string(),
        });
        effects.emit_once(Notice::DevicePending {
            thread: thread.to_string(),
            device: device.to_string(),
        });
    }

    /// puts a welcome to each new device, gated on the commit's ack when it has recipients (R4).
    pub(super) fn welcome(
        &mut self,
        effects: &mut Effects,
        welcome: &crate::seal::model::Envelope,
        new: &[DeviceRef],
        commits: Vec<u64>,
    ) {
        for device in new {
            if !self.target_allowed(&device.device) {
                continue;
            }
            let gate = match commits.first() {
                Some(commit) => Gate::AfterAck { commit: *commit },
                None => Gate::None,
            };
            let item = self.out_item(welcome, &device.device, DEFAULT_TTL_MS, gate);
            if !commits.is_empty() {
                self.book.gated.push(Gated {
                    commits: commits.clone(),
                    item: item.clone(),
                });
            }
            effects.put.push(item);
        }
    }

    /// a ticket of `device` for `suite` alive at `now`: a normal one first, the last resort after.
    pub(super) fn pick_ticket(&self, device: &str, suite: &str, now: u64) -> Option<StoredTicket> {
        let held = self.book.theirs.get(device)?;
        let alive = |ticket: &&StoredTicket| ticket.suite == suite && ticket.not_after_ms > now;
        held.tickets
            .iter()
            .filter(alive)
            .find(|ticket| !ticket.last_resort)
            .or_else(|| held.tickets.iter().filter(alive).find(|t| t.last_resort))
            .cloned()
    }

    /// a used normal ticket is gone for good (contracts 6.2 item 5); a last resort one stays.
    pub(super) fn consume_ticket(&mut self, device: &str, ticket: &StoredTicket) {
        if ticket.last_resort {
            return;
        }
        if let Some(held) = self.book.theirs.get_mut(device) {
            held.tickets.retain(|kept| kept.hash != ticket.hash);
        }
        Book::remember(&mut self.book.used, ticket.hash.clone(), USED_RING);
    }

    /// drops this device's tickets that were used or ran out, makes new ones below the refill
    /// mark, and asks to publish the whole set when it changed.
    pub(super) fn refill_into(&mut self, now: u64, effects: &mut Effects) {
        let before = self.book.mine.len();
        let device = &self.device;
        self.book.mine.retain(|ticket| {
            ticket.not_after_ms > now
                && unhex(&ticket.hash).is_some_and(|hash| device.holds_ticket(&hash))
        });
        let mut changed = self.book.mine.len() != before;
        let policy = self.options.tickets.clone();
        for suite in &policy.suites {
            for (last_resort, want, refill_below, lifetime_ms) in [
                (
                    false,
                    policy.per_suite,
                    policy.refill_below,
                    policy.lifetime_ms,
                ),
                (true, policy.last_resort, 1, policy.last_resort_lifetime_ms),
            ] {
                let held = self
                    .book
                    .mine
                    .iter()
                    .filter(|t| t.suite == *suite && t.last_resort == last_resort)
                    .count();
                if want == 0 || held >= refill_below.clamp(1, want) {
                    continue;
                }
                for _ in held..want {
                    match self.device.own_ticket(suite, last_resort, now, lifetime_ms) {
                        Ok(own) => {
                            changed = true;
                            self.book.mine.push(StoredTicket {
                                suite: own.ticket.suite,
                                last_resort,
                                not_after_ms: own.not_after_ms,
                                hash: hex(&own.hash),
                                bytes: own.ticket.bytes,
                            });
                        }
                        Err(error) => {
                            effects.errors.push(error);
                            break;
                        }
                    }
                }
            }
        }
        if changed {
            effects
                .ask
                .retain(|ask| !matches!(ask, Ask::Publish { .. }));
            effects.ask.push(Ask::Publish {
                bundle: self.bundle(now),
            });
        }
    }

    /// this device's ticket bundle as it stands, for a ticket exchange to hand out.
    pub fn bundle(&self, now: u64) -> TicketBundle {
        TicketBundle {
            v: 1,
            device: self.me.device.clone(),
            identity: self.me.identity.clone(),
            created_at: now,
            tickets: self
                .book
                .mine
                .iter()
                .map(|ticket| BundleTicket {
                    suite: ticket.suite.clone(),
                    kind: if ticket.last_resort {
                        TicketKind::LastResort
                    } else {
                        TicketKind::Normal
                    },
                    bytes: ticket.bytes.clone(),
                })
                .collect(),
            key_statements: Vec::new(),
            resync: self.book.resync.iter().cloned().collect(),
        }
    }
}

/// when the change of `identity` was first seen, recorded now; forgotten once it is gone.
fn since(
    changes: &mut BTreeMap<IdentityKey, u64>,
    identity: &str,
    now: u64,
    changed: bool,
) -> Option<u64> {
    if !changed {
        changes.remove(identity);
        return None;
    }
    Some(*changes.entry(identity.to_string()).or_insert(now))
}
