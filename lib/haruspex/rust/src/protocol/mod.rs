//! the unified friendz peer protocol - message types, codec, the
//! transport-agnostic `FriendzService`/`dispatch` engine, and gossip digest
//! computation/merge logic.
//!
//! ALPN `freqhole-friendz/1` ([`messages::FRIENDZ_ALPN`]). every handler in
//! this module family is transport-agnostic by construction: [`dispatch`]
//! and [`FriendzService`] carry zero iroh (or any other transport) types.
//! the `iroh` cargo feature (`iroh_transport`) is the one place iroh types
//! appear - a thin `ProtocolHandler` shell around `dispatch`.

pub mod codec;
pub mod features;
pub mod gossip;
pub(crate) mod kinds;
pub mod messages;
mod registry;
pub mod service;
mod wire;

#[cfg(feature = "iroh")]
pub mod iroh_transport;

pub use codec::{encode_message, read_message, read_raw_payload, write_message, CodecError};
pub use features::{
    haruspex_features, negotiate, peer_relays, Agreed, Features, RELAY_FEATURE, RELAY_VERSION,
};
pub use gossip::{build_gossip_digest, merge_gossip_digest, GossipMergeResult};
pub use messages::{
    drop_unsupported_digest_entries, is_request_type, BrowseCapability, Capabilities, CoreMessage,
    FriendRequestOutcomeKind, FriendzMessage, GossipDigestFriendRequestOutcome,
    GossipDigestPendingFriendRequest, GossipDigestPendingKnock, GossipDigestProfileEntry,
    UnsupportedMessage, UnsupportedReason, WireKnockScope, CORE_MESSAGE_TYPES, DISCOVERY_SWEEP_MS,
    FRIENDZ_ALPN, HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, MAX_V,
};
pub use registry::{get_kind, DecodeKind, EncodeKind, KindEntry, KINDS};
pub use service::{dispatch, FriendzEvent, FriendzResponse, FriendzService, LocalProfile};

#[cfg(feature = "iroh")]
pub use iroh_transport::{FriendzProtocolHandler, FriendzTransportError};
