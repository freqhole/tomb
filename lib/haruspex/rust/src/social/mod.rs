//! social's primitive contract: opaque record, request, and effect identifiers,
//! plus JavaScript-safe Unix milliseconds. this is a port-only module with no
//! dependency on stores, services, adapters, clocks, randomness, IO, or apps.
//!
//! module removal: first remove consumer imports and the public-surface
//! contract, then remove `pub mod social;` from the crate root and delete this
//! module.

mod accept;
mod deadline;
mod model;
mod primitives;

pub use accept::{
    default_accept_rules, evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptCondition,
    AcceptDecision, AcceptError, AcceptFacts, AcceptRule, RelayKind, MAX_ACCEPT_RULES,
};
pub use deadline::{calculate_friend_request_deadline, DeadlineError};
pub use model::{
    FriendOutcome, FriendRequestStatus, OutboundRequest, PendingRequest, RelayedOutcome,
    RelayedRequest,
};
pub use primitives::{EffectId, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};
