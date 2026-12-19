import type { AcceptFacts } from "./accept.js";
import type { DecisionIds, FriendRequestOutcomeEvent, IncomingFriendRequest } from "./decision.js";
import type {
  Decision,
  EffectiveSocialPolicy,
  Result,
  ResolveRequestEvent,
  SocialError,
  SocialSnapshot,
} from "./contracts.js";
import type { UnixMillis } from "./primitives.js";

function notYetImplemented(operation: string): Result<Decision, SocialError> {
  return { ok: false, error: { code: "not_yet_implemented", operation } };
}

/** C0 contract stub; transition semantics belong to the B3 decision implementation. */
export function decideIncomingFriendRequest(
  _snapshot: SocialSnapshot,
  _event: IncomingFriendRequest,
  _policy: EffectiveSocialPolicy,
  _facts: AcceptFacts,
  _now: UnixMillis,
  _ids: DecisionIds,
): Result<Decision, SocialError> {
  return notYetImplemented("decide_incoming_friend_request");
}

/** C0 contract stub; outcome transitions belong to the B3 decision implementation. */
export function decideFriendRequestOutcome(
  _snapshot: SocialSnapshot,
  _event: FriendRequestOutcomeEvent,
  _policy: EffectiveSocialPolicy,
  _now: UnixMillis,
  _ids: DecisionIds,
): Result<Decision, SocialError> {
  return notYetImplemented("decide_friend_request_outcome");
}

/** C0 contract stub; resolver behavior remains explicit input, never inferred. */
export function decideResolveRequest(
  _snapshot: SocialSnapshot,
  _event: ResolveRequestEvent,
  _policy: EffectiveSocialPolicy,
  _now: UnixMillis,
  _ids: DecisionIds,
): Result<Decision, SocialError> {
  return notYetImplemented("decide_resolve_request");
}

/** C0 contract stub; pruning semantics belong to the B3 decision implementation. */
export function decidePruneExpired(
  _snapshot: SocialSnapshot,
  _policy: EffectiveSocialPolicy,
  _now: UnixMillis,
): Result<Decision, SocialError> {
  return notYetImplemented("decide_prune_expired");
}
