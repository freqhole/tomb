//! social's primitive contract: opaque record, request, and effect identifiers,
//! plus JavaScript-safe Unix milliseconds. this is a port-only module with no
//! dependency on stores, services, adapters, clocks, randomness, IO, or apps.
//!
//! module removal: first remove consumer imports and the public-surface
//! contract, then remove `pub mod social;` from the crate root and delete this
//! module.

mod model;
mod primitives;

pub use model::{
    FriendOutcome, FriendRequestStatus, OutboundRequest, PendingRequest, RelayedOutcome,
    RelayedRequest,
};
pub use primitives::{EffectId, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};
