//! the store's half of the put rules, shared by every adapter.

use super::store::{RelayItem, RelayPolicy, RelayPutResult, RelayRefusal};
use crate::social::{UnixMillis, MAX_UNIX_MILLIS};

/// what the store already holds, counted over every held item (an unswept expired one too).
pub(crate) struct RelayHeld {
    pub duplicate: bool,
    pub total: u64,
    pub from_peer: u64,
    pub for_target: u64,
}

/// the deadline a stored item gets: its signed one, clamped to the policy's maximum life.
pub(crate) fn held_expiry(item: &RelayItem, policy: &RelayPolicy) -> UnixMillis {
    let ttl = i64::try_from(policy.max_ttl_ms).unwrap_or(i64::MAX);
    let latest = item
        .received_at
        .get()
        .saturating_add(ttl)
        .min(MAX_UNIX_MILLIS);
    item.expires_at
        .min(UnixMillis::new(latest).expect("clamped to the safe range"))
}

/// refusals in a fixed order: size, expiry, duplicate, then the capacity caps.
pub(crate) fn check_put(
    item: &RelayItem,
    policy: &RelayPolicy,
    held: &RelayHeld,
) -> RelayPutResult {
    let refused = |reason| RelayPutResult::Refused { reason };
    if item.payload.len() as u64 > policy.max_payload_bytes {
        refused(RelayRefusal::TooLarge)
    } else if held_expiry(item, policy) <= item.received_at {
        refused(RelayRefusal::Expired)
    } else if held.duplicate {
        RelayPutResult::Duplicate
    } else if held.total >= policy.max_items {
        refused(RelayRefusal::Full)
    } else if held.from_peer >= policy.max_per_peer {
        refused(RelayRefusal::TooManyFromPeer)
    } else if held.for_target >= policy.max_per_target {
        refused(RelayRefusal::TooManyForTarget)
    } else {
        RelayPutResult::Stored
    }
}
