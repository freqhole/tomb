//! portable social records, policy decisions, snapshots, and store ports.
//! policy and contract logic are independent of adapters, transport, clocks,
//! randomness, IO, and app implementations.
//!
//! first-wins claims, effect execution, app facts, and own-device contact sync
//! remain outside this slice. remove consumers and the public-surface
//! contract before removing `pub mod social;` and this module.

mod accept;
#[cfg(test)]
mod block_resend_tests;
#[cfg(test)]
mod block_tests;
mod blocked;
mod contact;
mod contract;
mod deadline;
mod decide_support;
mod decision;
mod edge;
mod local;
mod memory;
mod model;
mod owner;
mod policy;
mod primitives;
mod profile;
mod rate;
mod relay_engine;
mod rules;
mod runtime;
#[cfg(test)]
mod runtime_tests;
mod scope;
mod service;
mod settle;
mod sqlite;
#[cfg(test)]
mod transition_tests;
pub mod wire;
mod wire_bodies;

pub use accept::{
    default_accept_rules, evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptCondition,
    AcceptDecision, AcceptError, AcceptFacts, AcceptRule, RelayKind, MAX_ACCEPT_RULES,
};
pub use blocked::{
    list_blocked, BlockedCursor, BlockedPage, BlockedPeer, BlockedQuery, DEFAULT_BLOCKED_LIMIT,
    MAX_BLOCKED_LIMIT,
};
pub use contact::Contact;
pub use contract::{
    Decision, DecisionClaimState, DeltaOperation, Effect, EffectReceipt, EffectReport,
    EffectStatus, GroupMembership, GroupMembershipSnapshot, OpaqueSocialRecord, RelayQueueItem,
    SocialDelta, SocialError, SocialRecord, SocialScope, SocialServiceResult, SocialSnapshot,
    SocialStore, SocialStoreError, SocialTransaction,
};
pub use deadline::{
    calculate_friend_outcome_deadline, calculate_friend_request_deadline, DeadlineError,
};
pub use decision::{
    claim_id_for_target, claim_id_lookup_key, decision_ids_for, lock_target_for,
    record_id_lookup_key, request_id_lookup_key, DecisionClaim, DecisionIds,
    FriendRequestOutcomeEvent, IncomingFriendRequest, Introduction, RateWindow, RequestSource,
    SocialRecordKind,
};
pub use local::SendFriendRequestEvent;
pub use memory::MemorySocialStore;
pub use model::{
    Avatar, OutboundRequestBody, PartyRef, PendingRequestBody, ProfileCard, RelayedOutcomeBody,
    RelayedRequestBody,
};
pub use model::{
    FriendOutcome, FriendRequestStatus, OutboundRequest, PendingRequest, RelayedOutcome,
    RelayedRequest,
};
pub use owner::{SocialOwner, SocialOwnerError};
pub use policy::{
    effective_policy, AbuseLimits, AcceptConditionKind, AcceptSettings, BlockedHandling,
    BlockedMode, DigestSource, EffectiveSocialPolicy, GroupIdBounds, IndirectRequestMode,
    KindBounds, KnockAcceptance, KnockSettings, NamespaceBounds, PolicyBounds, PolicyTrace,
    PolicyTraceEntry, PolicyValidationError, RelayKindOverride, RelayKindRule, RelayNamespaceRule,
    RelayPolicy, RelayScope, RelayScopeBounds, RequestMode, ShareAudience, SocialPolicy,
    SocialPolicyBody, TombstonePolicy,
};
pub use primitives::{EffectId, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};
pub use profile::{
    default_profile_policy, evaluate_profile_disclosure, validate_avatar, validate_bio,
    validate_display_name, validate_handle, ProfileAudience, ProfileAudienceFacts,
    ProfileDisclosure, ProfileDisclosureError, ProfileDisclosureRule, ProfileField, ProfilePolicy,
    ProfileRules, ProfileRulesError, PROFILE_AVATAR_MAX_BYTES, PROFILE_BIO_MAX_CHARS,
    PROFILE_BIO_MAX_LINES, PROFILE_DISPLAY_NAME_MAX_CHARS, PROFILE_HANDLE_MAX_CHARS,
    PROFILE_HANDLE_MIN_CHARS, PROFILE_PRESENTATION_NAMESPACE,
};
pub use rate::{record_friend_request_attempt, RequestRateDecision, RequestRateError};
pub use relay_engine::{
    RelayDelivery, RelayEvent, RelayOriginBinding, RelayOriginVerifier, SocialRelayEngine,
};
pub use rules::{authorize, AuthorizationDecision, AuthorizationPolicy, UnlistedAppPolicy};
pub use runtime::{SendFriendRequestOutcome, SendRefusal, SentFriendRequest, SocialRuntime};
pub use scope::{
    grants_from_records, grants_from_records_with_policy, AppGrantBody, Caller, Scope, ScopedVerb,
    Verb,
};
pub use service::{SocialService, SocialServiceImpl};
pub use settle::EffectExecutor;
pub use sqlite::{load_policy_in_transaction, SqliteSocialStore};
pub use wire_bodies::{friend_outcome_body, friend_request_body, SenderProfile};
