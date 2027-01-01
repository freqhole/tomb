//! who may see that we are online, and whether a presence message we received is acceptable.
//! pure decisions; the transport supplies the sender's key, the message body never does.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zod_gen_derive::ZodSchema;

use crate::friend::{FriendEdge, FriendStatus};
use crate::identity::PeerKey;

/// who a person shares their presence with. `network` (friends of friends and relays) is
/// reserved and not implemented: it reads as `nobody`, as does every unknown or malformed value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize, ZodSchema)]
pub enum PresenceAudience {
    #[default]
    #[serde(rename = "friends")]
    Friends,
    #[serde(rename = "everyone")]
    Everyone,
    #[serde(rename = "nobody")]
    Nobody,
}

pub const DEFAULT_PRESENCE_AUDIENCE: PresenceAudience = PresenceAudience::Friends;

/// reads a stored or received audience; anything that is not a known, implemented value fails closed.
pub fn parse_presence_audience(value: &Value) -> PresenceAudience {
    match value.as_str() {
        Some("friends") => PresenceAudience::Friends,
        Some("everyone") => PresenceAudience::Everyone,
        _ => PresenceAudience::Nobody,
    }
}

fn live(edge: Option<&FriendEdge>) -> Option<&FriendEdge> {
    edge.filter(|edge| edge.deleted_at.is_none())
}

fn is_friend(edge: Option<&FriendEdge>) -> bool {
    live(edge)
        .is_some_and(|edge| matches!(edge.status, FriendStatus::Accepted | FriendStatus::Allowed))
}

/// whether our presence may go to a peer whose edge is `edge` (`None` for a stranger).
pub fn may_receive_presence(audience: PresenceAudience, edge: Option<&FriendEdge>) -> bool {
    if audience == PresenceAudience::Nobody {
        return false;
    }
    if live(edge).is_some_and(|edge| edge.status == FriendStatus::Blocked) {
        return false;
    }
    audience == PresenceAudience::Everyone || is_friend(edge)
}

/// whether a presence message is acceptable: the peer the transport authenticated is a
/// non-blocked friend whose edge names that same key. a node id inside the message is not an input.
pub fn accept_presence(edge: Option<&FriendEdge>, transport_peer: Option<&PeerKey>) -> bool {
    let Some(transport_peer) = transport_peer else {
        return false;
    };
    is_friend(edge) && edge.and_then(|edge| edge.peer_key.as_ref()) == Some(transport_peer)
}
