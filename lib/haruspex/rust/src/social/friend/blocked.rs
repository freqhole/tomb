//! the blocked list: a bounded, paged read over a snapshot. blocked time is when the edge last
//! changed, which is when it became blocked; newest first, ties broken by peer key.

use std::cmp::Ordering;

use crate::friend::FriendStatus;
use crate::identity::PeerKey;

use super::super::SocialSnapshot;

pub const DEFAULT_BLOCKED_LIMIT: usize = 50;
pub const MAX_BLOCKED_LIMIT: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedPeer {
    pub peer: PeerKey,
    pub blocked_at: i64,
    pub alias: Option<String>,
}

/// the position of a listed peer; `after` continues strictly beyond it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedCursor {
    pub blocked_at: i64,
    pub peer: PeerKey,
}

#[derive(Debug, Clone, Default)]
pub struct BlockedQuery {
    /// page size, kept between 1 and `MAX_BLOCKED_LIMIT`; `DEFAULT_BLOCKED_LIMIT` when absent.
    pub limit: Option<usize>,
    pub after: Option<BlockedCursor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedPage {
    pub items: Vec<BlockedPeer>,
    /// the cursor of the last item when more remain, otherwise none.
    pub next: Option<BlockedCursor>,
}

fn order(left: (i64, &str), right: (i64, &str)) -> Ordering {
    right.0.cmp(&left.0).then_with(|| left.1.cmp(right.1))
}

pub fn list_blocked(snapshot: &SocialSnapshot, query: &BlockedQuery) -> BlockedPage {
    let after = query.after.as_ref().map(|cursor| {
        (
            cursor.blocked_at,
            cursor.peer.canonical_text().unwrap_or_default(),
        )
    });
    let mut sorted: Vec<(String, BlockedPeer)> = snapshot
        .edges
        .iter()
        .filter(|edge| edge.deleted_at.is_none() && edge.status == FriendStatus::Blocked)
        .filter_map(|edge| {
            let peer = edge.peer_key.clone()?;
            let text = peer.canonical_text().ok()?;
            Some((
                text,
                BlockedPeer {
                    peer,
                    blocked_at: edge.updated_at,
                    alias: edge.alias.clone(),
                },
            ))
        })
        .filter(|(text, item)| {
            after.as_ref().map_or(true, |(blocked_at, peer)| {
                order((*blocked_at, peer), (item.blocked_at, text)) == Ordering::Less
            })
        })
        .collect();
    sorted.sort_by(|(left_text, left), (right_text, right)| {
        order((left.blocked_at, left_text), (right.blocked_at, right_text))
    });
    let size = query
        .limit
        .unwrap_or(DEFAULT_BLOCKED_LIMIT)
        .clamp(1, MAX_BLOCKED_LIMIT);
    let more = sorted.len() > size;
    let items: Vec<BlockedPeer> = sorted
        .into_iter()
        .take(size)
        .map(|(_, item)| item)
        .collect();
    let next = if more {
        items.last().map(|last| BlockedCursor {
            blocked_at: last.blocked_at,
            peer: last.peer.clone(),
        })
    } else {
        None
    };
    BlockedPage { items, next }
}
