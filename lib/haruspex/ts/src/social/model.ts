import { z } from "zod";

import { parsePeerKey, type PeerKey } from "../identity/index.js";
import {
  EXTRA_MAX_BYTES,
  EXTRA_MAX_DEPTH,
  measureJson,
  type WithExtraOptions,
} from "../record/extra.js";
import type { Envelope } from "../record/envelope.js";
import { RequestIdSchema, UnixMillisSchema, type RequestId, type UnixMillis } from "./primitives.js";

export type KnownFriendRequestStatus =
  | "pending"
  | "accepted"
  | "accepted-pending-ack"
  | "rejected"
  | "expired";
export type FriendRequestStatus = KnownFriendRequestStatus | (string & {});

export type KnownFriendOutcome = "accepted" | "rejected";
export type FriendOutcome = KnownFriendOutcome | (string & {});

export const FriendRequestStatusSchema = z.string();
export const FriendOutcomeSchema = z.string();

export interface SocialRecordOptions extends WithExtraOptions {
  /** maximum canonical JSON bytes per bag, as a nonnegative safe integer; defaults to 65536 */
  maxBytes?: number;
}

function normalizeExtraOptions(options?: SocialRecordOptions): SocialRecordOptions & { maxBytes: number } {
  const maxBytes = options?.maxBytes === undefined ? EXTRA_MAX_BYTES : options.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a nonnegative safe integer");
  }
  return { ...options, maxBytes };
}

/** `unknownFields` contains unmodeled top-level wire fields, separate from `extra`. */
export interface PendingRequest extends Envelope {
  requestId: RequestId;
  fromNodeId: PeerKey;
  fromUsername: string;
  fromBio: string;
  fromAvatarDataUrl: string;
  fromAccentColor?: number | null;
  receivedAt: UnixMillis;
  status: FriendRequestStatus;
  relayedBy?: PeerKey | null;
  expiresAt?: UnixMillis | null;
  message?: string | null;
  via?: string | null;
  vouchedBy?: PeerKey[] | null;
  ext?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  unknownFields?: Record<string, unknown>;
}

export interface OutboundRequest extends Omit<Envelope, "id"> {
  id: RequestId;
  toNodeId: PeerKey;
  toUsername: string;
  toBio: string;
  toAvatarDataUrl: string;
  toAccentColor?: number | null;
  sentAt: UnixMillis;
  expiresAt?: UnixMillis | null;
  status: FriendRequestStatus;
  ext?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  unknownFields?: Record<string, unknown>;
}

export interface RelayedRequest extends Envelope {
  requestId: RequestId;
  fromNodeId: PeerKey;
  fromUsername: string;
  fromBio: string;
  fromAvatarDataUrl: string;
  fromAccentColor?: number | null;
  toNodeId: PeerKey;
  requestedAt: UnixMillis;
  expiresAt: UnixMillis;
  message?: string | null;
  via?: string | null;
  vouchedBy?: PeerKey[] | null;
  ext?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  unknownFields?: Record<string, unknown>;
}

export interface RelayedOutcome extends Envelope {
  requestId: RequestId;
  fromNodeId: PeerKey;
  resolverNodeId: PeerKey;
  outcome: FriendOutcome;
  resolverUsername: string;
  resolverBio: string;
  resolverAvatarDataUrl: string;
  resolverAccentColor?: number | null;
  resolvedAt: UnixMillis;
  expiresAt: UnixMillis;
  ext?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  unknownFields?: Record<string, unknown>;
}

const nonnegativeSafeInteger = z.number().nonnegative().safe().refine(Number.isInteger);
const peerKeySchema = z.custom<PeerKey>((value) => {
  if (typeof value !== "string") return false;
  return parsePeerKey(value).ok;
});
const accentSchema = z.number().int().safe();
const bagSchema = z.custom<Record<string, unknown>>((value) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
});

const envelopeWireShape = {
  id: z.string().min(1),
  rev: nonnegativeSafeInteger,
  updated_at: nonnegativeSafeInteger,
  deleted_at: nonnegativeSafeInteger.nullable(),
  v: z.number().int().min(1).max(0xffffffff),
  ext: bagSchema.optional(),
  extra: bagSchema.optional(),
};

function boundedBag(
  value: Record<string, unknown> | undefined,
  target: "extra" | "ext",
  options: SocialRecordOptions & { maxBytes: number },
): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const size = measureJson(value);
  const reason = size.bytes > options.maxBytes ? "bytes" :
    size.depth > EXTRA_MAX_DEPTH ? "depth" : undefined;
  if (reason) {
    if (!options?.onDrop) throw new Error(`${target} exceeds ${reason} limit`);
    options.onDrop({ target, reason, ...size });
    return {};
  }
  return value;
}

function unknownWireFields(
  wire: object,
  known: ReadonlySet<string>,
  options: SocialRecordOptions & { maxBytes: number },
): Record<string, unknown> | undefined {
  const entries = Object.entries(wire).filter(([key]) => !known.has(key));
  if (entries.length === 0) return undefined;
  return boundedBag(Object.fromEntries(entries), "extra", options);
}

function withUnknownFields<T extends { unknownFields?: Record<string, unknown> }>(
  schema: z.ZodType<T>,
  known: ReadonlySet<string>,
  options: SocialRecordOptions & { maxBytes: number },
) {
  return z.unknown().transform((input, ctx) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
      }
      return z.NEVER;
    }
    if (input === null || typeof input !== "object" || Array.isArray(input)) return z.NEVER;
    const unknownFields = unknownWireFields(input, known, options);
    if (unknownFields !== undefined) parsed.data.unknownFields = unknownFields;
    return parsed.data;
  });
}

function envelopeFromWire(wire: {
  id: string;
  rev: number;
  updated_at: number;
  deleted_at: number | null;
  v: number;
}) {
  return {
    id: wire.id,
    rev: wire.rev,
    updated_at: wire.updated_at,
    deleted_at: wire.deleted_at,
    v: wire.v,
  };
}

export function pendingRequestSchema(options?: SocialRecordOptions) {
  const bounds = normalizeExtraOptions(options);
  const shape = {
    ...envelopeWireShape,
    request_id: RequestIdSchema,
    from_node_id: peerKeySchema,
    from_username: z.string(),
    from_bio: z.string(),
    from_avatar_data_url: z.string(),
    from_accent_color: accentSchema.nullable().optional(),
    received_at: UnixMillisSchema,
    status: FriendRequestStatusSchema,
    relayed_by: peerKeySchema.nullable().optional(),
    expires_at: UnixMillisSchema.nullable().optional(),
    message: z.string().nullable().optional(),
    via: z.string().nullable().optional(),
    vouched_by: z.array(peerKeySchema).nullable().optional(),
  };
  const known = new Set(Object.keys(shape));
  const wireSchema = z.looseObject(shape).transform((wire) => {
    const envelope = envelopeFromWire(wire);
    const record: PendingRequest = {
      ...envelope,
      requestId: wire.request_id,
      fromNodeId: wire.from_node_id,
      fromUsername: wire.from_username,
      fromBio: wire.from_bio,
      fromAvatarDataUrl: wire.from_avatar_data_url,
      receivedAt: wire.received_at,
      status: wire.status,
    };
    if (Object.hasOwn(wire, "from_accent_color")) record.fromAccentColor = wire.from_accent_color;
    if (Object.hasOwn(wire, "relayed_by")) record.relayedBy = wire.relayed_by;
    if (Object.hasOwn(wire, "expires_at")) record.expiresAt = wire.expires_at;
    if (Object.hasOwn(wire, "message")) record.message = wire.message;
    if (Object.hasOwn(wire, "via")) record.via = wire.via;
    if (Object.hasOwn(wire, "vouched_by")) record.vouchedBy = wire.vouched_by;
    if (Object.hasOwn(wire, "ext")) record.ext = boundedBag(wire.ext, "ext", bounds);
    if (Object.hasOwn(wire, "extra")) record.extra = boundedBag(wire.extra, "extra", bounds);
    return record;
  });
  return withUnknownFields(wireSchema, known, bounds);
}

export function outboundRequestSchema(options?: SocialRecordOptions) {
  const bounds = normalizeExtraOptions(options);
  const shape = {
    ...envelopeWireShape,
    to_node_id: peerKeySchema,
    to_username: z.string(),
    to_bio: z.string(),
    to_avatar_data_url: z.string(),
    to_accent_color: accentSchema.nullable().optional(),
    sent_at: UnixMillisSchema,
    expires_at: UnixMillisSchema.nullable().optional(),
    status: FriendRequestStatusSchema,
  };
  const known = new Set(Object.keys(shape));
  const wireSchema = z.looseObject(shape).transform((wire) => {
    const envelope = envelopeFromWire(wire);
    const record: OutboundRequest = {
      ...envelope,
      id: RequestIdSchema.parse(wire.id),
      toNodeId: wire.to_node_id,
      toUsername: wire.to_username,
      toBio: wire.to_bio,
      toAvatarDataUrl: wire.to_avatar_data_url,
      sentAt: wire.sent_at,
      status: wire.status,
    };
    if (Object.hasOwn(wire, "to_accent_color")) record.toAccentColor = wire.to_accent_color;
    if (Object.hasOwn(wire, "expires_at")) record.expiresAt = wire.expires_at;
    if (Object.hasOwn(wire, "ext")) record.ext = boundedBag(wire.ext, "ext", bounds);
    if (Object.hasOwn(wire, "extra")) record.extra = boundedBag(wire.extra, "extra", bounds);
    return record;
  });
  return withUnknownFields(wireSchema, known, bounds);
}

export function relayedRequestSchema(options?: SocialRecordOptions) {
  const bounds = normalizeExtraOptions(options);
  const shape = {
    ...envelopeWireShape,
    request_id: RequestIdSchema,
    from_node_id: peerKeySchema,
    from_username: z.string(),
    from_bio: z.string(),
    from_avatar_data_url: z.string(),
    from_accent_color: accentSchema.nullable().optional(),
    to_node_id: peerKeySchema,
    requested_at: UnixMillisSchema,
    expires_at: UnixMillisSchema,
    message: z.string().nullable().optional(),
    via: z.string().nullable().optional(),
    vouched_by: z.array(peerKeySchema).nullable().optional(),
  };
  const known = new Set(Object.keys(shape));
  const wireSchema = z.looseObject(shape).transform((wire) => {
    const envelope = envelopeFromWire(wire);
    const record: RelayedRequest = {
      ...envelope,
      requestId: wire.request_id,
      fromNodeId: wire.from_node_id,
      fromUsername: wire.from_username,
      fromBio: wire.from_bio,
      fromAvatarDataUrl: wire.from_avatar_data_url,
      toNodeId: wire.to_node_id,
      requestedAt: wire.requested_at,
      expiresAt: wire.expires_at,
    };
    if (Object.hasOwn(wire, "from_accent_color")) record.fromAccentColor = wire.from_accent_color;
    if (Object.hasOwn(wire, "message")) record.message = wire.message;
    if (Object.hasOwn(wire, "via")) record.via = wire.via;
    if (Object.hasOwn(wire, "vouched_by")) record.vouchedBy = wire.vouched_by;
    if (Object.hasOwn(wire, "ext")) record.ext = boundedBag(wire.ext, "ext", bounds);
    if (Object.hasOwn(wire, "extra")) record.extra = boundedBag(wire.extra, "extra", bounds);
    return record;
  });
  return withUnknownFields(wireSchema, known, bounds);
}

export function relayedOutcomeSchema(options?: SocialRecordOptions) {
  const bounds = normalizeExtraOptions(options);
  const shape = {
    ...envelopeWireShape,
    request_id: RequestIdSchema,
    from_node_id: peerKeySchema,
    resolver_node_id: peerKeySchema,
    outcome: FriendOutcomeSchema,
    resolver_username: z.string(),
    resolver_bio: z.string(),
    resolver_avatar_data_url: z.string(),
    resolver_accent_color: accentSchema.nullable().optional(),
    resolved_at: UnixMillisSchema,
    expires_at: UnixMillisSchema,
  };
  const known = new Set(Object.keys(shape));
  const wireSchema = z.looseObject(shape).transform((wire) => {
    const envelope = envelopeFromWire(wire);
    const record: RelayedOutcome = {
      ...envelope,
      requestId: wire.request_id,
      fromNodeId: wire.from_node_id,
      resolverNodeId: wire.resolver_node_id,
      outcome: wire.outcome,
      resolverUsername: wire.resolver_username,
      resolverBio: wire.resolver_bio,
      resolverAvatarDataUrl: wire.resolver_avatar_data_url,
      resolvedAt: wire.resolved_at,
      expiresAt: wire.expires_at,
    };
    if (Object.hasOwn(wire, "resolver_accent_color")) {
      record.resolverAccentColor = wire.resolver_accent_color;
    }
    if (Object.hasOwn(wire, "ext")) record.ext = boundedBag(wire.ext, "ext", bounds);
    if (Object.hasOwn(wire, "extra")) record.extra = boundedBag(wire.extra, "extra", bounds);
    return record;
  });
  return withUnknownFields(wireSchema, known, bounds);
}

function fromRecordEnvelope(record: Envelope) {
  return {
    id: record.id,
    rev: record.rev,
    updated_at: record.updated_at,
    deleted_at: record.deleted_at,
    v: record.v,
  };
}

function wireFields(
  value: Record<string, unknown>,
  unknownFields: unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) result[key] = item;
  }
  if (unknownFields !== undefined) {
    for (const [key, item] of Object.entries(bagSchema.parse(unknownFields))) {
      if (Object.hasOwn(value, key)) {
        throw new Error(`unknown wire field conflicts with modeled field: ${key}`);
      }
      Object.defineProperty(result, key, {
        value: item, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  return result;
}

function pendingFields(record: PendingRequest): Record<string, unknown> {
  return wireFields({
    ...fromRecordEnvelope(record),
    request_id: record.requestId,
    from_node_id: record.fromNodeId,
    from_username: record.fromUsername,
    from_bio: record.fromBio,
    from_avatar_data_url: record.fromAvatarDataUrl,
    from_accent_color: record.fromAccentColor ?? null,
    received_at: record.receivedAt,
    status: record.status,
    relayed_by: record.relayedBy ?? null,
    expires_at: record.expiresAt ?? null,
    message: record.message ?? null,
    via: record.via ?? null,
    vouched_by: record.vouchedBy ?? null,
    ext: record.ext === undefined ? {} : record.ext,
    extra: record.extra === undefined ? {} : record.extra,
  }, record.unknownFields);
}

function outboundFields(record: OutboundRequest): Record<string, unknown> {
  return wireFields({
    ...fromRecordEnvelope(record),
    to_node_id: record.toNodeId,
    to_username: record.toUsername,
    to_bio: record.toBio,
    to_avatar_data_url: record.toAvatarDataUrl,
    to_accent_color: record.toAccentColor ?? null,
    sent_at: record.sentAt,
    expires_at: record.expiresAt ?? null,
    status: record.status,
    ext: record.ext === undefined ? {} : record.ext,
    extra: record.extra === undefined ? {} : record.extra,
  }, record.unknownFields);
}

function relayedRequestFields(record: RelayedRequest): Record<string, unknown> {
  return wireFields({
    ...fromRecordEnvelope(record),
    request_id: record.requestId,
    from_node_id: record.fromNodeId,
    from_username: record.fromUsername,
    from_bio: record.fromBio,
    from_avatar_data_url: record.fromAvatarDataUrl,
    from_accent_color: record.fromAccentColor ?? null,
    to_node_id: record.toNodeId,
    requested_at: record.requestedAt,
    expires_at: record.expiresAt,
    message: record.message ?? null,
    via: record.via ?? null,
    vouched_by: record.vouchedBy ?? null,
    ext: record.ext === undefined ? {} : record.ext,
    extra: record.extra === undefined ? {} : record.extra,
  }, record.unknownFields);
}

function relayedOutcomeFields(record: RelayedOutcome): Record<string, unknown> {
  return wireFields({
    ...fromRecordEnvelope(record),
    request_id: record.requestId,
    from_node_id: record.fromNodeId,
    resolver_node_id: record.resolverNodeId,
    outcome: record.outcome,
    resolver_username: record.resolverUsername,
    resolver_bio: record.resolverBio,
    resolver_avatar_data_url: record.resolverAvatarDataUrl,
    resolver_accent_color: record.resolverAccentColor ?? null,
    resolved_at: record.resolvedAt,
    expires_at: record.expiresAt,
    ext: record.ext === undefined ? {} : record.ext,
    extra: record.extra === undefined ? {} : record.extra,
  }, record.unknownFields);
}

export function pendingRequestToWire(record: PendingRequest, options?: SocialRecordOptions) {
  return pendingFields(pendingRequestSchema(options).parse(pendingFields(record)));
}

export function outboundRequestToWire(record: OutboundRequest, options?: SocialRecordOptions) {
  return outboundFields(outboundRequestSchema(options).parse(outboundFields(record)));
}

export function relayedRequestToWire(record: RelayedRequest, options?: SocialRecordOptions) {
  return relayedRequestFields(relayedRequestSchema(options).parse(relayedRequestFields(record)));
}

export function relayedOutcomeToWire(record: RelayedOutcome, options?: SocialRecordOptions) {
  return relayedOutcomeFields(relayedOutcomeSchema(options).parse(relayedOutcomeFields(record)));
}

export const pendingRequestFromWire = (wire: unknown, options?: SocialRecordOptions) =>
  pendingRequestSchema(options).parse(wire);
export const outboundRequestFromWire = (wire: unknown, options?: SocialRecordOptions) =>
  outboundRequestSchema(options).parse(wire);
export const relayedRequestFromWire = (wire: unknown, options?: SocialRecordOptions) =>
  relayedRequestSchema(options).parse(wire);
export const relayedOutcomeFromWire = (wire: unknown, options?: SocialRecordOptions) =>
  relayedOutcomeSchema(options).parse(wire);
