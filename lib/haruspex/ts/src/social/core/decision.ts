import { z } from "zod";
import { sha256 } from "@noble/hashes/sha256.js";

import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { hexEncode } from "../../identity/foundation/hex.js";
import { canonicalJson } from "../../record/canonical.js";
import { FriendOutcomeSchema, type FriendOutcome } from "./model.js";
import { RecordIdSchema, RequestIdSchema, UnixMillisSchema } from "./primitives.js";

const peerKeySchema = z.custom<PeerKey>(
  (value) => {
    if (typeof value !== "string") return false;
    const parsed = parsePeerKey(value);
    return parsed.ok && parsed.peer_key === value;
  },
);
const optionalMillis = UnixMillisSchema.nullish().transform((value) => value ?? null);
const optionalPeer = peerKeySchema.nullish().transform((value) => value ?? null);
const optionalString = z.string().nullish().transform((value) => value ?? null);

/** values are checked for a nonempty id only when the corresponding entry is required. */
export const DecisionIdsSchema = z.object({
  event_key: z.string().min(1),
  values: z.record(z.string(), z.string()),
}).transform(({ event_key, values }) => ({ eventKey: event_key, values }));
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

export const DecisionClaimSchema = z.object({
  id: RecordIdSchema,
  target: z.string(),
  decision: z.string(),
  decided_at: UnixMillisSchema,
}).transform(({ decided_at, ...rest }) => ({ ...rest, decidedAt: decided_at }));
export type DecisionClaim = z.output<typeof DecisionClaimSchema>;

export const RateWindowSchema = z.object({
  peer: peerKeySchema,
  attempts: z.array(UnixMillisSchema),
});
export type RateWindow = z.output<typeof RateWindowSchema>;

/** unknown sources are preserved but cannot relax an authorization gate. */
export type RequestSource = "direct" | "relayed" | "gossip" | { unknown: string };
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

const sources = new Set(["direct", "relayed", "gossip"]);
const recordKinds = new Set([
  "friend_edge", "pending_request", "outbound_request", "relayed_request",
  "relayed_outcome", "relay_queue_item", "social_policy",
  "app_grant",
]);
export const RequestSourceSchema = z.string().transform((value): RequestSource =>
  sources.has(value) ? value as "direct" | "relayed" | "gossip" : { unknown: value },
);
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

export const IntroductionSchema = z.object({
  name: z.string(),
  bio: optionalString,
  avatar: optionalString,
  accent: z.number().int().safe().nullish().transform((value) => value ?? null),
  message: optionalString,
  via: optionalString,
  vouched_by: z.array(peerKeySchema).nullish().transform((value) => value ?? null),
}).transform(({ vouched_by, ...rest }) => ({ ...rest, vouchedBy: vouched_by }));
export type Introduction = z.output<typeof IntroductionSchema>;

const outcomeProfileSchema = z.object({
  name: z.string(),
  bio: optionalString,
  accent: z.number().int().safe().nullish().transform((value) => value ?? null),
}).nullish();

export const IncomingFriendRequestSchema = z.object({
  request_id: RequestIdSchema,
  from: peerKeySchema,
  introduction: IntroductionSchema,
  sent_at: optionalMillis,
  expires_at: optionalMillis,
  relayed_by: optionalPeer,
  source: RequestSourceSchema,
}).transform(({ request_id, sent_at, expires_at, relayed_by, ...rest }) => ({
  ...rest,
  requestId: request_id,
  sentAt: sent_at,
  expiresAt: expires_at,
  relayedBy: relayed_by,
}));
export type IncomingFriendRequest = z.output<typeof IncomingFriendRequestSchema>;

export const FriendRequestOutcomeEventSchema = z.object({
  request_id: RequestIdSchema,
  from: peerKeySchema,
  resolved_by: peerKeySchema,
  outcome: FriendOutcomeSchema,
  resolved_at: UnixMillisSchema,
  request_deadline: optionalMillis,
  /** the card the resolver sent with a direct outcome; relayed outcomes never carry one. */
  profile: outcomeProfileSchema,
}).transform(({ request_id, resolved_by, resolved_at, request_deadline, ...rest }) => ({
  ...rest,
  requestId: request_id,
  resolvedBy: resolved_by,
  resolvedAt: resolved_at,
  requestDeadline: request_deadline,
}));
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
