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
import { RecordIdSchema, UnixMillisSchema } from "./primitives.js";

function notYetImplemented(operation: string): Result<Decision, SocialError> {
  return { ok: false, error: { code: "not_yet_implemented", operation } };
}

function claim(ids: DecisionIds, target: string, now: UnixMillis, decision: string) {
  return {
    id: RecordIdSchema.parse(ids.values[target] ?? `${ids.eventKey}:${target}`),
    target,
    decision,
    decidedAt: UnixMillisSchema.parse(now),
  };
}

function sourceAllowed(
  source: IncomingFriendRequest["source"],
  policy: EffectiveSocialPolicy,
): boolean {
  if (source === "direct") return policy.requestMode === "everyone";
  if (source === "relayed") {
    return policy.accept.relayedRequests !== "drop";
  }
  if (source === "gossip") {
    return policy.accept.gossipInvites !== "drop";
  }
  return false;
}

/** applies an incoming request without trusting its payload as authorization evidence. */
export function decideIncomingFriendRequest(
  snapshot: SocialSnapshot,
  event: IncomingFriendRequest,
  policy: EffectiveSocialPolicy,
  facts: AcceptFacts,
  now: UnixMillis,
  ids: DecisionIds,
): Result<Decision, SocialError> {
  const peerEdge = snapshot.edges.find((edge) => edge.peer_key === event.from);
  if (peerEdge?.status === "blocked") {
    return notYetImplemented("blocked_peer_dropped");
  }
  if (!sourceAllowed(event.source, policy)) {
    return notYetImplemented("indirect_request_dropped");
  }
  const target = `social/request/${event.requestId}`;
  const decision = facts.friendStatus === "blocked"
    ? "blocked"
    : facts.isFriend
      ? "accept"
      : facts.hasOutboundRequest
        ? "accept"
        : "pending";
  const claimId = claim(ids, target, now, decision);
  return {
    ok: true,
    value: {
      delta: {
        operations: [],
        claim: claimId,
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    },
  };
}

/** C0 contract stub; outcome transitions belong to the B3 decision implementation. */
export function decideFriendRequestOutcome(
  snapshot: SocialSnapshot,
  event: FriendRequestOutcomeEvent,
  _policy: EffectiveSocialPolicy,
  now: UnixMillis,
  ids: DecisionIds,
): Result<Decision, SocialError> {
  const outbound = snapshot.outboundRequests.find((request) => request.id === event.requestId);
  if (outbound === undefined) {
    return notYetImplemented("friend_request_outcome_missing_outbound");
  }
  if (outbound.status !== "pending" && outbound.status !== "accepted-pending-ack") {
    return notYetImplemented("friend_request_outcome_not_pending");
  }
  const target = `social/request/${event.requestId}`;
  return {
    ok: true,
    value: {
      delta: {
        operations: [{
          op: "upsert",
          record: {
            kind: "outbound_request",
            record: {
              ...outbound,
              rev: outbound.rev + 1,
              updated_at: now,
              status: event.outcome === "accepted" ? "accepted" : "rejected",
            },
          },
        }],
        claim: claim(ids, target, now, event.outcome),
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    },
  };
}

/** C0 contract stub; resolver behavior remains explicit input, never inferred. */
export function decideResolveRequest(
  snapshot: SocialSnapshot,
  event: ResolveRequestEvent,
  _policy: EffectiveSocialPolicy,
  now: UnixMillis,
  ids: DecisionIds,
): Result<Decision, SocialError> {
  const peerEdge = snapshot.edges.find((edge) => edge.peer_key === event.peer);
  if (peerEdge?.status === "blocked") {
    return notYetImplemented("blocked_peer_dropped");
  }
  const target = `social/request/${event.requestId}`;
  return {
    ok: true,
    value: {
      delta: {
        operations: [],
        claim: claim(ids, target, now, event.outcome),
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    },
  };
}

/** C0 contract stub; pruning semantics belong to the B3 decision implementation. */
export function decidePruneExpired(
  snapshot: SocialSnapshot,
  _policy: EffectiveSocialPolicy,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const operations = [
    ...snapshot.pendingRequests
      .filter((request) => request.expires_at != null && request.expires_at <= now)
      .map((request) => ({
        op: "tombstone" as const,
        record_kind: "pending_request" as const,
        id: RecordIdSchema.parse(request.id),
        expected_rev: request.rev,
        deleted_at: UnixMillisSchema.parse(now),
      })),
    ...snapshot.outboundRequests
      .filter((request) => request.expires_at != null && request.expires_at <= now)
      .map((request) => ({
        op: "tombstone" as const,
        record_kind: "outbound_request" as const,
        id: RecordIdSchema.parse(request.id),
        expected_rev: request.rev,
        deleted_at: UnixMillisSchema.parse(now),
      })),
  ];
  return {
    ok: true,
    value: {
      delta: { operations, claim: null, rateWindows: [], policyTrace: [] },
      effects: [],
    },
  };
}
