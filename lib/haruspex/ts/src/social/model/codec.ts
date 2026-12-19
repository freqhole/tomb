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
} from "../codegen/schema.js";
import { EnvelopeSchema } from "../../record/codegen/schema.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import {
  DEFAULT_RECORD_LIMITS,
  measureJson,
  type RecordLimits,
  type WithExtraOptions,
} from "../../record/extra.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import type { Enveloped } from "../../record/types.js";
import { validateAvatar, validateBio, validateDisplayName } from "../profile.js";

export type KnownFriendRequestStatus =
  | "pending"
  | "accepted"
  | "accepted-pending-ack"
  | "rejected"
  | "expired";
export type FriendRequestStatus = KnownFriendRequestStatus | (string & {});
export type KnownFriendOutcome = "accepted" | "rejected";
export type FriendOutcome = KnownFriendOutcome | (string & {});
export type SocialRecordOptions = WithExtraOptions;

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
const bodyKnownKeys = {
  pending: Object.keys(PendingRequestBodySchema.shape),
  outbound: Object.keys(OutboundRequestBodySchema.shape),
  relayed: Object.keys(RelayedRequestBodySchema.shape),
  outcome: Object.keys(RelayedOutcomeBodySchema.shape),
};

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

function normalizeLegacyParty(
  input: Record<string, unknown>,
  party: string,
  prefix: string,
): void {
  if (Object.hasOwn(input, party)) {
    for (const suffix of ["node_id", "username", "bio", "avatar_data_url", "accent_color"]) {
      delete input[`${prefix}_${suffix}`];
    }
    return;
  }
  const keyName = `${prefix}_node_id`;
  if (!Object.hasOwn(input, keyName)) return;
  const key = input[keyName];
  const card: Record<string, unknown> = {};
  const name = input[`${prefix}_username`];
  if (typeof name === "string" && name.length > 0) card.display_name = name;
  const bio = input[`${prefix}_bio`];
  if (typeof bio === "string") card.bio = bio;
  const avatar = input[`${prefix}_avatar_data_url`];
  if (typeof avatar === "string" && avatar.length > 0) {
    const hash = avatar.startsWith("blake3:") ? avatar.slice("blake3:".length) : undefined;
    card.avatar = hash === undefined
      ? { kind: "data_url", value: avatar }
      : { kind: "blake3", value: hash };
  }
  const accentKey = `${prefix}_accent_color`;
  if (Object.hasOwn(input, accentKey)) {
    card.ext = {
      presentation: { v: 1, accent: input[accentKey] },
    };
  }
  for (const suffix of ["node_id", "username", "bio", "avatar_data_url", "accent_color"]) {
    delete input[`${prefix}_${suffix}`];
  }
  define(input, party, Object.keys(card).length ? { key, card } : { key });
}

function normalizeLegacy(input: unknown, parties: readonly [string, string][]): unknown {
  if (!isObject(input)) return input;
  const record = { ...input };
  for (const [party, prefix] of parties) normalizeLegacyParty(record, party, prefix);
  if (record.ext === undefined) record.ext = {};
  if (record.extra === undefined) record.extra = {};
  if (record.deleted_at === undefined) record.deleted_at = null;
  return record;
}

function boundProfileExtensions(
  input: unknown,
  parties: readonly [string, string][],
  options: SocialRecordOptions | undefined,
  bound: RecordLimits,
): unknown {
  if (!isObject(input)) return input;
  const record = { ...input };
  for (const [party] of parties) {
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
  kind: keyof typeof bodyKnownKeys,
  options: SocialRecordOptions | undefined,
  bound: RecordLimits,
): Record<string, unknown> {
  if (!isObject(input)) return {};
  const known = new Set([...envelopeKeys, ...bodyKnownKeys[kind], "ext", "extra"]);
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
    if (typeof peerKey !== "string" || !parsePeerKey(peerKey).ok) {
      throw new Error(`invalid peer key in ${key}`);
    }
  }
  if (Array.isArray(input.vouched_by) &&
      input.vouched_by.some(peer => typeof peer !== "string" || !parsePeerKey(peer).ok)) {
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
  kind: keyof typeof bodyKnownKeys,
  bound: RecordLimits,
): void {
  const recordKinds = {
    pending: "social.pending_request",
    outbound: "social.outbound_request",
    relayed: "social.relayed_request",
    outcome: "social.relayed_outcome",
  } as const;
  const recordExt = input.ext;
  if (isObject(recordExt)) extRegistry.validate(recordKinds[kind], recordExt, bound);
  for (const key of ["from", "to", "resolver"]) {
    const party = input[key];
    if (!isObject(party)) continue;
    const card = party.card;
    if (!isObject(card) || !isObject(card.ext)) continue;
    extRegistry.validate("social.profile_card", card.ext, bound);
  }
}

function parseRecord<T>(
  schema: z.ZodTypeAny,
  kind: keyof typeof bodyKnownKeys,
  parties: readonly [string, string][],
  input: unknown,
  options?: SocialRecordOptions,
): T {
  const bound = limits(options);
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
  validateExtensions(parsed, kind, bound);
  parsed.unknownFields = unknown(normalized, kind, options, bound);
  return parsed as T;
}

function schema<T>(
  wireSchema: z.ZodTypeAny,
  kind: keyof typeof bodyKnownKeys,
  parties: readonly [string, string][],
  options?: SocialRecordOptions,
): z.ZodType<T> {
  limits(options);
  return z.unknown().transform((input, ctx) => {
    try {
      return parseRecord<T>(wireSchema, kind, parties, input, options);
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
  wireSchema: z.ZodTypeAny,
  record: T,
  options?: SocialRecordOptions,
): Record<string, unknown> {
  const bound = limits(options);
  const { unknownFields, ...known } = record;
  const serializationOptions = options?.onDrop
    ? options
    : { ...options, maxBytes: bound.maxBytes, maxDepth: bound.maxDepth };
  const parties = ["from", "to", "resolver"]
    .filter(key => key in known)
    .map(key => [key, key] as [string, string]);
  const boundedKnown = boundProfileExtensions(known, parties, serializationOptions, bound);
  const parsed = wireSchema.parse({
    ...(boundedKnown as Record<string, unknown>),
    ext: bag(known.ext, "ext", serializationOptions, bound),
    extra: bag(known.extra, "extra", serializationOptions, bound),
  }) as Record<string, unknown>;
  validatePeers(parsed);
  validateProfileCards(parsed);
  const kind = "from" in parsed
    ? ("resolver" in parsed ? "outcome" : "to" in parsed ? "relayed" : "pending")
    : "outbound";
  validateExtensions(parsed, kind, bound);
  const additional = bag(unknownFields, "extra", serializationOptions, bound);
  for (const [key, value] of Object.entries(additional)) {
    if (Object.hasOwn(parsed, key)) {
      throw new Error(`unknown wire field conflicts with modeled field: ${key}`);
    }
    define(parsed, key, value);
  }
  return parsed;
}

export const FriendRequestStatusSchema = GeneratedFriendRequestStatusSchema;
export const FriendOutcomeSchema = GeneratedFriendOutcomeSchema;
export { AvatarSchema, PartyRefSchema, ProfileCardSchema };

export function pendingRequestSchema(options?: SocialRecordOptions) {
  return schema<PendingRequest>(PendingRequestSchema, "pending", [["from", "from"]], options);
}
export function outboundRequestSchema(options?: SocialRecordOptions) {
  return schema<OutboundRequest>(OutboundRequestSchema, "outbound", [["to", "to"]], options);
}
export function relayedRequestSchema(options?: SocialRecordOptions) {
  return schema<RelayedRequest>(
    RelayedRequestSchema, "relayed", [["from", "from"], ["to", "to"]], options,
  );
}
export function relayedOutcomeSchema(options?: SocialRecordOptions) {
  return schema<RelayedOutcome>(
    RelayedOutcomeSchema, "outcome", [["from", "from"], ["resolver", "resolver"]], options,
  );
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
  toWire(PendingRequestSchema, record, options);
export const outboundRequestToWire = (record: OutboundRequest, options?: SocialRecordOptions) =>
  toWire(OutboundRequestSchema, record, options);
export const relayedRequestToWire = (record: RelayedRequest, options?: SocialRecordOptions) =>
  toWire(RelayedRequestSchema, record, options);
export const relayedOutcomeToWire = (record: RelayedOutcome, options?: SocialRecordOptions) =>
  toWire(RelayedOutcomeSchema, record, options);
