//! the relay port: items held by `(target, id)` for a peer that is offline, or for a backup
//! locator.

use async_trait::async_trait;
use serde::Deserialize;
use zod_gen_derive::ZodSchema;

use super::target::RelayTarget;
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::social::UnixMillis;

/// hex(blake3(kind, 0x00, payload)): the same signed statement always gets the same id.
pub fn relay_item_id(kind: &str, payload: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(kind.as_bytes());
    hasher.update(&[0]);
    hasher.update(payload);
    hasher.finalize().to_hex().to_string()
}

/// an opaque signed or sealed item; the target verifies the author inside the payload, never
/// the relay's word.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct RelayItem {
    /// from [`relay_item_id`], so an item is held once per target however often it is handed over.
    pub id: String,
    /// namespaced, such as `haruspex:friend-request`; only the target decodes it.
    pub kind: String,
    /// the only peer (or locator) ever given the item.
    pub target: RelayTarget,
    /// the author named inside the signed payload; informational for the relay.
    pub from: PeerKey,
    pub payload: Vec<u8>,
    /// the signed deadline, or receipt plus the put's relative ttl; a stored item carries it
    /// clamped to the policy's maximum life.
    pub expires_at: UnixMillis,
    /// the authenticated peer that handed it over (not necessarily the author).
    pub handed_by: PeerKey,
    /// the person a linked device handed it over for: the per-peer caps count it against
    /// this person's other puts. `None`: it counts against `handed_by`.
    pub charged_to: Option<PeerKey>,
    pub received_at: UnixMillis,
    /// the seal suite the header names; `none` for a version 1 item.
    pub suite: String,
    /// replace-the-latest key: a put with the same target, kind, slot and handing peer replaces
    /// the held item.
    pub slot: Option<String>,
}

impl RelayItem {
    /// builds an unsealed, unslotted item, deriving its id from kind and payload.
    pub fn new(
        kind: impl Into<String>,
        target: RelayTarget,
        from: PeerKey,
        payload: Vec<u8>,
        expires_at: UnixMillis,
        handed_by: PeerKey,
        received_at: UnixMillis,
    ) -> Self {
        let kind = kind.into();
        Self {
            id: relay_item_id(&kind, &payload),
            kind,
            target,
            from,
            payload,
            expires_at,
            handed_by,
            charged_to: None,
            received_at,
            suite: "none".to_owned(),
            slot: None,
        }
    }

    /// the peer the per-peer caps count this item against.
    pub fn charged(&self) -> &PeerKey {
        self.charged_to.as_ref().unwrap_or(&self.handed_by)
    }
}

/// a backup slot bound to a write key: the first accepted put names the key, and every later
/// put or retract must carry a higher `seq`. retained until the covered class retention ends.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct SlotBinding {
    pub kind: String,
    pub locator: [u8; 32],
    pub write_pub: PeerKey,
    pub seq: u64,
    pub updated_at: UnixMillis,
}

impl SlotBinding {
    /// how long until a put at `now` clears `floor_ms`; zero once it has.
    pub fn retry_after_ms(&self, floor_ms: u64, now: UnixMillis) -> u64 {
        let open = self
            .updated_at
            .get()
            .saturating_add(i64::try_from(floor_ms).unwrap_or(i64::MAX));
        u64::try_from(open.saturating_sub(now.get())).unwrap_or(0)
    }
}

/// the fields of a write-key proof whose signature the caller already checked.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct VerifiedProof {
    /// present at the first put, to bind the slot; optional after it.
    pub write_pub: Option<PeerKey>,
    pub seq: u64,
}

impl VerifiedProof {
    pub fn new(write_pub: Option<PeerKey>, seq: u64) -> Self {
        Self { write_pub, seq }
    }
}

/// what `relay-purge` deletes: everything held for a target, or what one peer handed for it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum PurgeScope {
    Target(RelayTarget),
    HandedBy { target: RelayTarget, peer: PeerKey },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayRefusal {
    NotAFriend,
    PolicyOff,
    TooLarge,
    Expired,
    Full,
    TooManyFromPeer,
    TooManyForTarget,
    /// a byte cap (relay total, per handing peer or per target) would be exceeded.
    QuotaBytes,
    /// a slot's write key is missing at the first put, or differs from the bound one.
    BadProof,
    /// the proof's `seq` is not above the slot's bound one.
    SlotConflict,
    /// a bound slot was replaced less than [`RelayPolicy::slot_floor_ms`] ago.
    RateLimited,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayPutResult {
    Stored,
    Duplicate,
    Refused { reason: RelayRefusal },
}

/// the host-wide holding policy; each app also has its own admission policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, serde::Serialize, ZodSchema)]
#[non_exhaustive]
pub enum RelayHoldFor {
    #[serde(rename = "friends")]
    Friends,
    /// turns holding off.
    #[serde(rename = "nobody")]
    Nobody,
}

/// local host caps; none of these are protocol constants.
/// change a field on [`RelayPolicy::default`] to adjust one cap.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, serde::Serialize, ZodSchema)]
#[serde(default)]
#[non_exhaustive]
pub struct RelayPolicy {
    /// `Nobody` disables new relay holds; `Friends` defers eligibility to the app policy.
    #[serde(rename = "holdFor")]
    pub hold_for: RelayHoldFor,
    #[serde(rename = "maxItems")]
    pub max_items: u64,
    #[serde(rename = "maxPerPeer")]
    pub max_per_peer: u64,
    #[serde(rename = "maxPerTarget")]
    pub max_per_target: u64,
    #[serde(rename = "maxPayloadBytes")]
    pub max_payload_bytes: u64,
    /// a held item never outlives this, whatever its signed deadline says.
    #[serde(rename = "maxTtlMs")]
    pub max_ttl_ms: u64,
    /// byte caps over `payload.len()`; `None` leaves only the item caps.
    #[serde(rename = "maxBytes", skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
    #[serde(rename = "maxBytesPerPeer", skip_serializing_if = "Option::is_none")]
    pub max_bytes_per_peer: Option<u64>,
    #[serde(rename = "maxBytesPerTarget", skip_serializing_if = "Option::is_none")]
    pub max_bytes_per_target: Option<u64>,
    /// the least time between two accepted puts to one bound slot; `None` sets no floor.
    #[serde(rename = "slotFloorMs", skip_serializing_if = "Option::is_none")]
    pub slot_floor_ms: Option<u64>,
}

impl Default for RelayPolicy {
    fn default() -> Self {
        Self {
            hold_for: RelayHoldFor::Friends,
            max_items: 1000,
            max_per_peer: 50,
            max_per_target: 20,
            // a post-quantum signature plus its statement still fits.
            max_payload_bytes: 16 * 1024,
            max_ttl_ms: 60 * 24 * 60 * 60 * 1000,
            max_bytes: None,
            max_bytes_per_peer: None,
            max_bytes_per_target: None,
            slot_floor_ms: None,
        }
    }
}

/// the store enforces the numeric caps, expiry and slot rules; whether the handing peer may
/// hand items over at all and whether a proof's signature checks
/// are the caller's checks. every item is keyed by `(target, id)`.
#[async_trait]
pub trait RelayStore: Send + Sync {
    /// applies the caps in `policy` atomically; never stores an expired item. an item with a
    /// slot replaces the one held for the same target, kind, slot and handing peer, freeing its
    /// count and bytes in the same transaction.
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError>;
    /// oldest first (ties by id); the items stay until `remove`.
    async fn for_target(
        &self,
        target: &RelayTarget,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError>;
    /// the held items among `ids` for `target`, oldest first; unknown ids are skipped.
    async fn get(&self, target: &RelayTarget, ids: &[String])
        -> Result<Vec<RelayItem>, StoreError>;
    /// a page in `(received_at, id)` order after the item `after`; when `after` is no longer
    /// held the page starts at the beginning.
    // assumption: the cursor is an item id, not an opaque token; contract 2.4 names none.
    async fn list(
        &self,
        target: &RelayTarget,
        after: Option<&str>,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError>;
    async fn remove(&self, target: &RelayTarget, ids: &[String]) -> Result<(), StoreError>;
    /// the held items of any of `kinds`, for every target, oldest first (ties by id); a hub
    /// walks these to retry delivery.
    async fn of_kinds(&self, kinds: &[&str], limit: usize) -> Result<Vec<RelayItem>, StoreError>;
    /// deletes the items among `ids` that `handed_by` handed over, for any target; returns how many.
    async fn retract(&self, handed_by: &PeerKey, ids: &[String]) -> Result<u64, StoreError>;
    async fn purge(&self, scope: PurgeScope) -> Result<u64, StoreError>;
    /// marks `device` gone for good and deletes what is held for it among `kinds` (the
    /// device-addressed kinds); returns how many. whether the device signed it is the caller's check.
    async fn forget(&self, device: &PeerKey, kinds: &[&str]) -> Result<u64, StoreError>;
    async fn forgotten(&self, device: &PeerKey) -> Result<bool, StoreError>;
    /// deletes items whose deadline is at or before `now`; returns how many.
    async fn expire(&self, now: UnixMillis) -> Result<u64, StoreError>;
    /// a slotted put to a locator under a verified write-key proof: binds the slot at the first
    /// put, then requires the bound key and a higher `seq`, and replaces the slot whoever hands it.
    async fn bind_and_put(
        &self,
        item: &RelayItem,
        proof: &VerifiedProof,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError>;
    /// consumes a verified retract sequence and removes that slot's item atomically. a missing,
    /// expired, mismatched or stale binding removes nothing.
    async fn retract_slot(
        &self,
        kind: &str,
        locator: &[u8; 32],
        slot: &str,
        expected_write_pub: &PeerKey,
        seq: u64,
        now: UnixMillis,
    ) -> Result<u64, StoreError>;
    async fn slot(&self, kind: &str, locator: &[u8; 32])
        -> Result<Option<SlotBinding>, StoreError>;
    /// a held request copy for `app` from the `applicant` identity: refuses past 200 live copies
    /// for the target and app (`too_many_for_target`) or 4 from the applicant
    /// (`too_many_from_peer`), and a held id for another applicant or app (`bad_proof`), then
    /// applies `policy` like `put`, all in one transaction. a duplicate keeps its expiry.
    async fn put_admission(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
        app: &str,
        applicant: &PeerKey,
    ) -> Result<RelayPutResult, StoreError>;
}
