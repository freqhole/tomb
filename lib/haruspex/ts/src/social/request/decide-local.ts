// decisions for commands the local user gives: send a request, block, remove. block and
// remove are claimless like pruning: they are idempotent by the edge state itself.

import type { PeerKey } from "../../identity/index.js";
import { calculateFriendRequestDeadline } from "./deadline.js";
import {
  DecisionIdsSchema,
  recordIdLookupKey,
  requestIdLookupKey,
  type DecisionIds,
  type Introduction,
} from "../core/decision.js";
import type {
  Decision,
  DeltaOperation,
  EffectiveSocialPolicy,
  Result,
  SocialError,
  SocialSnapshot,
} from "../core/contracts.js";
import {
  claimedDecision,
  claimlessDecision,
  claimReference,
  invalidRecord,
  nextRevision,
  sendEffect,
} from "../core/decide-shared.js";
import { liveEdge, removeEdge, upsertEdge } from "../friend/edge.js";
import { outboundRequestFromWire } from "../core/model.js";
import { RecordIdSchema, RequestIdSchema, UnixMillisSchema, type UnixMillis } from "../core/primitives.js";
import { friendRequestBody, REQUEST_INTRODUCTION_KEY, validRequestIntro } from "./wire.js";

export interface SendFriendRequestEvent {
  readonly to: PeerKey;
  readonly introduction: Introduction;
}

export interface BlockPeerEvent {
  readonly peer: PeerKey;
}

export interface UnblockPeerEvent {
  readonly peer: PeerKey;
}

export interface RemoveFriendEvent {
  readonly peer: PeerKey;
}

/**
 * creates an outbound request and the send effect that delivers it. the request id comes from
 * the host (`requestIdLookupKey`), so replaying the same ids replays the same claim.
 * refusals are claimed `drop_*` decisions with no records and no effects.
 */
export function decideSendFriendRequest(
  snapshot: SocialSnapshot,
  event: SendFriendRequestEvent,
  policy: EffectiveSocialPolicy,
  now: UnixMillis,
  ids: DecisionIds,
): Result<Decision, SocialError> {
  if (event.introduction.message != null && !validRequestIntro(event.introduction.message)) {
    return invalidRecord("introduction.message", "invalid request introduction");
  }
  const parsedIds = DecisionIdsSchema.safeParse({ event_key: ids?.eventKey, values: ids?.values });
  if (!parsedIds.success) return invalidRecord("decision_ids", "invalid decision ids");
  const requestKey = requestIdLookupKey(parsedIds.data.eventKey);
  const requestId = RequestIdSchema.safeParse(parsedIds.data.values[requestKey]);
  if (!requestId.success) {
    return invalidRecord("decision_ids.values", `missing request id: ${requestKey}`);
  }
  const claimInfo = claimReference(ids, "send_friend_request", event.to, requestId.data);
  if (!claimInfo.ok) return claimInfo;
  const claim = claimInfo.value;
  const drop = (reason: string): Result<Decision, SocialError> => ({
    ok: true,
    value: claimedDecision(claim, now, reason, policy),
  });

  if (event.to === snapshot.localPeer) return drop("drop_self");
  const edge = liveEdge(snapshot, event.to);
  if (edge?.status === "blocked") return drop("drop_blocked");
  if (edge?.status === "accepted" || edge?.status === "allowed") return drop("drop_already_friend");
  const live = snapshot.outboundRequests.find((request) =>
    request.to.key === event.to &&
    request.status === "pending" &&
    request.deleted_at == null &&
    (request.expires_at == null || request.expires_at > now)
  );
  if (live !== undefined) return drop("drop_duplicate_pending");

  let expiresAt: UnixMillis;
  let outbound;
  try {
    expiresAt = calculateFriendRequestDeadline({
      now,
      originalSentAt: now,
      ttlDays: policy.relay.ttlDays,
    });
    outbound = outboundRequestFromWire({
      id: requestId.data,
      rev: 0,
      updated_at: now,
      deleted_at: null,
      v: 1,
      ext: {},
      extra: event.introduction.message == null ? {} : {
        [REQUEST_INTRODUCTION_KEY]: event.introduction.message,
      },
      to: { key: event.to, card: null },
      sent_at: now,
      expires_at: expiresAt,
      status: "pending",
    });
  } catch (error) {
    return invalidRecord(
      "outbound request",
      error instanceof Error ? error.message : "invalid outbound request",
    );
  }
  return {
    ok: true,
    value: claimedDecision(
      claim,
      now,
      "sent",
      policy,
      [{ op: "upsert", record: { kind: "outbound_request", record: outbound } }],
      [sendEffect(
        claim,
        0,
        event.to,
        friendRequestBody({
          from: snapshot.localPeer,
          introduction: event.introduction,
          requestId: requestId.data,
          sentAt: now,
          expiresAt,
        }),
      )],
    ),
  };
}

function edgeId(ids: DecisionIds, peer: PeerKey): string | undefined {
  return ids?.values?.[recordIdLookupKey(ids.eventKey, "friend_edge", peer)];
}

/** blocking sets the edge to blocked, creating one if needed; later traffic from the peer is dropped. */
export function decideBlockPeer(
  snapshot: SocialSnapshot,
  event: BlockPeerEvent,
  now: UnixMillis,
  ids: DecisionIds,
): Result<Decision, SocialError> {
  if (event.peer === snapshot.localPeer) return invalidRecord("peer", "cannot block yourself");
  const edge = upsertEdge(
    snapshot,
    event.peer,
    "blocked",
    "inbound",
    now,
    edgeId(ids, event.peer),
  );
  if (!edge.ok) return edge;
  const requests = settleRequests(snapshot, event.peer, now);
  if (!requests.ok) return requests;
  return { ok: true, value: claimlessDecision([...edge.value, ...requests.value]) };
}

/**
 * a block resolves the peer's requests locally and sends nothing: a pending incoming request
 * is declined (the peer gets no outcome) and a live outgoing request is cancelled by soft deletion.
 */
function settleRequests(
  snapshot: SocialSnapshot,
  peer: PeerKey,
  now: UnixMillis,
): Result<readonly DeltaOperation[], SocialError> {
  const operations: DeltaOperation[] = [];
  for (const request of snapshot.pendingRequests) {
    if (request.from.key !== peer || request.deleted_at != null || request.status !== "pending") continue;
    const rev = nextRevision(request.rev, "pending request revision");
    if (!rev.ok) return rev;
    operations.push({
      op: "upsert",
      record: {
        kind: "pending_request",
        record: { ...request, rev: rev.value, updated_at: now, status: "rejected" },
      },
    });
  }
  return { ok: true, value: [...operations, ...cancelOutgoing(snapshot, peer, now)] };
}

/** a live outgoing request is cancelled by soft deletion; a late answer to it is then dropped. */
function cancelOutgoing(snapshot: SocialSnapshot, peer: PeerKey, now: UnixMillis): DeltaOperation[] {
  const operations: DeltaOperation[] = [];
  for (const request of snapshot.outboundRequests) {
    if (request.to.key !== peer || request.deleted_at != null || request.status !== "pending") continue;
    operations.push({
      op: "tombstone",
      record_kind: "outbound_request",
      id: RecordIdSchema.parse(request.id),
      expected_rev: request.rev,
      deleted_at: UnixMillisSchema.parse(now),
    });
  }
  return operations;
}

/** unblocking soft-deletes a blocked edge so the peer may ask again; any other state is left as it is. */
export function decideUnblockPeer(
  snapshot: SocialSnapshot,
  event: UnblockPeerEvent,
  now: UnixMillis,
): Result<Decision, SocialError> {
  if (liveEdge(snapshot, event.peer)?.status !== "blocked") return { ok: true, value: claimlessDecision() };
  const operations = removeEdge(snapshot, event.peer, now);
  if (!operations.ok) return operations;
  return { ok: true, value: claimlessDecision(operations.value) };
}

/** removing a friend tombstones the edge and cancels a request still waiting for them; an incoming request is left alone. */
export function decideRemoveFriend(
  snapshot: SocialSnapshot,
  event: RemoveFriendEvent,
  now: UnixMillis,
): Result<Decision, SocialError> {
  const operations = removeEdge(snapshot, event.peer, now);
  if (!operations.ok) return operations;
  return { ok: true, value: claimlessDecision([...operations.value, ...cancelOutgoing(snapshot, event.peer, now)]) };
}
