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
