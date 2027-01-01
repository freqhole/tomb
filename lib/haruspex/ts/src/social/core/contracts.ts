import { z } from "zod";

import type { PeerKey } from "../../identity/index.js";
import { peerKeyCanonical as peerKeySchema } from "../../identity/foundation/schema.js";
import { friendEdgeSchema, type FriendEdgeRecord } from "../../record/friend-edge.js";
import {
  EXTRA_MAX_BYTES,
  EXTRA_MAX_DEPTH,
  measureJson,
  type RecordLimits,
} from "../../record/extra.js";
import { assertSupportedRecord, type SocialStoreError } from "./store-error.js";
import {
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  RateWindowSchema,
  type FriendRequestOutcomeEvent,
  type IncomingFriendRequest,
  type RateWindow,
  type SocialRecordKind,
  SocialRecordKindSchema,
} from "./decision.js";
import {
  outboundRequestFromWire,
  outboundRequestToWire,
  pendingRequestFromWire,
  pendingRequestToWire,
  relayedOutcomeFromWire,
  relayedOutcomeToWire,
  relayedRequestFromWire,
  relayedRequestToWire,
  type OutboundRequest,
  type PendingRequest,
  type RelayedOutcome,
  type RelayedRequest,
  type SocialRecordOptions,
} from "./model.js";
import {
  type JsonValue,
  type EffectiveSocialPolicy,
  type PolicyTraceEntry,
  type SocialPolicy,
  validateSocialPolicy,
} from "../policy/validate.js";
import type { DecisionClaim } from "./decision.js";
import type { OrderedEntry, OrderedPage } from "./ordered.js";
import type { AppGrantRecord } from "../access/grant.js";
import { appGrantRecordFromWire } from "../access/grant.js";
import {
  EffectIdSchema,
  RecordIdSchema,
  RequestIdSchema,
  UnixMillisSchema,
  type RecordId,
} from "./primitives.js";

const groupIdSchema = z.string().min(1).brand<"GroupId">();
export type GroupId = z.output<typeof groupIdSchema>;

function isJsonValue(
  value: unknown,
  ancestors: Set<object> = new Set(),
  depth = 0,
  maxDepth = EXTRA_MAX_DEPTH,
): value is JsonValue {
  if (depth > maxDepth) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (ancestors.has(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index) ||
            !isJsonValue(value[index], ancestors, depth + 1, maxDepth)) {
          return false;
        }
      }
      return true;
    }
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value") ||
          !isJsonValue(descriptor.value, ancestors, depth + 1, maxDepth)) return false;
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

function safeIsJsonValue(value: unknown, maxDepth = EXTRA_MAX_DEPTH): value is JsonValue {
  try {
    return isJsonValue(value, new Set(), 0, maxDepth);
  } catch {
    return false;
  }
}

const jsonValueSchema = z.custom<JsonValue>(safeIsJsonValue).superRefine((value, ctx) => {
  try {
    const size = measureJson(value);
    if (size.bytes > EXTRA_MAX_BYTES || size.depth > EXTRA_MAX_DEPTH) {
      ctx.addIssue({ code: "custom", message: "JSON value exceeds record bounds" });
    }
  } catch {
    ctx.addIssue({ code: "custom", message: "value is not canonical JSON" });
  }
});
const bagSchema = z.record(z.string(), jsonValueSchema).superRefine((bag, ctx) => {
  try {
    const size = measureJson(bag);
    if (size.bytes > EXTRA_MAX_BYTES || size.depth > EXTRA_MAX_DEPTH) {
      ctx.addIssue({ code: "custom", message: "record bag exceeds record bounds" });
    }
  } catch {
    ctx.addIssue({ code: "custom", message: "record bag is not canonical JSON" });
  }
});

export interface RelayQueueItem {
  readonly id: RecordId;
  readonly rev: number;
  readonly updated_at: number;
  readonly deleted_at: number | null;
  readonly v: number;
  readonly ext: Record<string, unknown>;
  readonly extra: Record<string, unknown>;
  readonly sender: PeerKey;
  readonly target: PeerKey;
  readonly item: unknown;
}

export const RelayQueueItemSchema: z.ZodType<RelayQueueItem> = z.strictObject({
  id: RecordIdSchema,
  rev: UnixMillisSchema,
  updated_at: UnixMillisSchema,
  deleted_at: UnixMillisSchema.nullable(),
  v: z.number().int().positive().safe(),
  ext: bagSchema,
  extra: bagSchema,
  sender: peerKeySchema,
  target: peerKeySchema,
  item: jsonValueSchema,
});

export interface GroupMembership {
  readonly groupId: GroupId;
  readonly peer: PeerKey;
}

export const GroupMembershipSchema: z.ZodType<GroupMembership> = z.strictObject({
  groupId: groupIdSchema,
  peer: peerKeySchema,
});

export interface GroupMembershipQuery {
  readonly groups: readonly GroupId[];
  readonly peers: readonly PeerKey[];
  readonly now: number;
}

export const GroupMembershipQuerySchema: z.ZodType<GroupMembershipQuery> = z.strictObject({
  groups: z.array(groupIdSchema),
  peers: z.array(peerKeySchema),
  now: UnixMillisSchema,
});

export interface GroupMembershipSnapshot {
  readonly completeFor: readonly GroupId[];
  readonly memberships: readonly GroupMembership[];
  readonly asOf: number;
}

export const GroupMembershipSnapshotSchema: z.ZodType<GroupMembershipSnapshot> = z.strictObject({
  completeFor: z.array(groupIdSchema),
  memberships: z.array(GroupMembershipSchema),
  asOf: UnixMillisSchema,
});

export type GroupMembershipError =
  | { readonly code: "unavailable"; readonly groups: readonly GroupId[] }
  | { readonly code: "incomplete"; readonly groups: readonly GroupId[] }
  | { readonly code: "unknown"; readonly raw: unknown };

export interface GroupMembershipProvider {
  load(query: GroupMembershipQuery): Promise<
    { readonly ok: true; readonly value: GroupMembershipSnapshot } |
    { readonly ok: false; readonly error: GroupMembershipError }
  >;
}

export interface SocialScope {
  readonly localPeer: PeerKey;
  readonly peers: readonly PeerKey[];
  readonly recordKinds: readonly SocialRecordKind[];
  readonly groupIds: readonly GroupId[];
}

export const SocialScopeSchema: z.ZodType<SocialScope> = z.strictObject({
  localPeer: peerKeySchema,
  peers: z.array(peerKeySchema),
  recordKinds: z.array(SocialRecordKindSchema),
  groupIds: z.array(groupIdSchema),
});

function validatedPolicy(value: unknown): value is SocialPolicy {
  return typeof value === "object" && value !== null &&
    validateSocialPolicy(value as SocialPolicy).ok;
}

const policySchema = z.custom<SocialPolicy>(validatedPolicy);

function appGrantFromWire(value: unknown, options?: SocialRecordOptions): AppGrantRecord {
  return appGrantRecordFromWire(
    value,
    options?.registry,
    {
      maxBytes: options?.maxBytes ?? EXTRA_MAX_BYTES,
      maxDepth: options?.maxDepth ?? EXTRA_MAX_DEPTH,
    },
  );
}

function internalRecordSchema<T>(
  encode: (record: T, options?: SocialRecordOptions) => unknown,
  decode: (wire: unknown, options?: SocialRecordOptions) => T,
  options?: SocialRecordOptions,
): z.ZodType<T> {
  return z.unknown().transform((value, ctx) => {
    try {
      return decode(encode(value as T, options), options);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "invalid social record",
      });
      return z.NEVER;
    }
  });
}

function pendingSchemaFor(options?: SocialRecordOptions) {
  return internalRecordSchema<PendingRequest>(
    (value, recordOptions) => pendingRequestToWire(value, recordOptions),
    (value, recordOptions) => pendingRequestFromWire(value, recordOptions),
    options,
  );
}

function outboundSchemaFor(options?: SocialRecordOptions) {
  return internalRecordSchema<OutboundRequest>(
    (value, recordOptions) => outboundRequestToWire(value, recordOptions),
    (value, recordOptions) => outboundRequestFromWire(value, recordOptions),
    options,
  );
}

function relayedRequestSchemaFor(options?: SocialRecordOptions) {
  return internalRecordSchema<RelayedRequest>(
    (value, recordOptions) => relayedRequestToWire(value, recordOptions),
    (value, recordOptions) => relayedRequestFromWire(value, recordOptions),
    options,
  );
}

function relayedOutcomeSchemaFor(options?: SocialRecordOptions) {
  return internalRecordSchema<RelayedOutcome>(
    (value, recordOptions) => relayedOutcomeToWire(value, recordOptions),
    (value, recordOptions) => relayedOutcomeFromWire(value, recordOptions),
    options,
  );
}

export type SocialRecord =
  | { readonly kind: "friend_edge"; readonly record: FriendEdgeRecord }
  | { readonly kind: "pending_request"; readonly record: PendingRequest }
  | { readonly kind: "outbound_request"; readonly record: OutboundRequest }
  | { readonly kind: "relayed_request"; readonly record: RelayedRequest }
  | { readonly kind: "relayed_outcome"; readonly record: RelayedOutcome }
  | { readonly kind: "relay_queue_item"; readonly record: RelayQueueItem }
  | {
    readonly kind: "unknown";
    readonly recordKind: string;
    readonly record: {
      readonly id: RecordId;
      readonly rev: number;
      readonly updated_at: number;
      readonly deleted_at: number | null;
      readonly v: number;
      readonly value: JsonValue;
    };
  }
  | { readonly kind: "social_policy"; readonly record: SocialPolicy }
  | { readonly kind: "app_grant"; readonly record: AppGrantRecord };

export function socialRecordSchema(options?: SocialRecordOptions): z.ZodType<SocialRecord> {
  return z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("friend_edge"), record: friendEdgeSchema(options) }),
    z.strictObject({ kind: z.literal("pending_request"), record: pendingSchemaFor(options) }),
    z.strictObject({ kind: z.literal("outbound_request"), record: outboundSchemaFor(options) }),
    z.strictObject({ kind: z.literal("relayed_request"), record: relayedRequestSchemaFor(options) }),
    z.strictObject({ kind: z.literal("relayed_outcome"), record: relayedOutcomeSchemaFor(options) }),
    z.strictObject({ kind: z.literal("relay_queue_item"), record: RelayQueueItemSchema }),
    z.strictObject({
      kind: z.literal("unknown"),
      recordKind: z.string().min(1),
      record: z.strictObject({
        id: RecordIdSchema,
        rev: UnixMillisSchema,
        updated_at: UnixMillisSchema,
        deleted_at: UnixMillisSchema.nullable(),
        v: z.number().int().positive().safe(),
        value: jsonValueSchema,
      }),
    }),
    z.strictObject({ kind: z.literal("social_policy"), record: policySchema }),
    z.strictObject({
      kind: z.literal("app_grant"),
      record: z.unknown().transform((value, ctx) => {
        try {
          return appGrantFromWire(value, options);
        } catch (error) {
          ctx.addIssue({
            code: "custom",
            message: error instanceof Error ? error.message : "invalid app grant record",
          });
          return z.NEVER;
        }
      }),
    }),
  ]);
}

export const SocialRecordSchema = socialRecordSchema();

export type DeltaOperation =
  | { readonly op: "upsert"; readonly record: SocialRecord }
  | {
    readonly op: "tombstone";
    readonly record_kind: SocialRecordKind;
    readonly id: RecordId;
    readonly expected_rev: number;
    readonly deleted_at: number;
  };

export function deltaOperationSchema(options?: SocialRecordOptions): z.ZodType<DeltaOperation> {
  return z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("upsert"), record: socialRecordSchema(options) }),
    z.strictObject({
      op: z.literal("tombstone"),
      record_kind: SocialRecordKindSchema,
      id: RecordIdSchema,
      expected_rev: UnixMillisSchema,
      deleted_at: UnixMillisSchema,
    }),
  ]);
}

export const DeltaOperationSchema = deltaOperationSchema();

export interface SocialDelta {
  readonly operations: readonly DeltaOperation[];
  readonly claim: DecisionClaim | null;
  readonly rateWindows: readonly RateWindow[];
  readonly policyTrace: readonly PolicyTraceEntry[];
}

const internalDecisionClaimSchema: z.ZodType<DecisionClaim> = z.strictObject({
  id: RecordIdSchema,
  target: z.string().min(1),
  decision: z.string().min(1),
  decidedAt: UnixMillisSchema,
});

const policyTraceEntrySchema: z.ZodType<PolicyTraceEntry> = z.strictObject({
  field: z.string(),
  userRuleIndex: z.number().int().nonnegative().nullable(),
  appBound: z.string(),
  effectiveValue: jsonValueSchema,
});

export function socialDeltaSchema(options?: SocialRecordOptions): z.ZodType<SocialDelta> {
  return z.strictObject({
    operations: z.array(deltaOperationSchema(options)),
    claim: internalDecisionClaimSchema.nullable(),
    rateWindows: z.array(RateWindowSchema),
    policyTrace: z.array(policyTraceEntrySchema),
  });
}

export const SocialDeltaSchema = socialDeltaSchema();

export interface Effect {
  readonly id: z.output<typeof EffectIdSchema>;
  /** effect payloads remain data until an explicitly authorized adapter handles them. */
  readonly kind: JsonValue;
}

export const EffectSchema: z.ZodType<Effect> = z.strictObject({
  id: EffectIdSchema,
  kind: z.custom<JsonValue>((value) =>
    value !== null && typeof value === "object" && !Array.isArray(value) && isJsonValue(value)
  ),
});

export interface Decision {
  readonly delta: SocialDelta;
  readonly effects: readonly Effect[];
}

export function decisionSchema(options?: SocialRecordOptions): z.ZodType<Decision> {
  return z.strictObject({
    delta: socialDeltaSchema(options),
    effects: z.array(EffectSchema),
  }).superRefine((decision, ctx) => {
    if (decision.effects.length > 0 && decision.delta.claim === null) {
      ctx.addIssue({
        code: "custom",
        path: ["delta", "claim"],
        message: "effectful decisions require a first-wins claim",
      });
    }
  });
}

export const DecisionSchema = decisionSchema();

export interface EffectReceipt {
  readonly effectId: z.output<typeof EffectIdSchema>;
  /** a send is best effort: a failed send still finalizes the decision it belongs to. */
  readonly status: "completed" | "failed";
}

export const EffectReceiptSchema: z.ZodType<EffectReceipt> = z.strictObject({
  effectId: EffectIdSchema,
  status: z.enum(["completed", "failed"]),
});

export type EffectReport = { readonly type: "executed"; readonly receipt: EffectReceipt };

export const EffectReportSchema: z.ZodType<EffectReport> = z.strictObject({
  type: z.literal("executed"),
  receipt: EffectReceiptSchema,
});

export interface SocialServiceResult {
  readonly decision: Decision;
  readonly effectReports: readonly EffectReport[];
}

export function socialServiceResultSchema(options?: SocialRecordOptions): z.ZodType<SocialServiceResult> {
  return z.strictObject({
    decision: decisionSchema(options),
    effectReports: z.array(EffectReportSchema),
  });
}

export const SocialServiceResultSchema = socialServiceResultSchema();

export type DecisionClaimState =
  | { readonly state: "pending"; readonly decision: Decision }
  | { readonly state: "finalized"; readonly result: SocialServiceResult };

export function decisionClaimStateSchema(options?: SocialRecordOptions): z.ZodType<DecisionClaimState> {
  const resultSchema = socialServiceResultSchema(options);
  return z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("pending"), decision: decisionSchema(options) }),
    z.strictObject({ state: z.literal("finalized"), result: resultSchema }),
  ]);
}

export const DecisionClaimStateSchema = decisionClaimStateSchema();

export { assertSupportedRecord, SocialStoreError, type SocialStoreErrorCode } from "./store-error.js";

export interface SocialTransaction {
  load(scope: SocialScope, mode?: "sync"): Promise<SocialSnapshot>;
  loadOpaque(
    kind: string,
    id: RecordId,
    limits: RecordLimits,
  ): Promise<OpaqueSocialRecord | null>;
  listOpaque(kind: string, limits: RecordLimits): Promise<readonly OpaqueSocialRecord[]>;
  compareExchangeOpaque(
    kind: string,
    id: RecordId,
    expectedRevision: number | null,
    next: OpaqueSocialRecord,
    limits: RecordLimits,
  ): Promise<void>;
  /** adds one entry to a stream; false (and nothing written) when the stream already holds its id. */
  putOrdered(kind: string, stream: string, entry: OrderedEntry): Promise<boolean>;
  /** replaces only the value of an existing entry, preserving its cursor; false when absent. */
  replaceOrdered(kind: string, stream: string, id: string, value: JsonValue): Promise<boolean>;
  /** one page of a stream, newest first; see `OrderedPage`. */
  pageOrdered(kind: string, stream: string, page: OrderedPage): Promise<readonly OrderedEntry[]>;
  loadClaim(id: RecordId): Promise<DecisionClaimState | undefined>;
  claimFirstWins(decision: Decision): Promise<DecisionClaimState>;
  apply(delta: SocialDelta, mode?: "sync"): Promise<void>;
  applyAndFinalize(
    claimId: RecordId, effectReports: readonly EffectReport[],
    prepare?: (delta: SocialDelta, current: SocialSnapshot) => SocialDelta,
  ): Promise<SocialServiceResult>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface SocialStore {
  begin(): Promise<SocialTransaction>;
}

export interface SocialSnapshot {
  readonly localPeer: PeerKey;
  readonly policy: SocialPolicy;
  readonly edges: readonly FriendEdgeRecord[];
  readonly pendingRequests: readonly PendingRequest[];
  readonly outboundRequests: readonly OutboundRequest[];
  readonly relayedRequests: readonly RelayedRequest[];
  readonly relayedOutcomes: readonly RelayedOutcome[];
  readonly rateWindows: readonly RateWindow[];
  readonly relayItems: readonly RelayQueueItem[];
  readonly appGrants: readonly AppGrantRecord[];
  readonly groupMemberships: GroupMembershipSnapshot | null;
}

export interface OpaqueSocialRecord {
  readonly recordKind: string;
  readonly id: RecordId;
  readonly revision: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
  readonly version: number;
  readonly value: JsonValue;
}

export function opaqueSocialRecordSchema(limits: RecordLimits): z.ZodType<OpaqueSocialRecord> {
  const parsedLimits = z.strictObject({
    maxBytes: z.number().int().nonnegative().safe(),
    maxDepth: z.number().int().nonnegative().safe(),
  }).parse(limits);
  const valueSchema = z.custom<JsonValue>((value) =>
    safeIsJsonValue(value, parsedLimits.maxDepth)
  ).superRefine((value, ctx) => {
    try {
      const size = measureJson(value);
      if (size.bytes > parsedLimits.maxBytes) {
        ctx.addIssue({
          code: "custom",
          message: "opaque record value exceeds the configured byte limit",
        });
      }
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "invalid opaque record value",
      });
    }
  });
  return z.strictObject({
    recordKind: z.string().min(1),
    id: RecordIdSchema,
    revision: UnixMillisSchema,
    updatedAt: UnixMillisSchema,
    deletedAt: UnixMillisSchema.nullable(),
    version: z.number().int().positive().safe(),
    value: valueSchema,
  });
}

export function socialSnapshotSchema(options?: SocialRecordOptions): z.ZodType<SocialSnapshot> {
  return z.strictObject({
    localPeer: peerKeySchema,
    policy: policySchema,
    edges: z.array(friendEdgeSchema(options)),
    pendingRequests: z.array(pendingSchemaFor(options)),
    outboundRequests: z.array(outboundSchemaFor(options)),
    relayedRequests: z.array(relayedRequestSchemaFor(options)),
    relayedOutcomes: z.array(relayedOutcomeSchemaFor(options)),
    rateWindows: z.array(RateWindowSchema),
    relayItems: z.array(RelayQueueItemSchema),
    appGrants: z.array(z.unknown().transform((value, ctx) => {
      try {
        return appGrantFromWire(value, options);
      } catch (error) {
        ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "invalid app grant" });
        return z.NEVER;
      }
    })).default([]),
    groupMemberships: GroupMembershipSnapshotSchema.nullable(),
  });
}

export const SocialSnapshotSchema = socialSnapshotSchema();

export function snapshotForScope(
  snapshot: SocialSnapshot,
  scope: SocialScope,
  schema: ReturnType<typeof socialSnapshotSchema> = socialSnapshotSchema(),
  mode?: "sync",
): SocialSnapshot {
  const parsedScope = SocialScopeSchema.parse(scope);
  const recordKinds = parsedScope.recordKinds.map((kind) =>
    typeof kind === "string" ? kind : kind.unknown
  );
  const includes = (kind: string) => recordKinds.includes(kind);
  const peers = new Set<string>(parsedScope.peers);
  const includesPeer = (peer: string | null | undefined) =>
    peer !== null && peer !== undefined && (mode === "sync" || peers.has(peer));
  const groups = new Set(parsedScope.groupIds);
  const memberships = snapshot.groupMemberships === null
    ? null
    : {
        ...structuredClone(snapshot.groupMemberships),
        completeFor: snapshot.groupMemberships.completeFor.filter((group) => groups.has(group)),
        memberships: snapshot.groupMemberships.memberships.filter((item) =>
          groups.has(item.groupId) && includesPeer(item.peer)
        ),
      };

  const scoped = {
    localPeer: snapshot.localPeer,
    policy: snapshot.policy,
    edges: includes("friend_edge")
      ? snapshot.edges.filter((edge) => includesPeer(edge.peer_key))
      : [],
    pendingRequests: includes("pending_request")
      ? snapshot.pendingRequests.filter((request) => includesPeer(request.from.key))
      : [],
    outboundRequests: includes("outbound_request")
      ? snapshot.outboundRequests.filter((request) => includesPeer(request.to.key))
      : [],
    relayedRequests: includes("relayed_request")
      ? snapshot.relayedRequests.filter((request) =>
        includesPeer(request.from.key) || includesPeer(request.to.key)
      )
      : [],
    relayedOutcomes: includes("relayed_outcome")
      ? snapshot.relayedOutcomes.filter((outcome) =>
        includesPeer(outcome.from.key) || includesPeer(outcome.resolver.key)
      )
      : [],
    rateWindows: snapshot.rateWindows.filter((window) => includesPeer(window.peer)),
    relayItems: includes("relay_queue_item")
      ? snapshot.relayItems.filter((item) =>
        includesPeer(item.sender) || includesPeer(item.target)
      )
      : [],
    appGrants: includes("app_grant") ? snapshot.appGrants : [],
    groupMemberships: memberships,
  };
  for (const record of [
    scoped.policy,
    ...scoped.edges,
    ...scoped.pendingRequests,
    ...scoped.outboundRequests,
    ...scoped.relayedRequests,
    ...scoped.relayedOutcomes,
    ...scoped.relayItems,
    ...(scoped.appGrants ?? []),
  ]) assertSupportedRecord(record);
  return schema.parse(scoped);
}

export type SocialDecisionEvent =
  | { readonly type: "incoming_friend_request"; readonly event: IncomingFriendRequest }
  | { readonly type: "friend_request_outcome"; readonly event: FriendRequestOutcomeEvent }
  | { readonly type: "resolve_request"; readonly event: ResolveRequestEvent }
  | { readonly type: "relay_digest"; readonly event: RelayDigestEvent }
  | { readonly type: "prune_expired"; readonly event: Record<string, never> };

export const ResolveRequestEventSchema = z.strictObject({
  request_id: RequestIdSchema,
  peer: peerKeySchema,
  outcome: z.string(),
  resolver_profile: z.strictObject({
    name: z.string(),
    bio: z.string().optional(),
    avatar: z.string().optional(),
    accent: z.number().int().safe().optional(),
  }),
}).transform(({ request_id, resolver_profile, ...rest }) => ({
  ...rest,
  requestId: request_id,
  resolverProfile: resolver_profile,
}));

export type ResolveRequestEvent = z.output<typeof ResolveRequestEventSchema>;

export interface RelayDigestEvent {
  readonly sender: PeerKey;
  readonly items: readonly RelayQueueItem[];
}

export const RelayDigestEventSchema: z.ZodType<RelayDigestEvent> = z.strictObject({
  sender: peerKeySchema,
  items: z.array(RelayQueueItemSchema),
});

const decisionEventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("incoming_friend_request"), event: IncomingFriendRequestSchema }),
  z.strictObject({ type: z.literal("friend_request_outcome"), event: FriendRequestOutcomeEventSchema }),
  z.strictObject({ type: z.literal("resolve_request"), event: ResolveRequestEventSchema }),
  z.strictObject({ type: z.literal("relay_digest"), event: RelayDigestEventSchema }),
  z.strictObject({ type: z.literal("prune_expired"), event: z.strictObject({}) }),
]);

export type SocialEventSchemaOutput = z.output<typeof decisionEventSchema>;
export type SocialEvent = SocialEventSchemaOutput;

export const SocialEventSchema = decisionEventSchema;

export type SocialNotYetImplementedError = {
  readonly code: "not_yet_implemented";
  readonly operation: string;
};

/** why an incoming request or outcome was dropped for its origin proof. */
export type OriginProofFailure = "friend_request_without_proof" | "friend_proof_invalid";

export type SocialError =
  | { readonly code: "invalid_record"; readonly field: string; readonly reason: string }
  | SocialNotYetImplementedError
  | { readonly code: "origin_proof"; readonly reason: OriginProofFailure }
  | { readonly code: "request_suppressed" }
  | { readonly code: "store"; readonly error: SocialStoreError };

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function validateSocialSnapshot(value: unknown): Result<SocialSnapshot, SocialError> {
  const parsed = SocialSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: "invalid_record",
        field: parsed.error.issues[0]?.path.join(".") ?? "snapshot",
        reason: parsed.error.issues[0]?.message ?? "invalid social snapshot",
      },
    };
  }
  return { ok: true, value: parsed.data };
}

export type { EffectiveSocialPolicy, PolicyTraceEntry, SocialPolicy };
export type { IncomingFriendRequest, FriendRequestOutcomeEvent, RateWindow };
