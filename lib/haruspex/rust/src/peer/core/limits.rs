//! how much of each limited collection this peer holds. the same counts gate the commands and fill
//! `snapshot.limits.current`, so what the ui shows is what the next command is checked against.

use std::collections::HashSet;

use crate::{
    friend::{FriendEdge, FriendStatus},
    identity::PeerKey,
    social::{FriendRequestStatus, SocialLimitCounts, SocialSnapshot},
};

use super::PeerGroupsSnapshot;

pub(super) fn count(social: &SocialSnapshot, groups: &PeerGroupsSnapshot) -> SocialLimitCounts {
    SocialLimitCounts::new(
        friends(social),
        groups.owned.len() + groups.member_of.len(),
        groups.invites.len()
            + groups
                .owned
                .iter()
                .map(|entry| entry.body["pending"].as_array().map_or(0, Vec::len))
                .sum::<usize>(),
        social
            .pending_requests
            .iter()
            .filter(|request| {
                request.envelope.deleted_at.is_none()
                    && request.body.status == FriendRequestStatus::Pending
            })
            .count(),
        tags(social),
    )
}

pub(super) fn friends(social: &SocialSnapshot) -> usize {
    live(social).filter(|edge| is_friend(edge)).count()
}

/// distinct tags over every live edge.
pub(super) fn tags(social: &SocialSnapshot) -> usize {
    live(social)
        .flat_map(|edge| &edge.tags)
        .collect::<HashSet<_>>()
        .len()
}

pub(super) fn live_edge<'a>(social: &'a SocialSnapshot, peer: &PeerKey) -> Option<&'a FriendEdge> {
    live(social).find(|edge| edge.peer_key.as_ref() == Some(peer))
}

pub(super) fn is_friend(edge: &FriendEdge) -> bool {
    matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed)
}

fn live(social: &SocialSnapshot) -> impl Iterator<Item = &FriendEdge> {
    social.edges.iter().filter(|edge| edge.deleted_at.is_none())
}
