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
pub mod relay;
pub mod service;
mod wire;

#[cfg(feature = "iroh")]
pub mod iroh_transport;

pub use codec::{
    encode_gossip_digest, encode_message, encode_message_with_registry, read_message,
    read_message_with_registry, read_raw_payload, write_gossip_digest, write_message,
    write_message_with_registry, CodecError, GossipDigestSidecar,
};
pub use features::{
    haruspex_features, negotiate, peer_relays, Agreed, Features, GROUPS_FEATURE, GROUPS_VERSION,
    INBOX_FEATURE, INBOX_VERSION, RELAY_FEATURE, RELAY_VERSION, SEAL_TICKETS_FEATURE,
    SEAL_TICKETS_VERSION,
};
pub use gossip::{build_gossip_digest, merge_gossip_digest, GossipMergeResult};
pub use kinds::groups::{
    GroupAnswer, GroupCard, GroupInvite, GroupMessage, GroupNotice, GroupNoticeKind, GroupReply,
    GROUP_KINDS,
};
pub use kinds::relay_items::{
    RelayAckReason, RelayAckResult, RelayApps, RelayAppsAny, RelayClass, RelayGetBy,
    RelayKindLimits, RelayListingEntry, RelayMessage, RelayProof, RelayPurgeMine, RelayPurgeScope,
    RelayQuota, RelayWireItem, MAX_RELAY_BATCH, MAX_RELAY_LIST, MAX_RELAY_PAYLOAD_BYTES,
    MAX_RELAY_V2_PAYLOAD_BYTES, RELAY_ITEMS_FEATURE, RELAY_ITEMS_MAX_V, RELAY_ITEMS_VERSION,
    RELAY_ITEM_KINDS, RELAY_LOCATOR_KIND,
};
pub use kinds::requester_knock::{
    decode_requester_knock_outcome_v1, encode_requester_knock_outcome_v1,
};
pub use kinds::seal_tickets::{
    SealTicketsMessage, MAX_SEAL_TICKET_BUNDLES, MAX_SEAL_TICKET_DEVICE_CHARS, SEAL_TICKETS_KIND,
    SEAL_TICKETS_KINDS, SEAL_TICKETS_REQUEST_KIND,
};
pub use messages::{
    drop_unsupported_digest_entries, is_request_type, BrowseCapability, Capabilities, CoreMessage,
    FriendRequestOutcomeKind, FriendzMessage, GossipDigestFriendRequestOutcome,
    GossipDigestPendingFriendRequest, GossipDigestPendingKnock, GossipDigestProfileEntry, InviteOp,
    UnsupportedMessage, UnsupportedReason, WireKnockScope, CORE_MESSAGE_TYPES, DISCOVERY_SWEEP_MS,
    FRIENDZ_ALPN, HEARTBEAT_INTERVAL_MS, HEARTBEAT_TIMEOUT_MS, MAX_V,
};
pub use registry::{get_kind, DecodeKind, EncodeKind, KindEntry, KINDS};
pub use relay::{
    dispatch_relay_payload, RelayDispatch, RelayKindEntry, INBOX_ITEM_KIND, INBOX_NAMESPACE,
    RELAY_KINDS,
};
pub use service::{
    dispatch, serve_registered_stream, DynamicRegisteredKind, FriendzEvent, FriendzResponse,
    FriendzService, LocalProfile, RegisteredDispatchError, RegisteredHandler,
    RegisteredHandlerError, RegisteredRoute, RegisteredRouter,
};
pub use wire::register_types as register_schema_types;
pub use wire::{
    decode_with_registry, encode_with_registry, is_request_with_registry, RegisteredKind,
    RegisteredMessage,
};

#[cfg(feature = "iroh")]
pub use iroh_transport::{FriendzProtocolHandler, FriendzTransportError};
