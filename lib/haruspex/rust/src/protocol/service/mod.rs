//! `FriendzService` - the presence/heartbeat/dispatch engine.
//!
//! built around a transport-agnostic design: `FriendzService` only tracks
//! presence (who's online, when they
//! were last seen) and local identity/profile data, and [`dispatch`] is a
//! plain function that takes a caller identity and a parsed message and
//! returns what (if anything) to send back. it has zero knowledge of iroh,
//! streams, or connections - a transport (the `iroh` feature's
//! `FriendzProtocolHandler`, or a hypothetical http/
//! websocket binding) is a thin shell around `dispatch` that does nothing
//! but framing + identity extraction, per the design tenet.
//!
//! # what dispatch does and does not decide
//!
//! `dispatch` only auto-replies to messages it can answer from the local
//! presence/profile state it already holds: `profile-request` (if a local
//! profile is configured), `hello` (if local capabilities are configured),
//! and `heartbeat` (echoes back on a peer's first-seen transition, exactly
//! like skein's handler). every other message - friend requests, knocks,
//! acl changes, gossip digests, blob seeks, identity updates, errors, and
//! app extensions - carries real business logic that depends on stores
//! (`FriendStore`, `KnockStore`, `GrantStore`, ...) this service does not
//! hold a handle to by design (per the acl module's own separation of
//! evaluation from storage). those messages are surfaced as
//! [`FriendzEvent::MessageReceived`] for app-level code (holding the
//! relevant stores) to act on. unsupported inputs are instead surfaced as
//! [`FriendzEvent::Unsupported`].
//!
//! # presence tracks the caller, not the message body
//!
//! `dispatch` keys presence bookkeeping off `caller.node_id` - the identity
//! a transport already verified (e.g. iroh's `remote_id()`) - never off a
//! message's own embedded `nodeId` field, which a peer could set to
//! anything. a heartbeat claiming to be from a different node than the one
//! actually holding the connection is not trusted.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize};

use tokio::sync::{mpsc, Mutex, RwLock};
use tokio::time::Instant;

use super::features::Agreed;
use super::messages::{Capabilities, FriendzMessage, UnsupportedReason};
use crate::version::AgentInfo;

mod dispatch;
mod engine;
mod registered;
pub use dispatch::dispatch;
pub use registered::{
    serve_registered_stream, DynamicRegisteredKind, RegisteredDispatchError, RegisteredHandler,
    RegisteredHandlerError, RegisteredRoute, RegisteredRouter,
};

// ---------------------------------------------------------------------------
// local profile
// ---------------------------------------------------------------------------

/// the local peer's own profile data, used to answer `profile-request`.
/// mirrors `profile-response`'s fields (minus `v`).
#[derive(Debug, Clone, Default)]
#[non_exhaustive]
pub struct LocalProfile {
    pub username: String,
    pub bio: String,
    pub avatar_data_url: String,
    pub accent_color: Option<i64>,
    pub profile_doc_id: Option<String>,
    pub profile_updated_at: Option<String>,
    /// self-declared: true if this peer is a reliquary hub node.
    pub is_hub: Option<bool>,
}

impl LocalProfile {
    pub fn new(
        username: impl Into<String>,
        bio: impl Into<String>,
        avatar_data_url: impl Into<String>,
    ) -> Self {
        Self {
            username: username.into(),
            bio: bio.into(),
            avatar_data_url: avatar_data_url.into(),
            ..Self::default()
        }
    }
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

/// events emitted by [`dispatch`] for app-level code to process. carries
/// zero iroh types - `node_id`/`message` are plain data, matching skein's
/// original `FriendzEvent` (which was already transport-agnostic; only the
/// `ProtocolHandler` impl around it was iroh-coupled).
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub enum FriendzEvent {
    /// a peer sent its first heartbeat (or `hello`) - it's now online.
    PeerOnline { node_id: String, username: String },
    /// a peer timed out or sent an offline announcement.
    PeerOffline { node_id: String },
    /// any message was received from a peer (including ones `dispatch`
    /// already auto-replied to) - the single hook app-level code uses to
    /// react to friend requests, knocks, acl changes, gossip digests, blob
    /// seeks, identity updates, and app extensions.
    MessageReceived {
        from_node_id: String,
        message: Box<FriendzMessage>,
    },
    /// opt-in raw digest, validated and filtered using the normal codec.
    GossipDigestRaw {
        from_node_id: String,
        sidecar: super::codec::GossipDigestSidecar,
    },
    /// transport facts for one digest, not proof of any relayed origin.
    /// the host must authenticate the caller, resolve its peer key, and
    /// verify origin and authorization separately.
    GossipDigestStream {
        from_node_id: String,
        agreed: Option<Agreed>,
        /// the valid agent in the peer's hello on this stream, if any.
        agent: Option<AgentInfo>,
        payload_bytes: usize,
        sidecar: super::codec::GossipDigestSidecar,
    },
    Unsupported {
        from_node_id: String,
        message_type: String,
        reason: UnsupportedReason,
    },
}

// ---------------------------------------------------------------------------
// the response a dispatch call produces
// ---------------------------------------------------------------------------

/// what [`dispatch`] wants the transport to do after handling one inbound
/// message.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
// boxing a variant changes the public enum; listed for a later api change.
#[allow(clippy::large_enum_variant)]
pub enum FriendzResponse {
    /// nothing to send back over this connection.
    None,
    /// send exactly one message back to the caller.
    Message(FriendzMessage),
}

// ---------------------------------------------------------------------------
// FriendzService
// ---------------------------------------------------------------------------

struct PresenceState {
    last_seen: HashMap<String, Instant>,
}

/// the transport-agnostic presence/heartbeat/dispatch engine. clone is
/// cheap conceptually, but this type is normally shared behind an `Arc` (see
/// the `iroh` feature's `FriendzProtocolHandler`, which wraps
/// `Arc<FriendzService>`).
pub struct FriendzService {
    local_node_id: String,
    local_username: RwLock<String>,
    local_profile: RwLock<Option<LocalProfile>>,
    local_capabilities: RwLock<Option<Capabilities>>,
    presence: Mutex<PresenceState>,
    unsupported_total: AtomicUsize,
    unsupported_seen: Mutex<HashSet<(String, String)>>,
    peer_features: Mutex<HashMap<String, Agreed>>,
    peer_agents: Mutex<HashMap<String, AgentInfo>>,
    gossip_sidecar_enabled: AtomicBool,
    gossip_stream_context_enabled: AtomicBool,
    events: mpsc::UnboundedSender<FriendzEvent>,
}

impl std::fmt::Debug for FriendzService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FriendzService")
            .field("local_node_id", &self.local_node_id)
            .finish_non_exhaustive()
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod gossip_tests;
