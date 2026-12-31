//! the store's half of the put rules, shared by every adapter.

use super::store::{
    RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, SlotBinding, VerifiedProof,
};
use super::target::RelayTarget;
use crate::error::StoreError;
use crate::identity::PeerKey;
use crate::social::{UnixMillis, MAX_UNIX_MILLIS};

/// what the store already holds, counted over every held item (an unswept expired one too)
/// except the one the put replaces; bytes are `payload.len()` only.
#[derive(Debug, Default)]
pub(crate) struct RelayHeld {
    pub duplicate: bool,
    pub total: u64,
    pub from_peer: u64,
    pub for_target: u64,
    pub bytes: u64,
    pub bytes_from_peer: u64,
    pub bytes_for_target: u64,
}

impl RelayHeld {
    /// `any_sender`: a bound slot is replaced whoever hands the put over.
    pub fn tally<'a>(
        held: impl IntoIterator<Item = &'a RelayItem>,
        item: &RelayItem,
        any_sender: bool,
    ) -> Self {
        let mut tally = Self::default();
        for held in held {
            tally.duplicate |= held.target == item.target && held.id == item.id;
            if replaces(item, held, any_sender) {
                continue;
            }
            let size = held.payload.len() as u64;
            tally.total += 1;
            tally.bytes += size;
            if held.handed_by == item.handed_by {
                tally.from_peer += 1;
                tally.bytes_from_peer += size;
            }
            if held.target == item.target {
                tally.for_target += 1;
                tally.bytes_for_target += size;
            }
        }
        tally
    }
}

/// whether storing `item` replaces `held`: the same target, kind and slot, and (unless the
/// slot is bound to a write key) the same handing peer.
// assumption (CHAT): contract 2.1 says "(target, slot)"; plan 1.3 keys a plain slot put by the
// handing peer too, and contract 2.5 replaces a bound slot whoever hands it over.
pub(crate) fn replaces(item: &RelayItem, held: &RelayItem, any_sender: bool) -> bool {
    item.slot.is_some()
        && held.slot == item.slot
        && held.target == item.target
        && held.kind == item.kind
        && (any_sender || held.handed_by == item.handed_by)
}

/// steps 1 to 3 of the slot binding (key, `seq`, then the floor since the last accepted put):
/// the key the slot is bound to once the put is stored.
pub(crate) fn check_binding(
    bound: Option<&SlotBinding>,
    proof: &VerifiedProof,
    item: &RelayItem,
    policy: &RelayPolicy,
) -> Result<PeerKey, RelayRefusal> {
    match bound {
        None => proof.write_pub.clone().ok_or(RelayRefusal::BadProof),
        Some(bound)
            if proof
                .write_pub
                .as_ref()
                .is_some_and(|key| key != &bound.write_pub) =>
        {
            Err(RelayRefusal::BadProof)
        }
        Some(bound) if proof.seq <= bound.seq => Err(RelayRefusal::SlotConflict),
        Some(bound)
            if policy
                .slot_floor_ms
                .is_some_and(|floor| bound.retry_after_ms(floor, item.received_at) > 0) =>
        {
            Err(RelayRefusal::RateLimited)
        }
        Some(bound) => Ok(bound.write_pub.clone()),
    }
}

/// a bound slot names a locator; any other target is a caller bug, not a refusal.
pub(crate) fn bound_locator(item: &RelayItem) -> Result<[u8; 32], StoreError> {
    match &item.target {
        RelayTarget::Locator(locator) => Ok(*locator),
        _ => Err(StoreError::Conflict(
            "a write-key slot needs a locator target".to_owned(),
        )),
    }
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

/// refusals in a fixed order: size, expiry, the slot proof, duplicate, then the capacity caps
/// (items, then bytes). `proof` is the refusal of [`check_binding`], if any.
pub(crate) fn check_put(
    item: &RelayItem,
    policy: &RelayPolicy,
    held: &RelayHeld,
    proof: Option<RelayRefusal>,
) -> RelayPutResult {
    let refused = |reason| RelayPutResult::Refused { reason };
    let size = item.payload.len() as u64;
    let over = |cap: Option<u64>, held: u64| cap.is_some_and(|cap| held.saturating_add(size) > cap);
    if size > policy.max_payload_bytes {
        refused(RelayRefusal::TooLarge)
    } else if held_expiry(item, policy) <= item.received_at {
        refused(RelayRefusal::Expired)
    } else if let Some(reason) = proof {
        refused(reason)
    } else if held.duplicate {
        RelayPutResult::Duplicate
    } else if held.total >= policy.max_items {
        refused(RelayRefusal::Full)
    } else if held.from_peer >= policy.max_per_peer {
        refused(RelayRefusal::TooManyFromPeer)
    } else if held.for_target >= policy.max_per_target {
        refused(RelayRefusal::TooManyForTarget)
    } else if over(policy.max_bytes, held.bytes)
        || over(policy.max_bytes_per_peer, held.bytes_from_peer)
        || over(policy.max_bytes_per_target, held.bytes_for_target)
    {
        refused(RelayRefusal::QuotaBytes)
    } else {
        RelayPutResult::Stored
    }
}

/// the hub's caps on held request copies, given how many live copies the target holds for the
/// app and how many of those came from the applicant.
pub(crate) fn admission_refusal(for_app: usize, from_applicant: usize) -> Option<RelayRefusal> {
    use super::admission::holding::{MAX_PER_APP, MAX_PER_APPLICANT};
    if for_app >= MAX_PER_APP {
        Some(RelayRefusal::TooManyForTarget)
    } else if from_applicant >= MAX_PER_APPLICANT {
        Some(RelayRefusal::TooManyFromPeer)
    } else {
        None
    }
}
