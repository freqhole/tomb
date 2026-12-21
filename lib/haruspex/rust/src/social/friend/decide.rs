//! decisions that change what we keep about a friend: the local alias and tags, the card the
//! friend sent about itself, and when we last heard from it. all are claimless and idempotent by
//! the edge state, never create an edge, and only touch a live one.

use crate::friend::{FriendEdge, FriendStatus};
use crate::identity::PeerKey;

use super::super::core::decide_shared::{claimless, invalid, next_rev};
use super::super::{
    Decision, DeltaOperation, SocialError, SocialRecord, SocialSnapshot, UnixMillis,
};
use super::edge::live_edge;
use super::labels::{
    normalize_alias, normalize_contact_card, normalize_tag, ContactCardInput, MAX_TAGS,
};

/// a heartbeat is recorded as last seen at most this often per friend, to avoid write storms.
pub const LAST_SEEN_MIN_GAP_MS: i64 = 60_000;

pub(in crate::social) enum FriendLabelCommand {
    SetAlias(Option<String>),
    AddTag(String),
    RemoveTag(String),
}

/// a card a friend sent about itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContactCardEvent {
    pub peer: PeerKey,
    pub card: ContactCardInput,
    /// true only when the transport proved the sender's key; a relayed or claimed card is not.
    pub authenticated: bool,
}

fn is_friend(edge: Option<&FriendEdge>) -> Option<&FriendEdge> {
    edge.filter(|edge| matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed))
}

fn updated(
    mut edge: FriendEdge,
    change: impl FnOnce(&mut FriendEdge),
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    change(&mut edge);
    edge.rev = next_rev(edge.rev, "friend edge revision")?;
    edge.updated_at = now.get();
    Ok(claimless(vec![DeltaOperation::Upsert {
        record: SocialRecord::FriendEdge(edge),
    }]))
}

/// sets or clears the alias, adds a tag or removes one. the value is checked first, so an
/// invalid one is refused even when there is no edge; with no live edge nothing happens. a
/// blocked edge may carry a label as well.
pub(in crate::social) fn decide_friend_label(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    command: &FriendLabelCommand,
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    match command {
        FriendLabelCommand::SetAlias(value) => {
            let alias = normalize_alias(value.as_deref()).map_err(|_| {
                invalid(
                    "alias",
                    "alias must be at most 64 characters without control characters",
                )
            })?;
            match live_edge(snapshot, peer) {
                Some(edge) if edge.alias != alias => {
                    updated(edge.clone(), |edge| edge.alias = alias, now)
                }
                _ => Ok(claimless(Vec::new())),
            }
        }
        FriendLabelCommand::AddTag(tag) => {
            let tag = normalize_tag(tag).map_err(|_| {
                invalid(
                    "tag",
                    "a tag is 1 to 32 characters without control characters",
                )
            })?;
            match live_edge(snapshot, peer) {
                Some(edge) if !edge.tags.contains(&tag) => {
                    if edge.tags.len() >= MAX_TAGS {
                        return Err(invalid(
                            "tags",
                            format!("a friend has at most {MAX_TAGS} tags"),
                        ));
                    }
                    updated(edge.clone(), |edge| edge.tags.push(tag), now)
                }
                _ => Ok(claimless(Vec::new())),
            }
        }
        FriendLabelCommand::RemoveTag(tag) => {
            // a tag that is not valid cannot be stored, so there is nothing to remove.
            let Ok(wanted) = normalize_tag(tag) else {
                return Ok(claimless(Vec::new()));
            };
            match live_edge(snapshot, peer) {
                Some(edge) if edge.tags.contains(&wanted) => updated(
                    edge.clone(),
                    |edge| edge.tags.retain(|tag| *tag != wanted),
                    now,
                ),
                _ => Ok(claimless(Vec::new())),
            }
        }
    }
}

/// stores the card an authenticated, non-blocked friend sent about itself. a stranger, a
/// removed or blocked peer, an unauthenticated sender and an invalid card never change what is stored.
pub(in crate::social) fn decide_contact_card(
    snapshot: &SocialSnapshot,
    event: &ContactCardEvent,
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    let Some(edge) = is_friend(live_edge(snapshot, &event.peer)).filter(|_| event.authenticated)
    else {
        return Ok(claimless(Vec::new()));
    };
    let Some(card) = normalize_contact_card(&event.card) else {
        return Ok(claimless(Vec::new()));
    };
    let same = edge.card.as_ref().is_some_and(|stored| {
        stored.name == card.name && stored.bio == card.bio && stored.accent == card.accent
    });
    if same {
        return Ok(claimless(Vec::new()));
    }
    updated(edge.clone(), |edge| edge.card = Some(card), now)
}

/// records `now` as the friend's last-seen time, at most once per minute.
pub(in crate::social) fn decide_last_seen(
    snapshot: &SocialSnapshot,
    peer: &PeerKey,
    now: UnixMillis,
) -> Result<Decision, SocialError> {
    let Some(edge) = is_friend(live_edge(snapshot, peer)) else {
        return Ok(claimless(Vec::new()));
    };
    if edge
        .last_seen_at
        .is_some_and(|seen| now.get() - seen < LAST_SEEN_MIN_GAP_MS)
    {
        return Ok(claimless(Vec::new()));
    }
    updated(
        edge.clone(),
        |edge| edge.last_seen_at = Some(now.get()),
        now,
    )
}
