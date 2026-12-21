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
} from "./primitives.js";
export type { EffectId, RecordId, RequestId, UnixMillis } from "./primitives.js";
export { normalizeProfileCardWithRules } from "./model.js";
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
} from "./model.js";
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
} from "./model.js";
export {
  MAX_ACCEPT_RULES,
  defaultAcceptRules,
  evaluateAccept,
} from "./accept.js";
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
} from "./accept.js";
export {
  calculateFriendOutcomeDeadline,
  calculateFriendRequestDeadline,
  DeadlineError,
} from "./deadline.js";
export type {
  DeadlineErrorCode,
  FriendOutcomeDeadlineInput,
  FriendRequestDeadlineInput,
} from "./deadline.js";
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
} from "./decision.js";
export type {
  DecisionClaim,
  DecisionIds,
  FriendRequestOutcomeEvent,
  IncomingFriendRequest,
  Introduction,
  RateWindow,
  RequestSource,
  SocialRecordKind,
} from "./decision.js";
export {
  ProfileAudienceFactsSchema,
  ProfileAudienceSchema,
  ProfileDisclosureRuleSchema,
  ProfileFieldSchema,
  ProfilePolicySchema,
  defaultProfilePolicy,
  evaluateProfileDisclosure,
} from "./profile.js";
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
} from "./profile.js";
export {
  PROFILE_AVATAR_MAX_BYTES,
  PROFILE_BIO_MAX_CHARS,
  PROFILE_BIO_MAX_LINES,
  PROFILE_DISPLAY_NAME_MAX_CHARS,
  PROFILE_HANDLE_MAX_CHARS,
  PROFILE_HANDLE_MIN_CHARS,
  PROFILE_PRESENTATION_NAMESPACE,
  ProfileRules,
  defaultProfileRuleLimits,
  validateAvatar,
  validateBio,
  validateDisplayName,
  validateHandle,
} from "./profile.js";
export { recordFriendRequestAttempt, RequestRateError } from "./rate.js";
export type { RequestRateDecision } from "./rate.js";
export { ContactProfileSchema } from "./contact-profile.js";
export type { ContactProfile } from "./contact-profile.js";
export {
  ContactSnapshotSchema,
  contactSnapshotFromIntroduction,
} from "./contact.js";
export type { ContactSnapshot } from "./contact.js";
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
} from "./contracts.js";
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
} from "./contracts.js";
export {
  decideFriendRequestOutcome,
  decideIncomingFriendRequest,
  decidePruneExpired,
  decideResolveRequest,
} from "./decide.js";
export {
  LAST_SEEN_MIN_GAP_MS,
  decideContactCard,
  decideFriendLabel,
  decideLastSeen,
} from "./decide-friend.js";
export type { ContactCardEvent, FriendLabelCommand, LastSeenEvent } from "./decide-friend.js";
export {
  ALIAS_MAX_CHARS,
  MAX_TAGS,
  TAG_MAX_CHARS,
  normalizeAlias,
  normalizeContactCard,
  normalizeTag,
  validTagList,
} from "./friend-labels.js";
export type { ContactCardInput, Labelled } from "./friend-labels.js";
export { FriendEdgeService } from "./friend-service.js";
export type { FriendEdgeServiceOptions } from "./friend-service.js";
export {
  DEFAULT_PRESENCE_AUDIENCE,
  acceptPresence,
  mayReceivePresence,
  parsePresenceAudience,
} from "./presence-policy.js";
export type { PresenceAudience } from "./presence-policy.js";
export { createMemorySocialStore } from "./memory.js";
export { createIndexedDbSocialStore } from "./idb.js";
export { socialOwnerKey } from "./owner.js";
export type { SocialOwner } from "./owner.js";
export { SocialService } from "./service.js";
export type {
  RelayDeliveryContext,
  ResolvedFriendRequest,
  SocialOriginBinding,
  SocialOriginVerifier,
  SocialServiceOptions,
  VerifiedSocialOrigin,
} from "./service.js";
export {
  defaultPolicyBounds,
  defaultSocialPolicy,
  effectivePolicy,
  validateSocialPolicy,
  socialPolicyBodySpec,
  socialPolicyBodyFromWire,
  socialPolicyBodyToWire,
} from "./policy.js";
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
} from "./policy.js";
export { authorize } from "./rules.js";
export { appGrantBodySpec, appGrantRecordFromWire, grantsFromRecords } from "./grant.js";
export type { AppGrantRecord } from "./grant.js";
export type {
  AppGrantBody,
  AuthorizationDecision,
  AuthorizationPolicy,
  Caller,
  Scope,
  ScopedVerb,
  UnlistedAppPolicy,
  Verb,
} from "./scope.js";
export { AvatarSchema, PartyRefSchema, ProfileCardSchema } from "./model.js";
export type { Avatar, PartyRef, ProfileCard } from "./model.js";
