//! portable social records, policy decisions, snapshots, and store ports.
//! policy and contract logic are independent of adapters, transport, clocks,
//! randomness, IO, and app implementations.
//!
//! first-wins claims, effect execution, app facts, and own-device contact sync
//! remain outside this slice. remove consumers and the public-surface
//! contract before removing `pub mod social;` and this module.

mod access;
mod core;
mod friend;
mod policy;
mod profile;
mod request;
mod service;
mod store;
pub mod wire;

pub use self::core::contract::{
    Decision, DecisionClaimState, DeltaOperation, Effect, EffectReceipt, EffectReport,
    EffectStatus, GroupMembership, GroupMembershipSnapshot, OpaqueSocialRecord, OriginProofError,
    RelayQueueItem, SocialDelta, SocialError, SocialRecord, SocialScope, SocialServiceResult,
    SocialSnapshot, SocialStore, SocialStoreError, SocialTransaction,
};
pub(crate) use self::core::contract::{STORED_DECISION_CLAIMS, STORED_RATE_WINDOWS};
pub use self::core::decision::{
    claim_id_for_target, claim_id_lookup_key, decision_ids_for, lock_target_for,
    record_id_lookup_key, request_id_lookup_key, DecisionClaim, DecisionIds, FriendOutcomeProfile,
    FriendRequestOutcomeEvent, IncomingFriendRequest, Introduction, RateWindow, RequestSource,
    SocialRecordKind,
};
pub use self::core::limits::{LimitReached, SocialLimitCounts, SocialLimitName, SocialLimits};
pub(crate) use self::core::limits::{MAX_GROUP_MEMBERS, MAX_PENDING_INVITES, MAX_TAGS_PER_FRIEND};
pub use self::core::model::{
    Avatar, OutboundRequestBody, PartyRef, PendingRequestBody, ProfileCard, RelayedOutcomeBody,
    RelayedRequestBody,
};
pub use self::core::model::{
    FriendOutcome, FriendRequestStatus, OutboundRequest, PendingRequest, RelayedOutcome,
    RelayedRequest,
};
pub use self::core::ordered::{
    select_ordered_page, OrderedCursor, OrderedEntry, OrderedPage, ORDERED_PAGE_MAX,
};
pub use self::core::owner::{SocialOwner, SocialOwnerError};
pub use self::core::primitives::{EffectId, RecordId, RequestId, UnixMillis, MAX_UNIX_MILLIS};
pub use access::rules::{authorize, AuthorizationDecision, AuthorizationPolicy, UnlistedAppPolicy};
pub use access::scope::{
    grants_from_records, grants_from_records_with_policy, AppGrantBody, Caller, Scope, ScopedVerb,
    Verb,
};
pub(crate) use core::decision::valid_request_intro;
pub use friend::blocked::{
    list_blocked, BlockedCursor, BlockedPage, BlockedPeer, BlockedQuery, DEFAULT_BLOCKED_LIMIT,
    MAX_BLOCKED_LIMIT,
};
pub use friend::decide::{ContactCardEvent, LAST_SEEN_MIN_GAP_MS};
pub use friend::labels::ContactCardInput;
pub(crate) use friend::labels::{normalize_tag, valid_tag_list};
pub(crate) use friend::mutuals;
pub use policy::{
    effective_policy, AbuseLimits, AcceptConditionKind, AcceptSettings, BlockedHandling,
    BlockedMode, DigestSource, EffectiveSocialPolicy, GroupIdBounds, IndirectRequestMode,
    KindBounds, KnockAcceptance, KnockSettings, NamespaceBounds, PolicyBounds, PolicyTrace,
    PolicyTraceEntry, PolicyValidationError, RelayKindOverride, RelayKindRule, RelayNamespaceRule,
    RelayPolicy, RelayScope, RelayScopeBounds, RequestMode, ShareAudience, SocialPolicy,
    SocialPolicyBody, TombstonePolicy,
};
pub use profile::contact::Contact;
pub use profile::contact_profile::ContactProfile;
pub(crate) use profile::contact_profile::REQUEST_PROFILE_KEY;
pub(crate) use profile::fields::is_avatar_reference;
pub use profile::fields::{
    default_profile_policy, evaluate_profile_disclosure, validate_avatar, validate_bio,
    validate_display_name, validate_handle, validate_status, ProfileAudience, ProfileAudienceFacts,
    ProfileDisclosure, ProfileDisclosureError, ProfileDisclosureRule, ProfileField, ProfilePolicy,
    ProfileRules, ProfileRulesError, ProfileStatus, PROFILE_AVATAR_MAX_BYTES,
    PROFILE_BIO_MAX_CHARS, PROFILE_BIO_MAX_LINES, PROFILE_DISPLAY_NAME_MAX_CHARS,
    PROFILE_HANDLE_MAX_CHARS, PROFILE_HANDLE_MIN_CHARS, PROFILE_PRESENTATION_NAMESPACE,
    PROFILE_STATUS_EMOJI_MAX_CODE_POINTS, PROFILE_STATUS_MAX_CHARS,
};
pub use profile::presence::{
    accept_presence, may_receive_presence, parse_presence_audience, PresenceAudience,
    DEFAULT_PRESENCE_AUDIENCE,
};
pub use profile::reachability::Reachability;
pub(crate) use profile::reachability::{decide_reachability, Admission, MessageClass};
pub use request::accept::{
    default_accept_rules, evaluate_accept_rules, AcceptAccess, AcceptAction, AcceptCondition,
    AcceptDecision, AcceptError, AcceptFacts, AcceptRule, RelayKind, MAX_ACCEPT_RULES,
};
pub use request::deadline::{
    calculate_friend_outcome_deadline, calculate_friend_request_deadline, DeadlineError,
};
pub use request::decide_local::SendFriendRequestEvent;
pub use request::origin::{
    removal_statement_bytes, statement_bytes, verify_removal, SignedOriginVerifier,
    FRIEND_OUTCOME_DOMAIN, FRIEND_REMOVE_DOMAIN, FRIEND_REQUEST_DOMAIN,
};
pub use request::rate::{record_friend_request_attempt, RequestRateDecision, RequestRateError};
pub use request::tickets::{
    check_ticket_bundles, inline_tickets, ticket_count, CheckedTickets, TicketRefusal,
    TicketRefusalReason, FRIEND_TICKETS_MAX_BYTES, MAX_TICKET_BUNDLES,
};
pub use request::wire::{attach_tickets, friend_outcome_body, friend_request_body, SenderProfile};
pub(crate) use request::wire::{claimed_apps, REQUEST_INTRODUCTION_KEY};
#[cfg(feature = "test-utils")]
pub(crate) use request::wire::{request_apps, REQUEST_APPS_KEY};
pub use service::relay::{
    RelayDelivery, RelayEvent, RelayOriginBinding, RelayOriginVerifier, SocialRelayEngine,
};
pub(crate) use service::runtime::DirectEvent;
pub use service::runtime::{
    SendFriendRequestOutcome, SendRefusal, SentFriendRequest, SocialRuntime,
};
pub use service::settle::EffectExecutor;
pub use service::{SocialService, SocialServiceImpl};
pub use store::memory::MemorySocialStore;
pub use store::sqlite::{load_policy_in_transaction, SqliteSocialStore};
