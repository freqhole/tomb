import { z } from "zod";

import {
  AvatarSchema,
  FriendOutcomeSchema as GeneratedFriendOutcomeSchema,
  FriendRequestStatusSchema as GeneratedFriendRequestStatusSchema,
  OutboundRequestBodySchema,
  OutboundRequestSchema,
  PartyRefSchema,
  PendingRequestBodySchema,
  PendingRequestSchema,
  ProfileCardSchema,
  RelayedOutcomeBodySchema,
  RelayedOutcomeSchema,
  RelayedRequestBodySchema,
  RelayedRequestSchema,
} from "../../codegen/schema.js";
import { EnvelopeSchema } from "../../../record/codegen/schema.js";
import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import {
  DEFAULT_RECORD_LIMITS,
  measureJson,
  type RecordLimits,
  type WithExtraOptions,
} from "../../../record/extra.js";
import { createExtRegistry, type ExtRegistry } from "../../../record/ext_registry.js";
import type { Enveloped } from "../../../record/types.js";
import {
  validateAvatar,
  validateBio,
  validateDisplayName,
  type ProfileRules,
  type ProfileRulesResult,
} from "../../profile/profile.js";
import { normalizeLegacyParties } from "./legacy/index.js";
import {
  gossipToRecord,
  recordToGossip,
  type GossipReadContext,
  type GossipWriteContext,
} from "./legacy/gossip.js";

export type KnownFriendRequestStatus =
  | "pending"
  | "accepted"
  | "accepted-pending-ack"
  | "rejected"
  | "expired";
export type FriendRequestStatus = KnownFriendRequestStatus | (string & {});
export type KnownFriendOutcome = "accepted" | "rejected";
export type FriendOutcome = KnownFriendOutcome | (string & {});
export type SocialRecordOptions = WithExtraOptions & {
  registry?: ExtRegistry;
  /**
   * use the frozen gossip format for relayed records. reads require an envelope,
   * request id, peer resolver, and timestamp parser; writes require inverse
   * mappings and reject record data the gossip format cannot carry. pass raw
   * entries before any stripping parser; typed transport messages have already
   * discarded unknown fields. unknown fields survive in a bounded
   * `extra["haruspex.legacy_gossip"]` bag and are restored on raw gossip output.
   * the built-in transport does not yet invoke this adapter.
   */
  gossip?: { read?: GossipReadContext; write?: GossipWriteContext };
};

export type Avatar = z.output<typeof AvatarSchema>;
export type PartyRef = Omit<z.output<typeof PartyRefSchema>, "key" | "card"> & {
  key: PeerKey;
  card?: ProfileCard;
};
export type ProfileCard = Omit<
  z.output<typeof ProfileCardSchema>,
  "display_name" | "bio" | "avatar"
> & {
  display_name?: string;
  bio?: string;
  avatar?: Avatar;
};

/** normalize profile fields under caller-selected rules; validate extensions separately. */
export function normalizeProfileCardWithRules(
  card: ProfileCard,
  rules: ProfileRules,
): ProfileRulesResult<ProfileCard> {
  const normalized = { ...card };
  if (card.display_name !== undefined) {
    const result = rules.validateDisplayName(card.display_name);
    if (!result.ok) return result;
    normalized.display_name = result.value;
  }
  if (card.bio !== undefined) {
    const result = rules.validateBio(card.bio);
    if (!result.ok) return result;
    normalized.bio = result.value;
  }
  if (card.avatar !== undefined) {
    const avatar = card.avatar.kind === "blake3"
      ? `blake3:${card.avatar.value}`
      : card.avatar.value;
    const result = rules.validateAvatar(avatar);
    if (!result.ok) return result;
  }
  return { ok: true, value: normalized };
}

export type PendingRequestBody = z.output<typeof PendingRequestBodySchema>;
export type OutboundRequestBody = z.output<typeof OutboundRequestBodySchema>;
export type RelayedRequestBody = z.output<typeof RelayedRequestBodySchema>;
export type RelayedOutcomeBody = z.output<typeof RelayedOutcomeBodySchema>;
export type PendingRequest = Enveloped<PendingRequestBody> & {
  from: PartyRef;
  unknownFields?: Record<string, unknown>;
};
export type OutboundRequest = Enveloped<OutboundRequestBody> & {
  to: PartyRef;
  unknownFields?: Record<string, unknown>;
};
export type RelayedRequest = Enveloped<RelayedRequestBody> & {
  from: PartyRef;
  to: PartyRef;
  unknownFields?: Record<string, unknown>;
};
export type RelayedOutcome = Enveloped<RelayedOutcomeBody> & {
  from: PartyRef;
  resolver: PartyRef;
  unknownFields?: Record<string, unknown>;
};

const envelopeKeys = Object.keys(EnvelopeSchema.shape);
const extRegistry = createExtRegistry();
const records = {
  pending: {
    schema: PendingRequestSchema, body: PendingRequestBodySchema,
    kind: "social.pending_request", parties: ["from"],
  },
  outbound: {
    schema: OutboundRequestSchema, body: OutboundRequestBodySchema,
    kind: "social.outbound_request", parties: ["to"],
  },
  relayed: {
    schema: RelayedRequestSchema, body: RelayedRequestBodySchema,
    kind: "social.relayed_request", parties: ["from", "to"],
  },
  outcome: {
    schema: RelayedOutcomeSchema, body: RelayedOutcomeBodySchema,
    kind: "social.relayed_outcome", parties: ["from", "resolver"],
  },
} as const;
type RecordKind = keyof typeof records;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function limits(options?: SocialRecordOptions): RecordLimits {
  const selected = {
    maxBytes: options?.maxBytes === undefined ? DEFAULT_RECORD_LIMITS.maxBytes : options.maxBytes,
    maxDepth: options?.maxDepth === undefined ? DEFAULT_RECORD_LIMITS.maxDepth : options.maxDepth,
  };
  if (!Number.isSafeInteger(selected.maxBytes) || selected.maxBytes < 0 ||
      !Number.isSafeInteger(selected.maxDepth) || selected.maxDepth < 0) {
    throw new RangeError("record limits must be nonnegative safe integers");
  }
  return selected;
}

function normalizeLegacy(input: unknown, parties: readonly string[]): unknown {
  if (!isObject(input)) return input;
  const record = normalizeLegacyParties(input, parties);
  if (record.ext === undefined) record.ext = {};
  if (record.extra === undefined) record.extra = {};
  if (record.deleted_at === undefined) record.deleted_at = null;
  return record;
}

function boundProfileExtensions(
  input: unknown,
  parties: readonly string[],
  options: SocialRecordOptions | undefined,
  bound: RecordLimits,
): unknown {
  if (!isObject(input)) return input;
  const record = { ...input };
  for (const party of parties) {
    const value = record[party];
    if (!isObject(value)) continue;
    if (value.card === null) {
      const partyRef = { ...value };
      delete partyRef.card;
      record[party] = partyRef;
      continue;
    }
    if (!isObject(value.card)) continue;
    const card = { ...value.card };
    for (const field of ["display_name", "bio", "avatar"]) {
      if (card[field] === null) delete card[field];
    }
    card.ext = bag(card.ext, "ext", options, bound);
    record[party] = { ...value, card };
  }
  return record;
}

function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function bag(
  value: unknown,
  target: "extra" | "ext",
  options: SocialRecordOptions | undefined,
  bound: RecordLimits,
): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isObject(value)) {
    if (options?.onDrop) {
      options.onDrop({ target, reason: "bytes", bytes: Infinity, depth: 0 });
      return {};
    }
    throw new Error(`${target} must be an object`);
  }
  let size: { bytes: number; depth: number };
  try {
    size = measureJson(value);
  } catch {
    size = { bytes: Infinity, depth: 0 };
  }
  const reason = size.bytes > bound.maxBytes ? "bytes" :
    size.depth > bound.maxDepth ? "depth" : undefined;
  if (!reason) return value;
  if (options?.onDrop) {
    options.onDrop({ target, reason, ...size });
    return {};
  }
  if (options?.maxBytes !== undefined || options?.maxDepth !== undefined) {
    throw new Error(`${target} exceeds ${reason} limit`);
  }
  return {};
}

function unknown(
  input: unknown,
  kind: RecordKind,
  options: SocialRecordOptions | undefined,
  bound: RecordLimits,
): Record<string, unknown> {
  if (!isObject(input)) return {};
  const known = new Set([...envelopeKeys, ...Object.keys(records[kind].body.shape), "ext", "extra"]);
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!known.has(key)) define(fields, key, value);
  }
  return bag(fields, "extra", options, bound);
}

function validatePeers(input: Record<string, unknown>): void {
  for (const key of ["from", "to", "resolver", "relayed_by"]) {
    const party = input[key];
    if (party === undefined || party === null) continue;
    const peerKey = key === "relayed_by" ? party : isObject(party) ? party.key : undefined;
    const parsed = typeof peerKey === "string" ? parsePeerKey(peerKey) : undefined;
    if (!parsed?.ok || parsed.peer_key !== peerKey) {
      throw new Error(`invalid peer key in ${key}`);
    }
  }
  if (Array.isArray(input.vouched_by) &&
      input.vouched_by.some(peer => {
        const parsed = typeof peer === "string" ? parsePeerKey(peer) : undefined;
        return !parsed?.ok || parsed.peer_key !== peer;
      })) {
    throw new Error("invalid peer key in vouched_by");
  }
}

function validateProfileCards(input: Record<string, unknown>): void {
  for (const key of ["from", "to", "resolver"]) {
    const party = input[key];
    if (!isObject(party) || !isObject(party.card)) continue;
    const card = party.card;
    if (card.display_name !== undefined && !validateDisplayName(card.display_name).ok) {
      throw new Error("invalid profile display name");
    }
    if (card.bio !== undefined && !validateBio(card.bio).ok) {
      throw new Error("invalid profile bio");
    }
    const avatar = card.avatar;
    if (avatar !== undefined) {
      if (!isObject(avatar) || typeof avatar.value !== "string") {
        throw new Error("invalid profile avatar");
      }
      const value = avatar.kind === "blake3" ? `blake3:${avatar.value}` : avatar.value;
      if (!validateAvatar(value).ok) throw new Error("invalid profile avatar");
    }
  }
}

function validateExtensions(
  input: Record<string, unknown>,
  kind: RecordKind,
  bound: RecordLimits,
  registry: ExtRegistry,
): void {
  const recordExt = input.ext;
  if (isObject(recordExt)) registry.validate(records[kind].kind, recordExt, bound);
  for (const key of records[kind].parties) {
    const party = input[key];
    if (!isObject(party)) continue;
    const card = party.card;
    if (!isObject(card) || !isObject(card.ext)) continue;
    registry.validate("social.profile_card", card.ext, bound);
  }
}

function parseRecord<T>(
  kind: RecordKind,
  input: unknown,
  options?: SocialRecordOptions,
): T {
  const bound = limits(options);
  const { parties, schema } = records[kind];
  if (options?.gossip) {
    if ((kind !== "relayed" && kind !== "outcome") || !options.gossip.read) {
      throw new Error("gossip read context is required for a relayed record");
    }
    input = gossipToRecord(kind, input, options.gossip.read, bound);
  }
  const normalized = boundProfileExtensions(
    normalizeLegacy(input, parties),
    parties,
    options,
    bound,
  );
  if (!isObject(normalized)) throw new Error("social record must be an object");
  validatePeers(normalized);
  const parsed = schema.parse({
    ...normalized,
    ext: bag(normalized.ext, "ext", options, bound),
    extra: bag(normalized.extra, "extra", options, bound),
  }) as Record<string, unknown>;
  validateProfileCards(parsed);
  validateExtensions(parsed, kind, bound, options?.registry ?? extRegistry);
  parsed.unknownFields = unknown(normalized, kind, options, bound);
  return parsed as T;
}

function schema<T>(
  kind: RecordKind,
  options?: SocialRecordOptions,
): z.ZodType<T> {
  limits(options);
  return z.unknown().transform((input, ctx) => {
    try {
      return parseRecord<T>(kind, input, options);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "invalid social record",
      });
      return z.NEVER;
    }
  }) as z.ZodType<T>;
}

function toWire<T extends {
  ext: Record<string, unknown>;
  extra: Record<string, unknown>;
  unknownFields?: Record<string, unknown>;
}>(
  kind: RecordKind,
  record: T,
  options?: SocialRecordOptions,
): Record<string, unknown> {
  const bound = limits(options);
  const { unknownFields, ...known } = record;
  const serializationOptions = options?.gossip
    ? { ...options, onDrop: undefined, maxBytes: bound.maxBytes, maxDepth: bound.maxDepth }
    : options?.onDrop
    ? options
    : { ...options, maxBytes: bound.maxBytes, maxDepth: bound.maxDepth };
  const boundedKnown = boundProfileExtensions(known, records[kind].parties, serializationOptions, bound);
  const parsed = records[kind].schema.parse({
    ...(boundedKnown as Record<string, unknown>),
    ext: bag(known.ext, "ext", serializationOptions, bound),
    extra: bag(known.extra, "extra", serializationOptions, bound),
  }) as Record<string, unknown>;
  validatePeers(parsed);
  validateProfileCards(parsed);
  validateExtensions(parsed, kind, bound, options?.registry ?? extRegistry);
  const additional = bag(unknownFields, "extra", serializationOptions, bound);
  for (const [key, value] of Object.entries(additional)) {
    if (Object.hasOwn(parsed, key)) {
      throw new Error(`unknown wire field conflicts with modeled field: ${key}`);
    }
    define(parsed, key, value);
  }
  if (options?.gossip) {
    if ((kind !== "relayed" && kind !== "outcome") || !options.gossip.write) {
      throw new Error("gossip write context is required for a relayed record");
    }
    if (Object.keys(additional).length) throw new Error("gossip cannot carry unknown record fields");
    return recordToGossip(kind, parsed, options.gossip.write);
  }
  return parsed;
}

export const FriendRequestStatusSchema = GeneratedFriendRequestStatusSchema;
export const FriendOutcomeSchema = GeneratedFriendOutcomeSchema;
export { AvatarSchema, PartyRefSchema, ProfileCardSchema };

export function pendingRequestSchema(options?: SocialRecordOptions) {
  return schema<PendingRequest>("pending", options);
}
export function outboundRequestSchema(options?: SocialRecordOptions) {
  return schema<OutboundRequest>("outbound", options);
}
export function relayedRequestSchema(options?: SocialRecordOptions) {
  return schema<RelayedRequest>("relayed", options);
}
export function relayedOutcomeSchema(options?: SocialRecordOptions) {
  return schema<RelayedOutcome>("outcome", options);
}

export const pendingRequestFromWire = (input: unknown, options?: SocialRecordOptions) =>
  pendingRequestSchema(options).parse(input);
export const outboundRequestFromWire = (input: unknown, options?: SocialRecordOptions) =>
  outboundRequestSchema(options).parse(input);
export const relayedRequestFromWire = (input: unknown, options?: SocialRecordOptions) =>
  relayedRequestSchema(options).parse(input);
export const relayedOutcomeFromWire = (input: unknown, options?: SocialRecordOptions) =>
  relayedOutcomeSchema(options).parse(input);

export const pendingRequestToWire = (record: PendingRequest, options?: SocialRecordOptions) =>
  toWire("pending", record, options);
export const outboundRequestToWire = (record: OutboundRequest, options?: SocialRecordOptions) =>
  toWire("outbound", record, options);
export const relayedRequestToWire = (record: RelayedRequest, options?: SocialRecordOptions) =>
  toWire("relayed", record, options);
export const relayedOutcomeToWire = (record: RelayedOutcome, options?: SocialRecordOptions) =>
  toWire("outcome", record, options);
