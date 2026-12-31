//! the persisted state of one device (contracts 3.5): the manager's book as json, then the mls
//! storage bytes. `[version, json length (u32 be), json, mls]`; the peer core never parses it.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::{Deserialize, Serialize};

use super::types::{b64, AllowedDevices, DeviceKey, HeldItem, IdentityKey, OutId, OutItem, DAY_MS};
use crate::seal::device::MergeRecord;
use crate::seal::error::SealError;
use crate::seal::suite::LIBRARY;
use zeroize::{Zeroize, Zeroizing};

const VERSION: u8 = 2;
pub(super) const MAX_SENT_PER_THREAD: usize = 64;
pub(super) const MAX_SENT_BYTES_PER_THREAD: usize = 256 * 1024;
/// item ids remembered for dedupe (D13).
pub(super) const SEEN_RING: usize = 4096;
/// hashes of others' tickets already used, so a resent bundle cannot bring one back.
pub(super) const USED_RING: usize = 1024;
pub(super) const MAX_ORPHANS: usize = 256;
pub(super) const MAX_ORPHAN_BYTES: usize = 8 * 1024 * 1024;
/// the most devices holding live tickets issued by this device; one more gets the shared last
/// resort only (reusable, so its welcome still works). an expired ticket takes no place, and the
/// normal tickets kept (live or in their grace) never pass this many devices' worth: the oldest
/// expired one is dropped to make room. with the default policy (one ticket per suite for
/// mls-pq-1 and mls-1, about 18 KB of state per device) that is about 4.6 MB; with full orphans,
/// spent ring and resync list the state measured 15.9 MB of the 16 MiB
/// `SealOptions::max_state_bytes` (`worst_case_state_fits_the_cap`).
pub(super) const MAX_ISSUED_DEVICES: usize = 256;
/// hashes of this device's normal tickets that were used, expired or dropped, with the device
/// each was issued to: a welcome naming one can still be traced to that device (D49).
pub(super) const SPENT_RING: usize = 1024;
/// R5 asks of this device: kept at most a week, at most this many, and at most
/// `MAX_RESYNC_PER_FRIEND` traced to one identity (D49).
pub(super) const RESYNC_TTL_MS: u64 = 7 * DAY_MS;
pub(super) const MAX_RESYNC: usize = 64;
pub(super) const MAX_RESYNC_PER_FRIEND: usize = 8;
/// a device is added again to one thread at most this many times a day (D48).
pub(super) const MAX_READDS_PER_DAY: usize = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Book {
    pub v: u8,
    pub library: String,
    /// thread id (hex) to what the manager knows beside the mls group.
    pub threads: BTreeMap<String, ThreadBook>,
    /// the active devices of each identity, as last given by `on_devices`.
    pub devices: BTreeMap<IdentityKey, BTreeSet<DeviceKey>>,
    pub theirs: BTreeMap<DeviceKey, TheirTickets>,
    pub used: VecDeque<String>,
    pub mine: Vec<StoredTicket>,
    pub orphans: Vec<Orphan>,
    pub dropped_orphans: u64,
    pub seen: VecDeque<String>,
    /// welcomes waiting for a commit's ack.
    pub gated: Vec<Gated>,
    pub next_out: OutId,
    pub rng_counter: u64,
    /// the allowed set last given (`on_items`, `on_tickets`): what `tick` opens held commits
    /// and orphans with.
    #[serde(default)]
    pub allowed: AllowedDevices,
    /// this device's commits (R4), at most one in flight per thread.
    #[serde(default)]
    pub intents: Vec<Intent>,
    #[serde(default)]
    pub next_intent: u64,
    /// threads this device lost and asks to be added to again (R5), with when and for whom;
    /// sent in every bundle. replaces the uncapped `resync` set of older books (dropped on load).
    #[serde(default)]
    pub resync_asks: BTreeMap<String, ResyncAsk>,
    /// own application messages that may need to be sealed again (R8).
    #[serde(default)]
    pub sent: Vec<SentMessage>,
    #[serde(default)]
    pub spent: VecDeque<SpentTicket>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ResyncAsk {
    pub at: u64,
    /// the identity the ask is counted against: the thread's peer, the identity of the device
    /// whose ticket a refused welcome named, or empty when nothing traces it (an unknown
    /// thread's orphan).
    pub by: IdentityKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct SpentTicket {
    pub hash: String,
    pub issued_to: DeviceKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ThreadBook {
    pub peer: IdentityKey,
    /// the current state id and the retained ancestors, oldest first.
    #[serde(default)]
    pub lineage: Vec<String>,
    /// removed from it, or the friend has no devices left (plan 2.5), or lost (R5).
    pub archived: bool,
    /// R1: when this device first saw each identity's devices in the thread differ from the
    /// device log; the ranks count from here.
    #[serde(default)]
    pub changes: BTreeMap<IdentityKey, u64>,
    /// R5: devices that asked to be added again, and when this device first saw the ask.
    #[serde(default)]
    pub readd: BTreeMap<DeviceKey, u64>,
    /// D48: when this device first saw each member in the thread (since its last add); a device
    /// added again is sent only what was sealed from then on.
    #[serde(default)]
    pub joined: BTreeMap<DeviceKey, u64>,
    /// D48: when this device added each device again, within the last day.
    #[serde(default)]
    pub readds: BTreeMap<DeviceKey, Vec<u64>>,
    /// when the thread first needed a re-key to the current suite (R1 ranks count from here).
    #[serde(default)]
    pub rekey_since: Option<u64>,
    /// when an item of this thread was first held back for a missed commit (R5).
    #[serde(default)]
    pub behind_since: Option<u64>,
    /// records that can restore each retained ancestor state.
    #[serde(default)]
    pub records: Vec<RevertRecord>,
    /// commits discarded by R3, retained so dependent commits can be classified.
    #[serde(default)]
    pub rejected: Vec<RejectedCommit>,
    #[serde(default)]
    pub rejected_ids: Vec<String>,
    #[serde(default)]
    pub expired_ids: Vec<String>,
    /// the attempts of a superseded intent, carried to the one rebuilt in its place.
    #[serde(default)]
    pub attempts: u32,
    /// a self-update that gave up waits for this (R2: rotation is never urgent).
    #[serde(default)]
    pub rotate_after: u64,
    /// a membership commit failed: nothing is rebuilt from `tick` until new input arrives.
    #[serde(default)]
    pub stalled: bool,
}

impl ThreadBook {
    pub fn new(peer: &str) -> Self {
        Self {
            peer: peer.to_string(),
            lineage: Vec::new(),
            archived: false,
            changes: BTreeMap::new(),
            readd: BTreeMap::new(),
            joined: BTreeMap::new(),
            readds: BTreeMap::new(),
            rekey_since: None,
            behind_since: None,
            records: Vec::new(),
            rejected: Vec::new(),
            rejected_ids: Vec::new(),
            expired_ids: Vec::new(),
            attempts: 0,
            rotate_after: 0,
            stalled: false,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct RevertRecord {
    pub state_id: String,
    pub parent_id: String,
    pub created_at: u64,
    pub undo: ThreadUndo,
    pub record: MergeRecord,
}

impl std::fmt::Debug for RevertRecord {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RevertRecord")
            .field("state_id", &"[redacted]")
            .field("parent_id", &"[redacted]")
            .field("created_at", &self.created_at)
            .field("record", &self.record)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ThreadUndo {
    archived: bool,
    changes: BTreeMap<IdentityKey, u64>,
    readd: BTreeMap<DeviceKey, u64>,
    #[serde(default)]
    joined: BTreeMap<DeviceKey, u64>,
    rekey_since: Option<u64>,
    behind_since: Option<u64>,
    attempts: u32,
    rotate_after: u64,
    stalled: bool,
}

impl ThreadUndo {
    pub fn capture(book: &ThreadBook) -> Self {
        Self {
            archived: book.archived,
            changes: book.changes.clone(),
            readd: book.readd.clone(),
            joined: book.joined.clone(),
            rekey_since: book.rekey_since,
            behind_since: book.behind_since,
            attempts: book.attempts,
            rotate_after: book.rotate_after,
            stalled: book.stalled,
        }
    }

    pub fn restore(&self, book: &mut ThreadBook) {
        book.archived = self.archived;
        book.changes = self.changes.clone();
        book.readd = self.readd.clone();
        book.joined = self.joined.clone();
        book.rekey_since = self.rekey_since;
        book.behind_since = self.behind_since;
        book.attempts = self.attempts;
        book.rotate_after = self.rotate_after;
        book.stalled = self.stalled;
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct RejectedCommit {
    pub state_id: String,
    pub parent_id: String,
    pub item: HeldItem,
}

impl std::fmt::Debug for RejectedCommit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RejectedCommit")
            .field("state_id", &"[redacted]")
            .field("parent_id", &"[redacted]")
            .field("item_id", &self.item.id)
            .finish()
    }
}

/// R4. the first successful ack, or an item built on the commit, merges the staged intent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Intent {
    pub id: u64,
    pub thread: String,
    pub op: Op,
    pub built_on_epoch: u64,
    pub state: IntentState,
    pub attempts: u32,
    pub next_try_at: u64,
    pub hash: String,
    /// the commit envelope, put again to a target whose put failed.
    #[serde(with = "b64")]
    pub commit: Vec<u8>,
    pub suite: String,
    pub outs: Vec<IntentOut>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Op {
    /// adds and removes of devices (R1).
    Change {
        adds: Vec<DeviceKey>,
        removes: Vec<DeviceKey>,
    },
    /// R2.
    SelfUpdate,
    /// R5: remove the device's old leaf and add it from a new ticket.
    Readd { device: DeviceKey },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum IntentState {
    /// built and pending in the library; no relay has taken it yet.
    Staged,
    /// a smaller-hash commit won; rebuilt at `next_try_at`.
    Superseded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct IntentOut {
    pub out: OutId,
    pub target: DeviceKey,
    pub tries: u32,
    pub retry_at: Option<u64>,
    pub done: bool,
    pub given_up: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct TheirTickets {
    pub identity: IdentityKey,
    pub tickets: Vec<StoredTicket>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct StoredTicket {
    pub suite: String,
    pub last_resort: bool,
    pub not_after_ms: u64,
    pub hash: String,
    #[serde(with = "b64")]
    pub bytes: Vec<u8>,
    /// one of this device's normal tickets: the only device it is ever handed to. `None` on a
    /// last resort ticket, on a ticket held of another device, and on a normal ticket made
    /// before tickets were issued per device (kept until it runs out, never handed out again).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issued_to: Option<DeviceKey>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Orphan {
    pub item: HeldItem,
    pub seen_at: u64,
    #[serde(default)]
    pub wait_for: Option<DeviceKey>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct SentMessage {
    pub thread: String,
    pub state_id: String,
    pub content_type: String,
    #[serde(with = "b64")]
    pub body: Vec<u8>,
    pub at: u64,
    /// the time the readers it was last sealed for had all joined `thread`; `at` when absent. an
    /// R8 re-seal in the same thread keeps it, a move that reached every member takes the newest
    /// join there. D48: a re-added device gets it again only when this is at or after it joined.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sealed_at: Option<u64>,
}

impl std::fmt::Debug for SentMessage {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SentMessage")
            .field("thread", &"[redacted]")
            .field("state_id", &"[redacted]")
            .field("content_type", &self.content_type)
            .field("body", &format!("[redacted; {} bytes]", self.body.len()))
            .field("at", &self.at)
            .finish()
    }
}

impl Drop for SentMessage {
    fn drop(&mut self) {
        self.content_type.zeroize();
        self.body.zeroize();
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Gated {
    /// every out of the commit; a successful ack of any of them releases the item.
    pub commits: Vec<OutId>,
    pub item: OutItem,
}

impl Book {
    pub fn new() -> Self {
        Self {
            v: VERSION,
            library: LIBRARY.to_string(),
            threads: BTreeMap::new(),
            devices: BTreeMap::new(),
            theirs: BTreeMap::new(),
            used: VecDeque::new(),
            mine: Vec::new(),
            orphans: Vec::new(),
            dropped_orphans: 0,
            seen: VecDeque::new(),
            gated: Vec::new(),
            next_out: 1,
            rng_counter: 0,
            allowed: AllowedDevices::default(),
            intents: Vec::new(),
            next_intent: 1,
            resync_asks: BTreeMap::new(),
            sent: Vec::new(),
            spent: VecDeque::new(),
        }
    }

    pub fn encode(&self, mls: &[u8]) -> Vec<u8> {
        let json = Zeroizing::new(serde_json::to_vec(self).expect("the book always serializes"));
        let mut out = Vec::with_capacity(5 + json.len() + mls.len());
        out.push(VERSION);
        out.extend_from_slice(&(json.len() as u32).to_be_bytes());
        out.extend_from_slice(&json);
        out.extend_from_slice(mls);
        out
    }

    pub fn decode(blob: &[u8]) -> Result<(Self, &[u8]), SealError> {
        let (&version, rest) = blob.split_first().ok_or(SealError::MalformedEnvelope)?;
        let (len, rest) = rest
            .split_at_checked(4)
            .ok_or(SealError::MalformedEnvelope)?;
        let len = u32::from_be_bytes(len.try_into().expect("four bytes")) as usize;
        let (json, mls) = rest
            .split_at_checked(len)
            .ok_or(SealError::MalformedEnvelope)?;
        if version != VERSION {
            return Err(SealError::MalformedEnvelope);
        }
        let book: Self = serde_json::from_slice(json).map_err(|_| SealError::MalformedEnvelope)?;
        if book.v != VERSION {
            return Err(SealError::MalformedEnvelope);
        }
        Ok((book, mls))
    }

    /// R5 with D49: asks to be added to `thread` again, counted against `by`. an ask already
    /// there keeps its time (a flood cannot keep it alive); past the caps the oldest of `by`, then
    /// the oldest of all, is dropped.
    pub fn ask_resync(&mut self, thread: &str, by: &str, now: u64) {
        self.expire_resync(now);
        if self.resync_asks.contains_key(thread) {
            return;
        }
        self.resync_asks.insert(
            thread.to_string(),
            ResyncAsk {
                at: now,
                by: by.to_string(),
            },
        );
        let oldest = |asks: &BTreeMap<String, ResyncAsk>, by: Option<&str>| {
            asks.iter()
                .filter(|(_, ask)| by.is_none_or(|by| ask.by == by))
                .min_by_key(|(thread, ask)| (ask.at, (*thread).clone()))
                .map(|(thread, _)| thread.clone())
        };
        while self.resync_asks.values().filter(|ask| ask.by == by).count() > MAX_RESYNC_PER_FRIEND {
            let Some(thread) = oldest(&self.resync_asks, Some(by)) else {
                break;
            };
            self.resync_asks.remove(&thread);
        }
        while self.resync_asks.len() > MAX_RESYNC {
            let Some(thread) = oldest(&self.resync_asks, None) else {
                break;
            };
            self.resync_asks.remove(&thread);
        }
    }

    pub fn expire_resync(&mut self, now: u64) {
        self.resync_asks
            .retain(|_, ask| ask.at.saturating_add(RESYNC_TTL_MS) > now);
    }

    /// the threads asked for in a bundle made at `now`.
    pub fn resync_list(&self, now: u64) -> Vec<String> {
        self.resync_asks
            .iter()
            .filter(|(_, ask)| ask.at.saturating_add(RESYNC_TTL_MS) > now)
            .map(|(thread, _)| thread.clone())
            .collect()
    }

    /// the device one of this device's normal tickets was issued to, by the ticket's hash (hex).
    pub fn issued_to(&self, hash: &str) -> Option<&DeviceKey> {
        self.mine
            .iter()
            .filter(|ticket| ticket.hash == hash)
            .find_map(|ticket| ticket.issued_to.as_ref())
            .or_else(|| {
                self.spent
                    .iter()
                    .find(|spent| spent.hash == hash)
                    .map(|spent| &spent.issued_to)
            })
    }

    /// remembers a normal ticket of this device that is gone from `mine`.
    pub fn spend(&mut self, ticket: &StoredTicket) {
        let Some(issued_to) = ticket.issued_to.clone() else {
            return;
        };
        self.spent.push_back(SpentTicket {
            hash: ticket.hash.clone(),
            issued_to,
        });
        while self.spent.len() > SPENT_RING {
            self.spent.pop_front();
        }
    }

    pub fn remember(ring: &mut VecDeque<String>, id: String, cap: usize) {
        ring.push_back(id);
        while ring.len() > cap {
            ring.pop_front();
        }
    }

    /// keeps an orphan, dropping (and counting) the oldest past the caps of contracts 6.4.
    pub fn orphan(&mut self, item: HeldItem, now: u64, wait_for: Option<DeviceKey>) {
        if self.orphans.iter().any(|orphan| orphan.item.id == item.id) {
            return;
        }
        self.orphans.push(Orphan {
            item,
            seen_at: now,
            wait_for,
        });
        let bytes =
            |orphans: &[Orphan]| orphans.iter().map(|o| o.item.payload.len()).sum::<usize>();
        while self.orphans.len() > MAX_ORPHANS || bytes(&self.orphans) > MAX_ORPHAN_BYTES {
            self.orphans.remove(0);
            self.dropped_orphans += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::types::Via;
    use super::*;
    use crate::seal::{DeviceSeed, Seal, SealOptions, SealRng};

    const START: u64 = 1_700_000_000_000;

    #[test]
    fn the_resync_list_keeps_its_caps_and_expires() {
        let mut book = Book::new();
        for n in 0..3 * MAX_RESYNC_PER_FRIEND {
            book.ask_resync(&format!("flood-{n:02}"), "mallory", START + n as u64);
        }
        assert_eq!(book.resync_asks.len(), MAX_RESYNC_PER_FRIEND);
        assert!(
            book.resync_asks.contains_key("flood-23") && !book.resync_asks.contains_key("flood-15"),
            "the oldest of one friend go first"
        );
        let at = book.resync_asks["flood-23"].at;
        book.ask_resync("flood-23", "mallory", START + 999);
        assert_eq!(
            book.resync_asks["flood-23"].at, at,
            "asking again keeps the first time"
        );
        for n in 0..2 * MAX_RESYNC {
            book.ask_resync(
                &format!("t-{n:03}"),
                &format!("friend-{}", n % 32),
                START + 100 + n as u64,
            );
        }
        assert_eq!(book.resync_asks.len(), MAX_RESYNC);
        assert!(
            !book.resync_asks.contains_key("flood-23"),
            "the oldest of all go past the total"
        );
        assert_eq!(
            book.resync_list(START + RESYNC_TTL_MS + 99).len(),
            MAX_RESYNC
        );
        book.expire_resync(START + 100 + RESYNC_TTL_MS + 2 * MAX_RESYNC as u64);
        assert!(
            book.resync_asks.is_empty() && book.resync_list(START + RESYNC_TTL_MS + 400).is_empty()
        );
    }

    /// D50: the most state this device keeps for others, at the default policy: every device
    /// slot issued twice over (live tickets and the expired ones in their grace, which the cap
    /// evicts), the spent ring full, the orphans at `MAX_ORPHAN_BYTES` and the resync list full.
    /// slow (about four minutes in a debug build): `cargo test ... worst_case -- --ignored`.
    #[test]
    #[ignore = "slow; run with --ignored when a cap or the ticket policy changes"]
    fn worst_case_state_fits_the_cap() {
        let me = DeviceSeed {
            seed: [7; 32],
            identity: "alice".into(),
        };
        let options = SealOptions::default();
        let cap = options.max_state_bytes;
        let mut seal = Seal::new(None, me, options, SealRng::Seeded([9; 32])).unwrap();
        let size = |seal: &Seal| seal.book.encode(&seal.device.export_state()).len();
        let base = size(&seal);
        let normal = |seal: &Seal| seal.book.mine.iter().filter(|t| !t.last_resort).count();
        let mut now = START;
        for round in 0..4 {
            for n in 0..=MAX_ISSUED_DEVICES {
                let device = format!("ed25519-v1:{round:02x}{n:062x}");
                let effects = seal.issue(&device, now);
                assert!(effects.errors.is_empty(), "{:?}", effects.errors);
            }
            assert_eq!(
                normal(&seal),
                MAX_ISSUED_DEVICES * 2,
                "one past the cap gets none"
            );
            // the next round finds these expired but still in their grace
            now += seal.options.tickets.lifetime_ms + 1;
        }
        assert_eq!(seal.book.spent.len(), SPENT_RING);
        let tickets = size(&seal);
        for n in 0..MAX_ORPHANS {
            let payload = vec![n as u8; MAX_ORPHAN_BYTES / MAX_ORPHANS];
            let item = HeldItem {
                id: format!("{n:064x}"),
                kind: "mls".into(),
                suite: "mls-pq-1".into(),
                target: format!("device:ed25519-v1:{n:064x}"),
                slot: None,
                payload,
                received_at: now,
                via: Via::Relay {
                    peer: format!("ed25519-v1:{n:064x}"),
                },
            };
            seal.book
                .orphan(item, now, Some(format!("ed25519-v1:{n:064x}")));
        }
        assert_eq!(seal.book.dropped_orphans, 0);
        let orphans = size(&seal);
        for n in 0..MAX_RESYNC {
            seal.book.ask_resync(
                &format!("{n:032x}"),
                &format!("ed25519-v1:{:064x}", n / 8),
                now,
            );
        }
        let total = size(&seal);
        println!(
            "worst case: base {base}, tickets {} ({} per ticket), orphans {}, resync {}, total {total} of {cap}",
            tickets - base,
            (tickets - base) / (MAX_ISSUED_DEVICES * 2),
            orphans - tickets,
            total - orphans,
        );
        assert!(total <= cap, "{total} > {cap}");
    }
}
