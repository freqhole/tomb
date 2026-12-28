import { z } from "zod";
import { sha256 } from "@noble/hashes/sha256.js";

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { hexEncode } from "../../identity/foundation/hex.js";
import { canonicalJson } from "../../record/canonical.js";
import type { FriendOutcome } from "./model.js";
import { RequestIdSchema } from "./primitives.js";
import {
  DecisionClaimSchema,
  DecisionIdsSchema,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  requestSources as sources,
  type IntroductionSchema,
  type RateWindowSchema,
} from "./schema.js";

export {
  DecisionClaimSchema,
  DecisionIdsSchema,
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  IntroductionSchema,
  RateWindowSchema,
  RequestSourceSchema,
} from "./schema.js";
export type { RequestSource } from "./schema.js";

export type DecisionIds = z.output<typeof DecisionIdsSchema>;

export function lockTargetFor(
  peer: PeerKey,
  requestId: string,
  eventKind = "incoming_friend_request",
): string {
  const parsedPeer = parsePeerKey(peer);
  if (!parsedPeer.ok) throw new Error("invalid lock-target peer");
  const parsedRequestId = RequestIdSchema.parse(requestId);
  const digest = sha256(canonicalJson({
    peer: parsedPeer.peer_key,
    request_id: parsedRequestId,
    event_kind: z.string().min(1).parse(eventKind),
  }));
  return `social/request/${hexEncode(digest)}`;
}

export function claimIdLookupKey(eventKey: string, eventKind: string, target: string): string {
  return `claim:${eventKey}:${eventKind}:${target}`;
}

/**
 * the stable claim id a host supplies for a lock target: a resend of the same request hits
 * the same claim, so it is deduplicated.
 */
export function claimIdForTarget(target: string): string {
  return `claim/${target}`;
}

/** the host-supplied id of the outbound request a send decision creates. */
export function requestIdLookupKey(eventKey: string): string {
  return `request:${eventKey}`;
}

/** the host-supplied id for a record a claimless local decision may create. */
export function recordIdLookupKey(eventKey: string, recordKind: string, peer: PeerKey): string {
  return `record:${eventKey}:${recordKind}:${peer}`;
}

export type DecisionClaim = z.output<typeof DecisionClaimSchema>;

export type RateWindow = z.output<typeof RateWindowSchema>;

export type SocialRecordKind =
  | "friend_edge"
  | "pending_request"
  | "outbound_request"
  | "relayed_request"
  | "relayed_outcome"
  | "relay_queue_item"
  | "social_policy"
  | "app_grant"
  | { unknown: string };

const recordKinds = new Set([
  "friend_edge", "pending_request", "outbound_request", "relayed_request",
  "relayed_outcome", "relay_queue_item", "social_policy",
  "app_grant",
]);
export const SocialRecordKindSchema = z.string().transform((value): SocialRecordKind =>
  recordKinds.has(value) ? value as Exclude<SocialRecordKind, { unknown: string }> : { unknown: value },
);

function informationalToWire(
  value: string | { unknown: string },
  known: ReadonlySet<string>,
): string {
  if (typeof value === "string") {
    if (!known.has(value)) throw new Error("unknown value requires an unknown branch");
    return value;
  }
  if (!value || typeof value.unknown !== "string" || known.has(value.unknown)) {
    throw new Error("invalid unknown value");
  }
  return value.unknown;
}

export const socialRecordKindToWire = (value: SocialRecordKind) =>
  informationalToWire(value, recordKinds);

export type Introduction = z.output<typeof IntroductionSchema>;

export type IncomingFriendRequest = z.output<typeof IncomingFriendRequestSchema>;

export type FriendRequestOutcomeEvent =
  Omit<z.output<typeof FriendRequestOutcomeEventSchema>, "outcome"> & { outcome: FriendOutcome };

export function decisionIdsToWire(value: DecisionIds) {
  const wire = { event_key: value.eventKey, values: value.values };
  DecisionIdsSchema.parse(wire);
  return wire;
}

export function decisionClaimToWire(value: DecisionClaim) {
  const wire = {
    id: value.id,
    target: value.target,
    decision: value.decision,
    decided_at: value.decidedAt,
  };
  DecisionClaimSchema.parse(wire);
  return wire;
}

export function incomingFriendRequestToWire(value: IncomingFriendRequest) {
  const wire = {
    request_id: value.requestId,
    from: value.from,
    introduction: {
      name: value.introduction.name,
      bio: value.introduction.bio,
      avatar: value.introduction.avatar,
      accent: value.introduction.accent,
      message: value.introduction.message,
      via: value.introduction.via,
      vouched_by: value.introduction.vouchedBy,
    },
    sent_at: value.sentAt,
    expires_at: value.expiresAt,
    relayed_by: value.relayedBy,
    source: informationalToWire(value.source, sources),
  };
  IncomingFriendRequestSchema.parse(wire);
  return wire;
}

export function friendRequestOutcomeEventToWire(value: FriendRequestOutcomeEvent) {
  const wire = {
    request_id: value.requestId,
    from: value.from,
    resolved_by: value.resolvedBy,
    outcome: value.outcome,
    resolved_at: value.resolvedAt,
    request_deadline: value.requestDeadline,
    ...(value.profile === undefined ? {} : { profile: value.profile }),
  };
  FriendRequestOutcomeEventSchema.parse(wire);
  return wire;
}
