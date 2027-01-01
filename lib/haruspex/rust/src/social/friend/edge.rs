//! friend-edge operations shared by the decisions: a peer has one edge, removed edges stay as tombstones.

use crate::friend::{FriendDirection, FriendEdge, FriendStatus};
use crate::identity::PeerKey;

use super::super::core::decide_shared::{invalid, next_rev};
use super::super::{
    ContactProfile, DeltaOperation, SocialError, SocialRecord, SocialSnapshot, UnixMillis,
};

/// an edge that has not been removed.
pub(in crate::social) fn live_edge<'a>(
    snapshot: &'a SocialSnapshot,
    peer: &PeerKey,
) -> Option<&'a FriendEdge> {
    snapshot
        .edges
        .iter()
        .find(|edge| edge.peer_key.as_ref() == Some(peer) && edge.deleted_at.is_none())
}

/// creates or updates the single edge for a peer; an existing record keeps its id, alias and
/// tags, a new one needs `new_id`. no operation when the live edge already says what is wanted.
/// `card` is stored on a new or revived edge only when the caller got it from the authenticated
/// friend; an existing card stays when none is given.
pub(in crate::social) fn upsert_edge(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    status: FriendStatus,
    direction: FriendDirection,
    now: UnixMillis,
    new_id: Option<String>,
    card: Option<ContactProfile>,
) -> Result<Vec<DeltaOperation>, SocialError> {
    let live = live_edge(snapshot, peer);
    // an allowed friend is already trusted more than an accepted one; never downgrade it.
    if live.is_some_and(|edge| {
        edge.status == status
            || (status == FriendStatus::Accepted && edge.status == FriendStatus::Allowed)
    }) {
        return Ok(Vec::new());
    }
    let existing = live.or_else(|| {
        snapshot
            .edges
            .iter()
            .find(|edge| edge.peer_key.as_ref() == Some(peer))
    });
    let record = match existing {
        None => {
            let id =
                new_id.ok_or_else(|| invalid("decision_ids.values", "missing friend edge id"))?;
            let mut edge =
                FriendEdge::new(id, Some(peer.clone()), None, status, direction, now.get());
            edge.card = card;
            edge
        }
        Some(existing) => {
            let mut edge = existing.clone();
            edge.rev = next_rev(edge.rev, "friend edge revision")?;
            edge.updated_at = now.get();
            edge.deleted_at = None;
            edge.status = status;
            edge.direction = direction;
            edge.card = card.or(edge.card);
            edge
        }
    };
    Ok(vec![DeltaOperation::Upsert {
        record: SocialRecord::FriendEdge(record),
    }])
}

/// removal keeps the record with `deleted_at` set, so every adapter can upsert it.
pub(in crate::social) fn remove_edge(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<Vec<DeltaOperation>, SocialError> {
    let Some(live) = live_edge(snapshot, peer) else {
        return Ok(Vec::new());
    };
    let mut edge = live.clone();
    edge.rev = next_rev(edge.rev, "friend edge revision")?;
    edge.updated_at = now.get();
    edge.deleted_at = Some(now.get());
    Ok(vec![DeltaOperation::Upsert {
        record: SocialRecord::FriendEdge(edge),
    }])
}
