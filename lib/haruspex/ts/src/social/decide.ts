import { evaluateAccept, type AcceptAction, type AcceptFacts } from "./accept.js";
import { calculateFriendRequestDeadline } from "./deadline.js";
import {
  claimIdLookupKey,
  DecisionIdsSchema,
  lockTargetFor,
  type DecisionIds,
  type FriendRequestOutcomeEvent,
  type IncomingFriendRequest,
} from "./decision.js";
import type {
  DeltaOperation,
  Decision,
  EffectiveSocialPolicy,
  Result,
  ResolveRequestEvent,
  SocialError,
  SocialSnapshot,
} from "./contracts.js";
import type { UnixMillis } from "./primitives.js";
import { RecordIdSchema, UnixMillisSchema, type RecordId } from "./primitives.js";
import { pendingRequestFromWire } from "./model.js";

interface ClaimReference {
  readonly id: RecordId;
  readonly target: string;
}

function claimReference(
  ids: DecisionIds,
  eventKind: string,
  peer: IncomingFriendRequest["from"],
  requestId: string,
): Result<ClaimReference, SocialError> {
  const parsedIds = DecisionIdsSchema.safeParse({
    event_key: ids?.eventKey,
    values: ids?.values,
  });
  if (!parsedIds.success) {
    return {
      ok: false,
      error: { code: "invalid_record", field: "decision_ids", reason: "invalid decision ids" },
    };
  }
  let target: string;
  try {
    target = lockTargetFor(peer, requestId, eventKind);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "claim.target",
        reason: error instanceof Error ? error.message : "invalid claim target",
      },
    };
  }
  const key = claimIdLookupKey(parsedIds.data.eventKey, eventKind, target);
  const id = RecordIdSchema.safeParse(parsedIds.data.values[key]);
  if (!id.success) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "decision_ids.values",
        reason: `missing stable claim id: ${key}`,
      },
    };
  }
  return { ok: true, value: { id: id.data, target } };
}

function sourceAllowed(
  source: IncomingFriendRequest["source"],
  policy: EffectiveSocialPolicy,
): boolean {
  if (policy.requestMode !== "everyone") return false;
  if (source === "direct") return true;
  if (source === "relayed") {
    return policy.accept.relayedRequests !== "drop";
  }
  if (source === "gossip") {
    return policy.accept.gossipInvites !== "drop";
  }
  return false;
}

function claimedDecision(
  claimReference: ClaimReference,
  now: UnixMillis,
  decision: string,
  policy: EffectiveSocialPolicy,
  operations: readonly DeltaOperation[] = [],
): Decision {
  return {
    delta: {
      operations,
      claim: {
        id: claimReference.id,
        target: claimReference.target,
        decision,
        decidedAt: UnixMillisSchema.parse(now),
      },
      rateWindows: [],
      policyTrace: policy.trace,
    },
    effects: [],
  };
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
  const claimInfo = claimReference(ids, "incoming_friend_request", event.from, event.requestId);
  if (!claimInfo.ok) return claimInfo;
  const claimRef = claimInfo.value;
  const peerEdge = snapshot.edges.find((edge) => edge.peer_key === event.from);
  if (peerEdge?.status === "blocked" || facts.friendStatus === "blocked") {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_blocked", policy) };
  }
  if (!sourceAllowed(event.source, policy)) {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_request_mode", policy) };
  }

  const outbound = snapshot.outboundRequests.find((request) =>
    request.to.key === event.from &&
    request.status === "pending" &&
    request.deleted_at == null &&
    (request.expires_at == null || request.expires_at > now)
  );
  const friendStatus = peerEdge?.status ?? null;
  const trustedFacts: AcceptFacts = {
    ...facts,
    friendStatus,
    isFriend: friendStatus === "accepted" || friendStatus === "allowed",
    hasOutboundRequest: outbound !== undefined,
  };
  const evaluated = evaluateAccept(policy.accept.rules, trustedFacts);
  if (!evaluated.ok) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "accept.rules",
        reason: evaluated.error.message,
      },
    };
  }
  if (evaluated.value.kind === "blocked") {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_blocked", policy) };
  }
  const action: AcceptAction = evaluated.value.action;
  if (action === "ignore") {
    return { ok: true, value: claimedDecision(claimRef, now, "ignore", policy) };
  }
  const status = action === "accept" ? "accepted" : action === "reject" ? "rejected" : "pending";
  const existing = snapshot.pendingRequests.find((request) => request.id === event.requestId);
  let expiresAt: UnixMillis;
  try {
    expiresAt = calculateFriendRequestDeadline({
      now,
      originalSentAt: event.sentAt,
      carriedExpiresAt: event.expiresAt,
      existingDeadline: existing?.expires_at,
      ttlDays: policy.relay.ttlDays,
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "incoming friend request expiry",
        reason: error instanceof Error ? error.message : "invalid request deadline",
      },
    };
  }
  if (expiresAt <= now) {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_expired", policy) };
  }
  const avatar = event.introduction.avatar == null
    ? null
    : event.introduction.avatar.startsWith("blake3:")
      ? { kind: "blake3" as const, value: event.introduction.avatar.slice("blake3:".length) }
      : { kind: "data_url" as const, value: event.introduction.avatar };
  const profileExt = event.introduction.accent == null
    ? {}
    : { presentation: { v: 1, accent: event.introduction.accent } };
  let pending;
  try {
    pending = pendingRequestFromWire({
      id: event.requestId,
      rev: existing === undefined ? 0 : existing.rev + 1,
      updated_at: now,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: {},
      request_id: event.requestId,
      from: {
        key: event.from,
        card: {
          display_name: event.introduction.name,
          bio: event.introduction.bio,
          avatar,
          ext: profileExt,
        },
      },
      received_at: now,
      status,
      relayed_by: event.relayedBy,
      expires_at: expiresAt,
      message: event.introduction.message,
      via: event.introduction.via,
      vouched_by: event.introduction.vouchedBy,
    });
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "incoming friend request",
        reason: error instanceof Error ? error.message : "invalid pending request",
      },
    };
  }
  const operations: DeltaOperation[] = [{
    op: "upsert",
    record: { kind: "pending_request", record: pending },
  }];
  if (status === "accepted" && outbound !== undefined) {
    if (outbound.rev === Number.MAX_SAFE_INTEGER) {
      return {
        ok: false,
        error: {
          code: "invalid_record",
          field: "outbound request revision",
          reason: "revision exceeds the safe-integer range",
        },
      };
    }
    operations.push({
      op: "upsert",
      record: {
        kind: "outbound_request",
        record: { ...outbound, rev: outbound.rev + 1, updated_at: now, status: "accepted" },
      },
    });
  }
  return {
    ok: true,
    value: claimedDecision(claimRef, now, status, policy, operations),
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
  const claimInfo = claimReference(ids, "friend_request_outcome", event.from, event.requestId);
  if (!claimInfo.ok) return claimInfo;
  const claimRef = claimInfo.value;
  if (snapshot.edges.some((edge) =>
    edge.peer_key === event.from && edge.status === "blocked"
  )) {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_blocked", _policy) };
  }
  const outbound = snapshot.outboundRequests.find((request) =>
    request.id === event.requestId &&
    request.to.key === event.from &&
    request.status === "pending" &&
    request.deleted_at == null &&
    (request.expires_at == null || request.expires_at > now)
  );
  if (outbound === undefined ||
      (event.requestDeadline !== null && outbound.expires_at !== event.requestDeadline)) {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "drop_without_pending_outbound", _policy),
    };
  }
  if (event.outcome !== "accepted" && event.outcome !== "rejected") {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "ignore_unknown_outcome", _policy),
    };
  }
  if (outbound.rev === Number.MAX_SAFE_INTEGER) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "outbound request revision",
        reason: "revision exceeds the safe-integer range",
      },
    };
  }
  return {
    ok: true,
    value: claimedDecision(claimRef, now, event.outcome, _policy, [{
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
        }]),
  };
}

/** C0 contract stub; resolver behavior remains explicit input, never inferred. */
export function decideResolveRequest(
  snapshot: SocialSnapshot,
  event: ResolveRequestEvent,
  policy: EffectiveSocialPolicy,
  now: UnixMillis,
  ids: DecisionIds,
): Result<Decision, SocialError> {
  const claimInfo = claimReference(ids, "resolve_request", event.peer, event.requestId);
  if (!claimInfo.ok) return claimInfo;
  const claimRef = claimInfo.value;
  const peerEdge = snapshot.edges.find((edge) => edge.peer_key === event.peer);
  if (peerEdge?.status === "blocked") {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_blocked", policy) };
  }
  const pending = snapshot.pendingRequests.find((request) =>
    request.id === event.requestId &&
    request.from.key === event.peer &&
    request.status === "pending" &&
    request.deleted_at == null
  );
  if (pending === undefined) {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "drop_without_pending_request", policy),
    };
  }
  if (pending.expires_at != null && pending.expires_at <= now) {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_expired", policy) };
  }
  if (event.outcome !== "accepted" && event.outcome !== "rejected") {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "ignore_unknown_outcome", policy),
    };
  }
  if (pending.rev === Number.MAX_SAFE_INTEGER) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: "pending request revision",
        reason: "revision exceeds the safe-integer range",
      },
    };
  }
  return {
    ok: true,
    value: claimedDecision(claimRef, now, event.outcome, policy, [{
      op: "upsert",
      record: {
        kind: "pending_request",
        record: {
          ...pending,
          rev: pending.rev + 1,
          updated_at: now,
          status: event.outcome,
        },
      },
    }]),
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
