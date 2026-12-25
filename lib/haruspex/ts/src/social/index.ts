/**
 * opaque social identifier and unix-millisecond contracts.
 *
 * this module is the public port for social primitives. it has no clock,
 * randomness, io, global state, or app imports. remove it when callers no
 * longer need these shared social contracts.
 */
export {
  EffectIdSchema,
  RecordIdSchema,
  RequestIdSchema,
  UnixMillisSchema,
} from "./core/primitives.js";
export type { EffectId, RecordId, RequestId, UnixMillis } from "./core/primitives.js";
export { normalizeProfileCardWithRules } from "./core/model.js";
export {
  FriendRequestStatusSchema,
  FriendOutcomeSchema,
  pendingRequestSchema,
  outboundRequestSchema,
  relayedRequestSchema,
  relayedOutcomeSchema,
  pendingRequestFromWire,
  outboundRequestFromWire,
  relayedRequestFromWire,
  relayedOutcomeFromWire,
  pendingRequestToWire,
  outboundRequestToWire,
  relayedRequestToWire,
  relayedOutcomeToWire,
} from "./core/model.js";
export type {
  KnownFriendRequestStatus,
  FriendRequestStatus,
  KnownFriendOutcome,
  FriendOutcome,
  SocialRecordOptions,
  PendingRequest,
  OutboundRequest,
  RelayedRequest,
  RelayedOutcome,
} from "./core/model.js";
export {
  MAX_ACCEPT_RULES,
  defaultAcceptRules,
  evaluateAccept,
} from "./request/accept.js";
export type {
  AcceptAction,
  AcceptCondition,
  AcceptEvaluation,
  AcceptEvaluationError,
  AcceptEvaluationErrorCode,
  AcceptEvaluationResult,
  AcceptFacts,
  AcceptRule,
  FriendStatus,
} from "./request/accept.js";
export {
  calculateFriendOutcomeDeadline,
  calculateFriendRequestDeadline,
  DeadlineError,
} from "./request/deadline.js";
export type {
  DeadlineErrorCode,
  FriendOutcomeDeadlineInput,
  FriendRequestDeadlineInput,
} from "./request/deadline.js";
export {
  DecisionClaimSchema,
  DecisionIdsSchema,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  IntroductionSchema,
  RateWindowSchema,
  RequestSourceSchema,
  SocialRecordKindSchema,
  decisionClaimToWire,
  decisionIdsToWire,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
  claimIdLookupKey,
  lockTargetFor,
  socialRecordKindToWire,
} from "./core/decision.js";
export type {
  DecisionClaim,
  DecisionIds,
  FriendRequestOutcomeEvent,
  IncomingFriendRequest,
  Introduction,
  RateWindow,
  RequestSource,
  SocialRecordKind,
} from "./core/decision.js";
export {
  ProfileAudienceFactsSchema,
  ProfileAudienceSchema,
  ProfileDisclosureRuleSchema,
  ProfileFieldSchema,
  ProfilePolicySchema,
  defaultProfilePolicy,
  evaluateProfileDisclosure,
} from "./profile/profile.js";
export type {
  ProfileAudience,
  ProfileAudienceFacts,
  ProfileDisclosure,
  ProfileDisclosureError,
  ProfileDisclosureResult,
  ProfileDisclosureRule,
  ProfileField,
  ProfilePolicy,
  ProfileRulesError,
  ProfileRuleLimits,
  ProfileRulesResult,
  ProfileStatus,
} from "./profile/profile.js";
export {
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_BIO_MAX_CHARS,
  PROFILE_BIO_MAX_LINES,
  PROFILE_DISPLAY_NAME_MAX_CHARS,
  PROFILE_HANDLE_MAX_CHARS,
  PROFILE_HANDLE_MIN_CHARS,
  PROFILE_PRESENTATION_NAMESPACE,
  PROFILE_STATUS_MAX_CHARS,
  ProfileRules,
  defaultProfileRuleLimits,
  validateAvatar,
  validateBio,
  validateDisplayName,
  validateHandle,
  validateStatus,
} from "./profile/profile.js";
export { recordFriendRequestAttempt, RequestRateError } from "./request/rate.js";
export type { RequestRateDecision } from "./request/rate.js";
export { ContactProfileSchema } from "./profile/contact-profile.js";
export type { ContactProfile } from "./profile/contact-profile.js";
export {
  ContactSnapshotSchema,
  contactSnapshotFromIntroduction,
} from "./profile/contact.js";
export type { ContactSnapshot } from "./profile/contact.js";
export {
  DecisionClaimStateSchema,
  DecisionSchema,
  DeltaOperationSchema,
  deltaOperationSchema,
  decisionClaimStateSchema,
  decisionSchema,
  EffectReceiptSchema,
  EffectReportSchema,
  EffectSchema,
  GroupMembershipQuerySchema,
  GroupMembershipSchema,
  GroupMembershipSnapshotSchema,
  RelayDigestEventSchema,
  RelayQueueItemSchema,
  ResolveRequestEventSchema,
  SocialDeltaSchema,
  socialDeltaSchema,
  SocialEventSchema,
  SocialRecordSchema,
  socialRecordSchema,
  SocialScopeSchema,
  SocialServiceResultSchema,
  SocialSnapshotSchema,
  socialSnapshotSchema,
  socialServiceResultSchema,
  validateSocialSnapshot,
  opaqueSocialRecordSchema,
  SocialStoreError,
} from "./core/contracts.js";
export type {
  Decision,
  DecisionClaimState,
  DeltaOperation,
  Effect,
  EffectReceipt,
  EffectReport,
  GroupId,
  GroupMembership,
  GroupMembershipError,
  GroupMembershipProvider,
  GroupMembershipQuery,
  GroupMembershipSnapshot,
  OpaqueSocialRecord,
  RelayQueueItem,
  RelayDigestEvent,
  ResolveRequestEvent,
  Result,
  SocialDecisionEvent,
  SocialEvent,
  SocialError,
  SocialEventSchemaOutput,
  SocialRecord,
  SocialScope,
  SocialServiceResult,
  SocialSnapshot,
  SocialStore,
  SocialStoreErrorCode,
  SocialTransaction,
} from "./core/contracts.js";
export {
  decideFriendRequestOutcome,
  decideIncomingFriendRequest,
  decidePruneExpired,
  decideResolveRequest,
} from "./request/decide.js";
export {
  LAST_SEEN_MIN_GAP_MS,
  decideContactCard,
  decideFriendLabel,
  decideLastSeen,
} from "./friend/decide.js";
export type { ContactCardEvent, FriendLabelCommand, LastSeenEvent } from "./friend/decide.js";
export {
  ALIAS_MAX_CHARS,
  TAG_MAX_CHARS,
  normalizeAlias,
  normalizeContactCard,
  normalizeTag,
  validTagList,
} from "./friend/labels.js";
export type { ContactCardInput, Labelled } from "./friend/labels.js";
export { DEFAULT_SOCIAL_LIMITS, SOCIAL_LIMIT_BOUNDS, checkLimit, resolveLimits } from "./core/limits.js";
export type { LimitReached, SocialLimitCounts, SocialLimitName, SocialLimits } from "./core/limits.js";
export { FriendEdgeService } from "./friend/service.js";
export type { FriendEdgeServiceOptions } from "./friend/service.js";
export {
  DEFAULT_PRESENCE_AUDIENCE,
  acceptPresence,
  mayReceivePresence,
  parsePresenceAudience,
} from "./profile/presence.js";
export type { PresenceAudience } from "./profile/presence.js";
export { createMemorySocialStore } from "./store/memory.js";
export { createIndexedDbSocialStore } from "./store/idb.js";
export { socialOwnerKey } from "./core/owner.js";
export type { SocialOwner } from "./core/owner.js";
export { SocialService } from "./service/service.js";
export type { RelayDeliveryContext } from "./service/relay.js";
export type { ResolvedFriendRequest } from "./service/resolve.js";
export type { SocialServiceOptions } from "./service/support.js";
export {
  evidenceId,
  FRIEND_OUTCOME_DOMAIN,
  FRIEND_REQUEST_DOMAIN,
  signedOriginVerifier,
  statementBytes,
} from "./request/origin.js";
export type {
  SocialOriginBinding,
  SocialOriginVerifier,
  VerifiedSocialOrigin,
} from "./request/origin.js";
export {
  checkTicketBundles, FRIEND_TICKETS_MAX_BYTES, inlineTickets, MAX_TICKET_BUNDLES, ticketCount,
} from "./request/tickets.js";
export type { CheckedTickets, TicketRefusal, TicketRefusalReason } from "./request/tickets.js";
export {
  defaultPolicyBounds,
  defaultSocialPolicy,
  effectivePolicy,
  validateSocialPolicy,
  socialPolicyBodySpec,
  socialPolicyBodyFromWire,
  socialPolicyBodyToWire,
} from "./policy/validate.js";
export type {
  AbuseLimits,
  AcceptConditionKind,
  AcceptSettings,
  BlockedHandling,
  EffectiveSocialPolicy,
  GroupIdBounds,
  JsonValue,
  KindBounds,
  KnockSettings,
  NamespaceBounds,
  PolicyBounds,
  PolicyResult,
  PolicyTrace,
  PolicyTraceEntry,
  PolicyValidationError,
  RelayKindOverride,
  RelayKindRule,
  RelayNamespaceRule,
  RelayScope,
  RelayScopeBounds,
  RelaySettings,
  RequestMode,
  ShareAudience,
  SocialPolicy,
  SocialPolicyBody,
  TombstonePolicy,
} from "./policy/validate.js";
export { authorize } from "./access/rules.js";
export { appGrantBodySpec, appGrantRecordFromWire, grantsFromRecords } from "./access/grant.js";
export type { AppGrantRecord } from "./access/grant.js";
export type {
  AppGrantBody,
  AuthorizationDecision,
  AuthorizationPolicy,
  Caller,
  Scope,
  ScopedVerb,
  UnlistedAppPolicy,
  Verb,
} from "./access/scope.js";
export { AvatarSchema, PartyRefSchema, ProfileCardSchema } from "./core/model.js";
export type { Avatar, PartyRef, ProfileCard } from "./core/model.js";
