//! the relay port: signed items held by target for a peer that is offline.

use async_trait::async_trait;
use serde::Deserialize;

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

/// an opaque signed item; the target verifies the author's signature inside the payload,
/// never the relay's word.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct RelayItem {
    /// from [`relay_item_id`], so an item is held once however often it is handed over.
    pub id: String,
    /// namespaced, such as `haruspex:friend-request`; only the target decodes it.
    pub kind: String,
    /// the only peer ever given the item.
    pub target: PeerKey,
    /// the author named inside the signed payload; informational for the relay.
    pub from: PeerKey,
    pub payload: Vec<u8>,
    /// the signed deadline; a stored item carries it clamped to the policy's maximum life.
    pub expires_at: UnixMillis,
    /// the authenticated peer that handed it over (not necessarily the author).
    pub handed_by: PeerKey,
    pub received_at: UnixMillis,
}

impl RelayItem {
    /// builds an item, deriving its id from kind and payload.
    pub fn new(
        kind: impl Into<String>,
        target: PeerKey,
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
            received_at,
        }
    }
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayPutResult {
    Stored,
    Duplicate,
    Refused { reason: RelayRefusal },
}

/// who may hand this peer items to hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum RelayHoldFor {
    Friends,
    /// turns holding off.
    Nobody,
}

/// local policy, owned by the user or the app; none of these are protocol constants.
/// change a field on [`RelayPolicy::default`] to adjust one cap.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
#[non_exhaustive]
pub struct RelayPolicy {
    pub hold_for: RelayHoldFor,
    pub max_items: u64,
    pub max_per_peer: u64,
    pub max_per_target: u64,
    pub max_payload_bytes: u64,
    /// a held item never outlives this, whatever its signed deadline says.
    pub max_ttl_ms: u64,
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
        }
    }
}

/// the store enforces the numeric caps and expiry; whether the handing peer may hand items
/// over at all (`NotAFriend`, `PolicyOff`) is the caller's check.
#[async_trait]
pub trait RelayStore: Send + Sync {
    /// applies the caps in `policy` atomically; never stores an expired item.
    async fn put(
        &self,
        item: &RelayItem,
        policy: &RelayPolicy,
    ) -> Result<RelayPutResult, StoreError>;
    /// oldest first (ties by id); the items stay until `remove`.
    async fn for_target(
        &self,
        target: &PeerKey,
        limit: usize,
    ) -> Result<Vec<RelayItem>, StoreError>;
    async fn remove(&self, ids: &[String]) -> Result<(), StoreError>;
    /// deletes items whose deadline is at or before `now`; returns how many.
    async fn expire(&self, now: UnixMillis) -> Result<u64, StoreError>;
}
