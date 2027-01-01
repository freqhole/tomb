import { evaluateAccept, type AcceptAction, type AcceptFacts } from "./accept.js";
import { calculateFriendRequestDeadline } from "./deadline.js";
import {
  type DecisionIds,
  type FriendRequestOutcomeEvent,
  type IncomingFriendRequest,
} from "../core/decision.js";
import type {
  DeltaOperation,
  Decision,
  EffectiveSocialPolicy,
  Result,
  ResolveRequestEvent,
  SocialError,
  SocialSnapshot,
} from "../core/contracts.js";
import {
  claimedDecision,
  claimlessDecision,
  claimReference,
  derivedId,
  invalidRecord,
  nextRevision,
  sendEffect,
} from "../core/decide-shared.js";
import { liveEdge, upsertEdge } from "../friend/edge.js";
import { MUTUALS_TICKET_KEY, readTicket } from "../friend/mutuals.js";
import { normalizeContactCard } from "../friend/labels.js";
import type { UnixMillis } from "../core/primitives.js";
import { RecordIdSchema, UnixMillisSchema } from "../core/primitives.js";
import { pendingRequestFromWire, type PendingRequest } from "../core/model.js";
import type { ContactProfile } from "../profile/contact-profile.js";
import { friendOutcomeBody, requestApps, REQUEST_APPS_KEY, validRequestIntro, type SenderProfile } from "./wire.js";

export {
  decideBlockPeer,
  decideRemoveFriend,
  decideSendFriendRequest,
  decideUnblockPeer,
} from "./decide-local.js";
export type {
  BlockPeerEvent,
  RemoveFriendEvent,
  SendFriendRequestEvent,
  UnblockPeerEvent,
} from "./decide-local.js";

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

/** applies an incoming request without trusting its payload as authorization evidence. */
export function decideIncomingFriendRequest(
  snapshot: SocialSnapshot,
  event: IncomingFriendRequest,
  policy: EffectiveSocialPolicy,
  facts: AcceptFacts,
  now: UnixMillis,
  ids: DecisionIds,
  localProfile: SenderProfile | null = null,
  directApps?: unknown,
  directMutuals?: unknown,
): Result<Decision, SocialError> {
  const claimInfo = claimReference(ids, "incoming_friend_request", event.from, event.requestId);
  if (!claimInfo.ok) return claimInfo;
  const claimRef = claimInfo.value;
  const peerEdge = liveEdge(snapshot, event.from);
  if (peerEdge?.status === "blocked" || facts.friendStatus === "blocked") {
    return { ok: true, value: claimlessDecision() };
  }
  if (!sourceAllowed(event.source, policy)) {
    return { ok: true, value: claimedDecision(claimRef, now, "drop_request_mode", policy) };
  }
  if (event.source === "direct" && event.introduction.message != null && !validRequestIntro(event.introduction.message)) {
    return invalidRecord("introduction.message", "invalid request introduction");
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
    return { ok: true, value: claimlessDecision() };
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
  const direct = event.source === "direct" && event.relayedBy === null;
  const apps = direct ? requestApps(directApps) : [];
  const ticket = direct ? readTicket(directMutuals) : undefined;
  let pending;
  try {
    pending = pendingRequestFromWire({
      id: event.requestId,
      rev: existing === undefined ? 0 : existing.rev + 1,
      updated_at: now,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: { ...apps.length ? { [REQUEST_APPS_KEY]: apps } : {}, ...ticket ? { [MUTUALS_TICKET_KEY]: ticket } : {} },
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
  if (status === "accepted") {
    if (outbound !== undefined) {
      const rev = nextRevision(outbound.rev, "outbound request revision");
      if (!rev.ok) return rev;
      operations.push({
        op: "upsert",
        record: {
          kind: "outbound_request",
          record: { ...outbound, rev: rev.value, updated_at: now, status: "accepted" },
        },
      });
    }
    // identity is not permission: the edge records friendship and grants no access.
    const edge = upsertEdge(
      snapshot,
      event.from,
      "accepted",
      outbound === undefined ? "inbound" : "outbound",
      now,
      derivedId(claimRef, "friend_edge"),
      // a relayed or gossiped request is not proof of who sent the card.
      event.source === "direct" ? normalizeContactCard(event.introduction) : null,
    );
    if (!edge.ok) return edge;
    operations.push(...edge.value);
  }
  // only a direct request has a direct way back; relayed outcomes travel through the relay.
  const effects = event.source === "direct" && status !== "pending"
    ? [sendEffect(
        claimRef,
        0,
        event.from,
        friendOutcomeBody({
          from: snapshot.localPeer,
          outcome: status,
          profile: localProfile,
          requestId: event.requestId,
          resolvedAt: now,
          requestDeadline: expiresAt,
        }),
      )]
    : [];
  return {
    ok: true,
    value: claimedDecision(claimRef, now, status, policy, operations, effects),
  };
}

/** applies a requester-side outcome only to a live pending outbound request. */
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
  if (liveEdge(snapshot, event.from)?.status === "blocked") {
    return { ok: true, value: claimlessDecision() };
  }
  const outbound = snapshot.outboundRequests.find((request) =>
    request.id === event.requestId &&
    request.to.key === event.from &&
    request.status === "pending" &&
    request.deleted_at == null &&
    (request.expires_at == null || request.expires_at > now)
  );
  if (outbound === undefined) {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "drop_without_pending_outbound", _policy),
    };
  }
  if (event.requestDeadline !== null && outbound.expires_at !== event.requestDeadline) {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "drop_deadline_mismatch", _policy),
    };
  }
  if (event.outcome !== "accepted" && event.outcome !== "rejected") {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "ignore_unknown_outcome", _policy),
    };
  }
  const rev = nextRevision(outbound.rev, "outbound request revision");
  if (!rev.ok) return rev;
  const operations: DeltaOperation[] = [{
    op: "upsert",
    record: {
      kind: "outbound_request",
      record: {
        ...outbound,
        rev: rev.value,
        updated_at: now,
        status: event.outcome,
      },
    },
  }];
  if (event.outcome === "accepted") {
    const edge = upsertEdge(
      snapshot,
      event.from,
      "accepted",
      "outbound",
      now,
      derivedId(claimRef, "friend_edge"),
      normalizeContactCard(event.profile),
    );
    if (!edge.ok) return edge;
    operations.push(...edge.value);
  }
  return {
    ok: true,
    value: claimedDecision(claimRef, now, event.outcome, _policy, operations),
  };
}

/** resolver behavior remains explicit input, never inferred. */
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
  const peerEdge = liveEdge(snapshot, event.peer);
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
  if (event.outcome !== "accepted" && event.outcome !== "rejected" && event.outcome !== "ignored") {
    return {
      ok: true,
      value: claimedDecision(claimRef, now, "ignore_unknown_outcome", policy),
    };
  }
  const rev = nextRevision(pending.rev, "pending request revision");
  if (!rev.ok) return rev;
  const operations: DeltaOperation[] = [{
    op: "upsert",
    record: {
      kind: "pending_request",
      record: { ...pending, rev: rev.value, updated_at: now, status: event.outcome },
    },
  }];
  if (event.outcome === "accepted") {
    // an outbound request of our own to the same peer is answered by this accept as well.
    const outbound = snapshot.outboundRequests.find((request) =>
      request.to.key === event.peer &&
      request.status === "pending" &&
      request.deleted_at == null &&
      (request.expires_at == null || request.expires_at > now)
    );
    if (outbound !== undefined) {
      const outboundRev = nextRevision(outbound.rev, "outbound request revision");
      if (!outboundRev.ok) return outboundRev;
      operations.push({
        op: "upsert",
        record: {
          kind: "outbound_request",
          record: { ...outbound, rev: outboundRev.value, updated_at: now, status: "accepted" },
        },
      });
    }
    const edge = upsertEdge(
      snapshot,
      event.peer,
      "accepted",
      outbound === undefined ? "inbound" : "outbound",
      now,
      derivedId(claimRef, "friend_edge"),
      pendingCard(pending),
    );
    if (!edge.ok) return edge;
    operations.push(...edge.value);
  }
  return {
    ok: true,
    value: claimedDecision(claimRef, now, event.outcome, policy, operations),
  };
}

/** the card a direct request carried; a relayed one is not proof of who sent it. */
export function pendingCard(pending: PendingRequest): ContactProfile | null {
  const card = pending.from.card;
  if (pending.relayed_by != null || card?.display_name === undefined) return null;
  const presentation = card.ext?.presentation as { accent?: unknown } | undefined;
  const accent = typeof presentation?.accent === "number" ? presentation.accent : null;
  return normalizeContactCard({ name: card.display_name, bio: card.bio ?? null, accent });
}

/** tombstones every live request record past its deadline; records already removed are left alone. */
export function decidePruneExpired(
  snapshot: SocialSnapshot,
  _policy: EffectiveSocialPolicy,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const expired = (request: { status: string; expires_at?: number | null; deleted_at?: number | null }) =>
    request.status === "pending" && request.deleted_at == null && request.expires_at != null && request.expires_at <= now;
  const operations = [
    ...snapshot.pendingRequests
      .filter(expired)
      .map((request) => ({
        op: "tombstone" as const,
        record_kind: "pending_request" as const,
        id: RecordIdSchema.parse(request.id),
        expected_rev: request.rev,
        deleted_at: UnixMillisSchema.parse(now),
      })),
    ...snapshot.outboundRequests
      .filter(expired)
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

