import { z } from "zod";

import { peerKeyCanonical as peerKeySchema } from "../../identity/foundation/schema.js";
import { FriendOutcomeSchema } from "./model.js";
import { RecordIdSchema, RequestIdSchema, UnixMillisSchema } from "./primitives.js";

const optionalMillis = UnixMillisSchema.nullish().transform((value) => value ?? null);
const optionalPeer = peerKeySchema.nullish().transform((value) => value ?? null);
const optionalString = z.string().nullish().transform((value) => value ?? null);

/** values are checked for a nonempty id only when the corresponding entry is required. */
export const DecisionIdsSchema = z.object({
  event_key: z.string().min(1),
  values: z.record(z.string(), z.string()),
}).transform(({ event_key, values }) => ({ eventKey: event_key, values }));

export const DecisionClaimSchema = z.object({
  id: RecordIdSchema,
  target: z.string(),
  decision: z.string(),
  decided_at: UnixMillisSchema,
}).transform(({ decided_at, ...rest }) => ({ ...rest, decidedAt: decided_at }));

export const RateWindowSchema = z.object({
  peer: peerKeySchema,
  attempts: z.array(UnixMillisSchema),
});

/** unknown sources are preserved but cannot relax an authorization gate. */
export type RequestSource = "direct" | "relayed" | "gossip" | { unknown: string };
export const requestSources: ReadonlySet<string> = new Set(["direct", "relayed", "gossip"]);
export const RequestSourceSchema = z.string().transform((value): RequestSource =>
  requestSources.has(value) ? value as "direct" | "relayed" | "gossip" : { unknown: value },
);

export const IntroductionSchema = z.object({
  name: z.string(),
  bio: optionalString,
  avatar: optionalString,
  accent: z.number().int().safe().nullish().transform((value) => value ?? null),
  message: optionalString,
  via: optionalString,
  vouched_by: z.array(peerKeySchema).nullish().transform((value) => value ?? null),
}).transform(({ vouched_by, ...rest }) => ({ ...rest, vouchedBy: vouched_by }));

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
