//! the persisted state of one device (contracts 3.5): the manager's book as json, then the mls
//! storage bytes. `[version, json length (u32 be), json, mls]`; the peer core never parses it.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use serde::{Deserialize, Serialize};

use super::types::{b64, AllowedDevices, DeviceKey, HeldItem, IdentityKey, OutId, OutItem};
use crate::seal::error::SealError;
use crate::seal::suite::LIBRARY;

const VERSION: u8 = 2;
/// item ids remembered for dedupe (D13).
pub(super) const SEEN_RING: usize = 4096;
/// hashes of others' tickets already used, so a resent bundle cannot bring one back.
pub(super) const USED_RING: usize = 1024;
pub(super) const MAX_ORPHANS: usize = 256;
pub(super) const MAX_ORPHAN_BYTES: usize = 8 * 1024 * 1024;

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
    /// commits of others held for their settle window (R3, contracts 6.5 `pending_commits`).
    #[serde(default)]
    pub held: Vec<HeldCommit>,
    /// threads this device lost and asks to be added to again (R5); sent in every bundle.
    #[serde(default)]
    pub resync: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct ThreadBook {
    pub peer: IdentityKey,
    /// removed from it, or the friend has no devices left (plan 2.5), or lost (R5).
    pub archived: bool,
    /// R1: when this device first saw each identity's devices in the thread differ from the
    /// device log; the ranks count from here.
    #[serde(default)]
    pub changes: BTreeMap<IdentityKey, u64>,
    /// R5: devices that asked to be added again, and when this device first saw the ask.
    #[serde(default)]
    pub readd: BTreeMap<DeviceKey, u64>,
    /// when the thread first needed a re-key to the current suite (R1 ranks count from here).
    #[serde(default)]
    pub rekey_since: Option<u64>,
    /// when an item of this thread was first held back for a missed commit (R5).
    #[serde(default)]
    pub behind_since: Option<u64>,
    /// the last commit merged here (R3: a smaller one for the same epoch later is a fork).
    #[serde(default)]
    pub merged: Option<Merged>,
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
            archived: false,
            changes: BTreeMap::new(),
            readd: BTreeMap::new(),
            rekey_since: None,
            behind_since: None,
            merged: None,
            attempts: 0,
            rotate_after: 0,
            stalled: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Merged {
    pub epoch: u64,
    pub hash: String,
}

/// a commit of another member for this device's current epoch, waiting for the settle window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct HeldCommit {
    pub item: HeldItem,
    pub thread: String,
    pub epoch: u64,
    /// blake3 of the mls message (R3), hex.
    pub hash: String,
    pub seen_at: u64,
}

/// R4. `Settling` starts at the first successful ack (the contracts' `Sent`): the two coincide.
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
    Settling {
        until: u64,
    },
    /// a smaller-hash commit won; rebuilt at `next_try_at`.
    Superseded,
    /// merged; kept only while a put of it is still being retried.
    Merged,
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
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Orphan {
    pub item: HeldItem,
    pub seen_at: u64,
    #[serde(default)]
    pub wait_for: Option<DeviceKey>,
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
            held: Vec::new(),
            resync: BTreeSet::new(),
        }
    }

    pub fn encode(&self, mls: &[u8]) -> Vec<u8> {
        let json = serde_json::to_vec(self).expect("the book always serializes");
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
