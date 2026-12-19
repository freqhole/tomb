//! portable social records, policy decisions, snapshots, and store ports.
//! policy and contract logic are independent of adapters, transport, clocks,
//! randomness, IO, and app implementations.
//!
//! first-wins claims, effect execution, app facts, and own-device contact sync
//! remain outside this slice. remove consumers and the public-surface
//! contract before removing `pub mod social;` and this module.

mod accept;
mod contact;
mod contract;
mod deadline;
mod decision;
mod memory;
mod model;
mod policy;
mod primitives;
mod profile;
mod rate;

pub use accept::{
    default_accept_rules, evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptCondition,
    AcceptDecision, AcceptError, AcceptFacts, AcceptRule, RelayKind, MAX_ACCEPT_RULES,
};
pub use contact::Contact;
pub use contract::{
    Decision, DecisionClaimState, DeltaOperation, Effect, EffectReceipt, EffectReport,
    EffectStatus, GroupMembership, GroupMembershipSnapshot, RelayQueueItem, SocialDelta,
    SocialError, SocialRecord, SocialScope, SocialServiceResult, SocialSnapshot, SocialStore,
    SocialStoreError, SocialTransaction,
};
pub use deadline::{
    calculate_friend_outcome_deadline, calculate_friend_request_deadline, DeadlineError,
};
pub use decision::{
    DecisionClaim, DecisionIds, FriendRequestOutcomeEvent, IncomingFriendRequest, Introduction,
    RateWindow, RequestSource, SocialRecordKind,
};
pub use memory::MemorySocialStore;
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
