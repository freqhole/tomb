//! the seal manager (contracts 6.1): one device's sealed threads behind plain data in and
//! [`Effects`] out. no clock, no network, no storage: `now` is passed in, the effects say what to
//! hand over, and `Effects.state` is the whole state to persist before anything leaves (6.2).
//!
//! the committer rules R1 to R8 of contracts 6.6 are implemented in the manager modules. `now` is
//! injected throughout; the manager only returns effects and does not contact peers or relays.

mod book;
mod intents;
mod items;
mod json;
mod members;
mod send;
mod settle;
mod tick;
pub(crate) mod types;

pub use types::{
    AckResult, AllowedDevices, Ask, Audience, BundleTicket, Delivery, DeviceKey, DeviceSeed,
    Effects, Gate, HeldItem, IdentityKey, IntentPolicy, Notice, OutId, OutItem, PendingDevice,
    RotationOptions, SealOptions, SealRng, SealView, SendOptions, StateBlob, ThreadView,
    TicketBundle, TicketKind, TicketPolicy, Via, DEFAULT_TTL_MS,
};

use std::collections::BTreeSet;
use zeroize::Zeroizing;

use book::Book;

use super::device::Device;
use super::error::SealError;
use super::model::{hex, unhex, DeviceRef, Envelope};
use super::suite;

/// the relay kind of every item the manager puts (the "haruspex:mls" row of the kinds registry).
pub const MLS_KIND: &str = "haruspex:mls";

pub struct Seal {
    device: Device,
    me: DeviceRef,
    options: SealOptions,
    rng: SealRng,
    book: Book,
    /// the last state handed out (or loaded): `Effects.state` is set when the new one differs.
    last: Zeroizing<Vec<u8>>,
    needs_initial_state: bool,
    operation_active: bool,
}

impl Seal {
    /// `rng` is the manager's own randomness (thread ids): `Seeded` in tests.
    pub fn new(
        state: Option<StateBlob>,
        me: DeviceSeed,
        options: SealOptions,
        rng: SealRng,
    ) -> Result<Seal, SealError> {
        suite::lookup(&options.current_suite)?;
        let device =
            Device::from_seed(&me.seed, &me.identity)?.with_retention(options.retention_epochs);
        let needs_initial_state = state.as_ref().is_some_and(|blob| blob.first() == Some(&1));
        let book = match &state {
            Some(blob) if blob.first() == Some(&1) => Book::new(),
            Some(blob) => {
                let (book, mls) = Book::decode(blob)?;
                device.import_state(mls)?;
                book
            }
            None => Book::new(),
        };
        let last = if needs_initial_state {
            book.encode(&device.export_state())
        } else {
            state.unwrap_or_else(|| book.encode(&device.export_state()))
        };
        Ok(Seal {
            me: device.device_ref().clone(),
            device,
            options,
            rng,
            book,
            last: Zeroizing::new(last),
            needs_initial_state,
            operation_active: false,
        })
    }

    pub fn device_ref(&self) -> &DeviceRef {
        &self.me
    }

    pub fn on_devices(
        &mut self,
        identity: &IdentityKey,
        active: &BTreeSet<DeviceKey>,
        now: u64,
    ) -> Effects {
        self.begin_operation();
        let effects = self.devices_changed(identity, active, now);
        self.finish(effects, now)
    }

    pub fn on_tickets(
        &mut self,
        bundle: TicketBundle,
        allowed: &AllowedDevices,
        now: u64,
    ) -> Effects {
        self.begin_operation();
        let effects = self.tickets_received(bundle, allowed, now);
        self.finish(effects, now)
    }

    pub fn send(
        &mut self,
        to: Audience,
        content_type: &str,
        body: &[u8],
        opts: SendOptions,
        now: u64,
    ) -> Effects {
        self.begin_operation();
        let effects = self.send_to(to, content_type, body, opts, now);
        self.finish(effects, now)
    }

    pub fn on_items(
        &mut self,
        items: Vec<HeldItem>,
        allowed: &AllowedDevices,
        now: u64,
    ) -> Effects {
        self.begin_operation();
        let effects = self.items_received(items, allowed, now);
        self.finish(effects, now)
    }

    /// a successful ack of a commit releases its gated welcomes and merges it; a failed or
    /// refused one is retried or fails the intent (R4).
    pub fn on_ack(&mut self, out: OutId, result: AckResult, now: u64) -> Effects {
        self.begin_operation();
        let mut effects = Effects::default();
        if matches!(
            result,
            AckResult::Stored | AckResult::Duplicate | AckResult::Delivered
        ) {
            let (released, kept) = std::mem::take(&mut self.book.gated)
                .into_iter()
                .partition(|gated| gated.commits.contains(&out));
            self.book.gated = kept;
            for gated in released {
                let mut item: OutItem = gated.item;
                if !self.target_allowed(&item.target) {
                    continue;
                }
                item.gate = Gate::None;
                effects.put.push(item);
            }
        }
        self.intent_acked(out, &result, now, &mut effects);
        self.finish(effects, now)
    }

    /// the ticket bundle for `device` alone (its own normal tickets, reissued until used, and the
    /// shared last resort); the bundle is the effects' `Ask::Publish`, handed out only once the
    /// state is stored.
    pub fn issue(&mut self, device: &DeviceKey, now: u64) -> Effects {
        self.begin_operation();
        let mut effects = Effects::default();
        self.issue_to(device, now, &mut effects);
        self.finish(effects, now)
    }

    /// in the order of contracts 6.3: retention expiry, takeover (R1), lazy rotation (R2),
    /// re-key to the current suite, ticket refill, expiry, behind timeouts (R5).
    pub fn tick(&mut self, now: u64) -> Effects {
        self.begin_operation();
        let effects = self.ticked(now);
        self.finish(effects, now)
    }

    pub(crate) fn thread_peer(&self, thread: &str) -> Option<&str> {
        self.book.threads.get(thread).map(|book| book.peer.as_str())
    }

    pub fn snapshot(&self) -> SealView {
        let primaries: BTreeSet<String> = self
            .book
            .threads
            .values()
            .filter_map(|book| self.primary(&book.peer))
            .collect();
        let threads = self
            .book
            .threads
            .iter()
            .map(|(id, book)| {
                let thread = unhex(id).unwrap_or_default();
                let meta = self.device.thread_meta(&thread);
                ThreadView {
                    thread: id.clone(),
                    peer: book.peer.clone(),
                    suite: meta.as_ref().map(|m| m.suite.clone()).unwrap_or_default(),
                    epoch: self.device.epoch(&thread),
                    members: self.device.members(&thread).unwrap_or_default(),
                    superseded_by: meta.and_then(|m| m.superseded_by).map(|t| hex(&t)),
                    archived: book.archived,
                    primary: primaries.contains(id),
                    behind: book.behind_since.is_some(),
                }
            })
            .collect();
        SealView {
            me: self.me.clone(),
            threads,
            pending_devices: self
                .book
                .threads
                .keys()
                .flat_map(|thread| self.pending_devices(thread))
                .collect(),
            tickets: self
                .book
                .theirs
                .iter()
                .map(|(device, held)| (device.clone(), held.tickets.len()))
                .collect(),
            orphans: self.book.orphans.len(),
            dropped_orphans: self.book.dropped_orphans,
            gated: self.book.gated.len(),
            intents: self.book.intents.len(),
            held_commits: 0,
        }
    }

    /// the active devices of the thread's two identities that are not members yet.
    pub fn pending_devices(&self, thread: &str) -> Vec<PendingDevice> {
        let Some(book) = self.book.threads.get(thread).filter(|book| !book.archived) else {
            return Vec::new();
        };
        let Ok(members) = unhex(thread)
            .ok_or(SealError::UnknownThread)
            .and_then(|id| self.device.members(&id))
        else {
            return Vec::new();
        };
        [&self.me.identity, &book.peer]
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .flat_map(|identity| {
                self.active(identity)
                    .into_iter()
                    .map(move |device| DeviceRef::new(identity, device))
            })
            .filter(|device| !members.contains(device))
            .map(|device| PendingDevice {
                thread: thread.to_string(),
                device,
            })
            .collect()
    }

    /// persists: sets `state` when anything changed, or refuses the whole change past the cap.
    fn finish(&mut self, mut effects: Effects, now: u64) -> Effects {
        debug_assert!(self.operation_active);
        self.resend_sent(now, &mut effects);
        let blob = Zeroizing::new(self.book.encode(&self.device.export_state()));
        if blob.as_slice() == self.last.as_slice() && !self.needs_initial_state {
            self.operation_active = false;
            return effects;
        }
        if blob.len() > self.options.max_state_bytes {
            if let Ok((book, mls)) = Book::decode(&self.last) {
                if self.device.import_state(mls).is_ok() {
                    self.book = book;
                }
            }
            self.operation_active = false;
            return Effects::fail(SealError::StateTooLarge);
        }
        self.last = Zeroizing::new(blob.to_vec());
        self.needs_initial_state = false;
        effects.state = Some(blob.to_vec());
        self.operation_active = false;
        effects
    }

    fn begin_operation(&mut self) {
        debug_assert!(
            !self.operation_active,
            "device operations must be serialized"
        );
        self.operation_active = true;
    }

    /// the active devices of an identity as last given; this device alone for its own identity
    /// before the first `on_devices`.
    fn active(&self, identity: &str) -> BTreeSet<DeviceKey> {
        match self.book.devices.get(identity) {
            Some(active) => active.clone(),
            None if identity == self.me.identity => BTreeSet::from([self.me.device.clone()]),
            None => BTreeSet::new(),
        }
    }

    /// what `open` and `add` accept: the caller's allowed set, minus any device `on_devices`
    /// has since removed (a removal applies at once, contracts 6.3).
    fn allowed_refs(&self, allowed: &AllowedDevices) -> Vec<DeviceRef> {
        allowed
            .refs()
            .into_iter()
            .filter(|device| {
                self.book
                    .devices
                    .get(&device.identity)
                    .is_none_or(|active| active.contains(&device.device))
            })
            .collect()
    }

    /// the devices `on_devices` has given, as an allowed set (for adds this device commits).
    fn known_allowed(&self) -> Vec<DeviceRef> {
        let mut identities: BTreeSet<&String> = self.book.devices.keys().collect();
        identities.insert(&self.me.identity);
        identities
            .into_iter()
            .flat_map(|identity| {
                self.active(identity)
                    .into_iter()
                    .map(move |device| DeviceRef::new(identity, device))
            })
            .collect()
    }

    fn target_allowed(&self, device: &str) -> bool {
        self.known_allowed()
            .iter()
            .any(|known| known.device == device)
    }

    /// D9: the live thread with the friend with the smallest id.
    fn primary(&self, peer: &str) -> Option<String> {
        self.book
            .threads
            .iter()
            .filter(|(_, book)| book.peer == peer && !book.archived)
            .map(|(id, _)| id)
            .find(|id| {
                unhex(id).is_some_and(|thread| {
                    self.device
                        .thread_meta(&thread)
                        .is_some_and(|meta| meta.superseded_by.is_none())
                        && self.device.epoch(&thread).is_some()
                })
            })
            .cloned()
    }

    /// 16 bytes from the injected source (D10).
    fn random16(&mut self) -> Result<[u8; 16], SealError> {
        match self.rng {
            SealRng::Provider => self.device.random16(),
            SealRng::Seeded(seed) => {
                let counter = self.book.rng_counter;
                self.book.rng_counter += 1;
                let hash = blake3::keyed_hash(&seed, &counter.to_be_bytes());
                Ok(hash.as_bytes()[..16].try_into().expect("sixteen bytes"))
            }
        }
    }

    fn out_item(&mut self, envelope: &Envelope, target: &str, ttl_ms: u64, gate: Gate) -> OutItem {
        let out = self.book.next_out;
        self.book.next_out += 1;
        OutItem {
            out,
            kind: MLS_KIND.to_string(),
            suite: envelope.suite.clone(),
            target: target.to_string(),
            slot: None,
            ttl_ms,
            payload: envelope.to_bytes(),
            gate,
        }
    }

    /// puts one envelope to each of `targets` (the same bytes), returning the out ids.
    fn put_to(
        &mut self,
        effects: &mut Effects,
        envelope: &Envelope,
        targets: &[DeviceRef],
        ttl_ms: u64,
    ) -> Vec<OutId> {
        let me = self.me.clone();
        let allowed = self.known_allowed();
        targets
            .iter()
            .filter(|target| **target != me && allowed.contains(target))
            .map(|target| {
                let item = self.out_item(envelope, &target.device, ttl_ms, Gate::None);
                effects.put.push(item.clone());
                item.out
            })
            .collect()
    }
}
