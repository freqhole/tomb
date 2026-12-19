//! social's primitive contract: opaque record, request, and effect identifiers,
//! plus JavaScript-safe Unix milliseconds. this is a port-only module with no
//! dependency on stores, services, adapters, clocks, randomness, IO, or apps.
//!
//! module removal: first remove consumer imports and the public-surface
//! contract, then remove `pub mod social;` from the crate root and delete this
//! module.

mod accept;
mod deadline;
mod decision;
mod model;
mod policy;
mod primitives;
mod profile;
mod rate;

pub use accept::{
    default_accept_rules, evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptCondition,
    AcceptDecision, AcceptError, AcceptFacts, AcceptRule, RelayKind, MAX_ACCEPT_RULES,
};
pub use deadline::{
    calculate_friend_outcome_deadline, calculate_friend_request_deadline, DeadlineError,
};
pub use decision::{
    DecisionClaim, DecisionIds, FriendRequestOutcomeEvent, IncomingFriendRequest, Introduction,
    RateWindow, RequestSource, SocialRecordKind,
};
pub use model::{
    FriendOutcome, FriendRequestStatus, OutboundRequest, PendingRequest, RelayedOutcome,
    RelayedRequest,
};
pub use policy::{
    effective_policy, AbuseLimits, AcceptConditionKind, AcceptSettings, BlockedHandling,
    BlockedMode, DigestSource, EffectiveSocialPolicy, GroupIdBounds, IndirectRequestMode,
    KindBounds, KnockAcceptance, KnockSettings, NamespaceBounds, PolicyBounds, PolicyTrace,
    PolicyTraceEntry, PolicyValidationError, RelayKindOverride, RelayKindRule, RelayNamespaceRule,
    RelayPolicy, RelayScope, RelayScopeBounds, RequestMode, ShareAudience, SocialPolicy,
    TombstonePolicy,
};
pub use primitives::{EffectId, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};
pub use profile::{
    default_profile_policy, evaluate_profile_disclosure, ProfileAudience, ProfileAudienceFacts,
    ProfileDisclosure, ProfileDisclosureError, ProfileDisclosureRule, ProfileField, ProfilePolicy,
};
pub use rate::{record_friend_request_attempt, RequestRateDecision, RequestRateError};
