//! the plain data of the manager surface (contracts 6.1). everything here is `serde`: the wasm
//! boundary and the shared scenarios use these exact shapes. bytes are base64url text, thread ids
//! are hex, enums are tagged with `type`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::seal::error::SealError;
use crate::seal::model::DeviceRef;
use crate::seal::suite;

/// the peer key text of an identity or a device (`ed25519-v1:<hex>`), as in [`DeviceRef`].
pub type IdentityKey = String;
pub type DeviceKey = String;
pub type OutId = u64;
pub type StateBlob = Vec<u8>;

/// what an item is sent with when no ttl is asked for.
pub const DEFAULT_TTL_MS: u64 = 30 * DAY_MS;
pub(super) const DAY_MS: u64 = 24 * 3600 * 1000;

/// the devices each identity may use, from the device log (role "device" keys only).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllowedDevices(pub BTreeMap<IdentityKey, BTreeSet<DeviceKey>>);

impl AllowedDevices {
    pub fn refs(&self) -> Vec<DeviceRef> {
        self.0
            .iter()
            .flat_map(|(identity, devices)| {
                devices
                    .iter()
                    .map(move |device| DeviceRef::new(identity, device))
            })
            .collect()
    }
}

/// this device: its ed25519 seed (the iroh key) and the identity it belongs to.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceSeed {
    #[serde(with = "b64_seed")]
    pub seed: [u8; 32],
    pub identity: IdentityKey,
}

/// where the manager's own randomness comes from (thread ids). the mls library draws its own
/// from the crypto provider, so a seed does not make the ciphertexts repeat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealRng {
    Provider,
    Seeded([u8; 32]),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct TicketPolicy {
    /// the suites this device makes tickets for, in order of preference after the current one.
    pub suites: Vec<String>,
    pub per_suite: usize,
    pub last_resort: usize,
    pub refill_below: usize,
    pub lifetime_ms: u64,
    pub last_resort_lifetime_ms: u64,
}

impl Default for TicketPolicy {
    fn default() -> Self {
        Self {
            suites: vec!["mls-pq-1".into(), "mls-1".into()],
            // D50: one normal ticket per suite and friend device, refilled once it is used
            per_suite: 1,
            last_resort: 1,
            refill_below: 1,
            lifetime_ms: 30 * DAY_MS,
            last_resort_lifetime_ms: 365 * DAY_MS,
        }
    }
}

/// R2 and the re-key of contracts 6.1: the poc's `RotationPolicy`, as plain data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RotationOptions {
    pub update_every_ms: u64,
    /// move threads that are not on the current suite to it.
    pub follow_current: bool,
}

impl Default for RotationOptions {
    fn default() -> Self {
        Self {
            update_every_ms: 7 * DAY_MS,
            follow_current: true,
        }
    }
}

/// R4: how a commit that did not get through is retried.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct IntentPolicy {
    pub max_retries: u32,
    /// the wait before retry n (the last one repeats).
    pub backoff_ms: Vec<u64>,
    /// how long a merged commit may be reverted.
    pub revert_ms: u64,
}

impl Default for IntentPolicy {
    fn default() -> Self {
        Self {
            max_retries: 3,
            backoff_ms: vec![5_000, 30_000, 300_000],
            revert_ms: 7 * DAY_MS,
        }
    }
}

impl IntentPolicy {
    pub(super) fn backoff(&self, attempt: u32) -> u64 {
        let at = (attempt.saturating_sub(1) as usize).min(self.backoff_ms.len().saturating_sub(1));
        self.backoff_ms.get(at).copied().unwrap_or(0)
    }
}

/// the options of contracts 6.1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SealOptions {
    pub current_suite: String,
    /// policy: refuse to create a thread on any other suite.
    pub require_suite: Option<String>,
    pub rotation: RotationOptions,
    /// how many past epochs a device keeps keys for (a setting of each member, not the group).
    pub retention_epochs: usize,
    pub tickets: TicketPolicy,
    pub intents: IntentPolicy,
    /// R1: the wait per rank before a device commits a change its committer left undone.
    pub takeover_ms: u64,
    /// R5: how long a thread may stay behind before this device asks to be added again.
    pub behind_timeout_ms: u64,
    pub max_sealed_leaves: usize,
    pub max_state_bytes: usize,
}

impl Default for SealOptions {
    fn default() -> Self {
        Self {
            current_suite: suite::current().id.to_string(),
            require_suite: None,
            rotation: RotationOptions::default(),
            retention_epochs: crate::seal::device::RETENTION_EPOCHS,
            tickets: TicketPolicy::default(),
            intents: IntentPolicy::default(),
            takeover_ms: 10 * 60 * 1000,
            behind_timeout_ms: DAY_MS,
            max_sealed_leaves: 64,
            max_state_bytes: 16 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "id", rename_all = "snake_case")]
pub enum Audience {
    Person(IdentityKey),
    /// a group thread (CHAT-2); refused here.
    Group(String),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SendOptions {
    pub ttl_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Via {
    Direct,
    Relay { peer: String },
}

/// an item handed to this device. `target` is the relay target text (`RelayTarget` display form).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeldItem {
    pub id: String,
    pub kind: String,
    pub suite: String,
    pub target: String,
    pub slot: Option<String>,
    #[serde(with = "b64")]
    pub payload: Vec<u8>,
    pub received_at: u64,
    pub via: Via,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AckResult {
    Stored,
    Duplicate,
    /// the target confirmed over a direct session.
    Delivered,
    Refused {
        reason: String,
    },
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Gate {
    None,
    /// hand over only after `on_ack` reported success for this commit (R4).
    AfterAck {
        commit: OutId,
    },
}

/// an item to hand over. `target` is the device key text (a `RelayTarget::Peer`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutItem {
    pub out: OutId,
    pub kind: String,
    pub suite: String,
    pub target: DeviceKey,
    pub slot: Option<String>,
    pub ttl_ms: u64,
    #[serde(with = "b64")]
    pub payload: Vec<u8>,
    pub gate: Gate,
}

/// an opened application message for the app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Delivery {
    pub item: String,
    pub thread: String,
    pub content_type: String,
    #[serde(with = "b64")]
    pub body: Vec<u8>,
    pub sender: DeviceRef,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketKind {
    Normal,
    LastResort,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleTicket {
    pub suite: String,
    pub kind: TicketKind,
    #[serde(with = "b64")]
    pub bytes: Vec<u8>,
}

/// contracts 3.4. the key statements are carried, not checked here (the device log does that).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TicketBundle {
    pub v: u8,
    pub device: DeviceKey,
    pub identity: IdentityKey,
    pub created_at: u64,
    pub tickets: Vec<BundleTicket>,
    #[serde(default)]
    pub key_statements: Vec<serde_json::Value>,
    /// R5: threads (hex) this device lost and asks to be added to again with these tickets.
    /// assumption (CHAT): pending CHAT-ORDER (HP-1); the field is this card's (HP-7).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resync: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Ask {
    /// fetch this device's tickets (from the friend or a relay).
    Tickets { device: DeviceKey },
    /// publish this device's refreshed tickets.
    Publish { bundle: TicketBundle },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Notice {
    ThreadReady {
        thread: String,
        peer: IdentityKey,
        suite: String,
    },
    /// `catching_up` (a commit was missed), `retired` (the friend has no devices left),
    /// `superseded` (re-keyed to a new thread) or `resync` (this device asked to be added again).
    ThreadState {
        thread: String,
        state: String,
    },
    DevicePending {
        thread: String,
        device: DeviceKey,
    },
    WaitingForDevice {
        identity: IdentityKey,
    },
    SuiteDowngraded {
        thread: String,
        suite: String,
        current: String,
    },
    Removed {
        thread: String,
    },
    /// this device's self-update (R2) was merged.
    Rotated {
        thread: String,
        epoch: u64,
    },
    /// tickets of `device` ran out (in `tick`) or arrived already expired (in `on_tickets`).
    TicketsExpired {
        device: DeviceKey,
        count: usize,
    },
}

/// what a method returns. persist `state` first (contracts 6.2), then hand over the rest.
#[derive(Clone, Default, PartialEq, Eq, Serialize)]
pub struct Effects {
    #[serde(serialize_with = "b64_option")]
    pub state: Option<StateBlob>,
    pub put: Vec<OutItem>,
    pub deliver: Vec<Delivery>,
    pub taken: Vec<String>,
    pub ask: Vec<Ask>,
    pub emit: Vec<Notice>,
    pub errors: Vec<SealError>,
}

impl std::fmt::Debug for Effects {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Effects")
            .field(
                "state",
                &self
                    .state
                    .as_ref()
                    .map(|state| format!("[redacted; {} bytes]", state.len())),
            )
            .field("put", &self.put)
            .field("deliver", &self.deliver)
            .field("taken", &self.taken)
            .field("ask", &self.ask)
            .field("emit", &self.emit)
            .field("errors", &self.errors)
            .finish()
    }
}

impl Effects {
    pub(super) fn fail(error: SealError) -> Self {
        Self {
            errors: vec![error],
            ..Self::default()
        }
    }

    pub(super) fn ask_once(&mut self, ask: Ask) {
        if !self.ask.contains(&ask) {
            self.ask.push(ask);
        }
    }

    pub(super) fn emit_once(&mut self, notice: Notice) {
        if !self.emit.contains(&notice) {
            self.emit.push(notice);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ThreadView {
    pub thread: String,
    pub peer: IdentityKey,
    pub suite: String,
    pub epoch: Option<u64>,
    pub members: Vec<DeviceRef>,
    pub superseded_by: Option<String>,
    pub archived: bool,
    pub primary: bool,
    pub behind: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PendingDevice {
    pub thread: String,
    pub device: DeviceRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SealView {
    pub me: DeviceRef,
    pub threads: Vec<ThreadView>,
    pub pending_devices: Vec<PendingDevice>,
    /// tickets on hand per device of others.
    pub tickets: BTreeMap<DeviceKey, usize>,
    pub orphans: usize,
    pub dropped_orphans: u64,
    pub gated: usize,
    /// this device's commits not merged yet (R4).
    pub intents: usize,
    /// retained for the peer-core API until its coordinated ORDER-5 update.
    pub held_commits: usize,
}

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// base64url without padding. assumption (CHAT): a copy of the crate's identity helper, because
/// this module compiles alone in `seal-wasm` and may not reach the rest of the crate.
pub(crate) fn base64url_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let word = chunk.iter().enumerate().fold(0u32, |word, (at, byte)| {
            word | (*byte as u32) << (16 - 8 * at)
        });
        for at in 0..=chunk.len() {
            out.push(ALPHABET[(word >> (18 - 6 * at) & 63) as usize] as char);
        }
    }
    out
}

pub(crate) fn base64url_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    for chunk in text.as_bytes().chunks(4) {
        let mut word = 0u32;
        for (at, symbol) in chunk.iter().enumerate() {
            let value = ALPHABET.iter().position(|letter| letter == symbol)? as u32;
            word |= value << (18 - 6 * at);
        }
        for at in 0..chunk.len() - 1 {
            out.push((word >> (16 - 8 * at)) as u8);
        }
    }
    Some(out)
}

pub(crate) mod b64 {
    use serde::{de::Error, Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&super::base64url_encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(deserializer)?;
        super::base64url_decode(&text).ok_or_else(|| D::Error::custom("bad base64url"))
    }
}

fn b64_option<S: serde::Serializer>(
    bytes: &Option<Vec<u8>>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match bytes {
        Some(bytes) => b64::serialize(bytes, serializer),
        None => serializer.serialize_none(),
    }
}

mod b64_seed {
    use serde::{de::Error, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(seed: &[u8; 32], serializer: S) -> Result<S::Ok, S::Error> {
        super::b64::serialize(seed, serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<[u8; 32], D::Error> {
        super::b64::deserialize(deserializer)?
            .try_into()
            .map_err(|_| D::Error::custom("a seed is 32 bytes"))
    }
}

#[cfg(test)]
mod tests {
    use super::TicketBundle;
    use serde_json::Value;

    #[test]
    fn resync_is_omitted_when_empty_and_keeps_the_group_id() {
        let bundle = TicketBundle {
            v: 1,
            device: "device-1".into(),
            identity: "alice".into(),
            created_at: 1,
            tickets: Vec::new(),
            key_statements: Vec::new(),
            resync: Vec::new(),
        };
        let encoded: Value = serde_json::to_value(&bundle).unwrap();
        assert!(encoded.get("resync").is_none());

        let mut resync = bundle;
        resync.resync = vec!["0123456789abcdef0123456789abcdef".into()];
        let encoded: Value = serde_json::to_value(&resync).unwrap();
        assert_eq!(
            encoded["resync"],
            serde_json::json!(["0123456789abcdef0123456789abcdef"]),
        );
    }
}
