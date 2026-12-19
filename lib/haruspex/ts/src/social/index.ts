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
} from "./profile.js";
export { recordFriendRequestAttempt, RequestRateError } from "./rate.js";
export type { RequestRateDecision } from "./rate.js";
export {
  defaultPolicyBounds,
  defaultSocialPolicy,
  effectivePolicy,
  validateSocialPolicy,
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
  TombstonePolicy,
} from "./policy.js";
