import { canonicalJson } from "../../record/canonical.js";
import {
  assertSupportedRecord,
  decisionClaimStateSchema,
  decisionSchema,
  EffectReportSchema,
  opaqueSocialRecordSchema,
  socialDeltaSchema,
  socialRecordSchema,
  socialServiceResultSchema,
  socialSnapshotSchema,
  snapshotForScope,
  SocialScopeSchema,
  SocialStoreError,
  type Decision,
  type DecisionClaimState,
  type DeltaOperation,
  type EffectReport,
  type OpaqueSocialRecord,
  type SocialDelta,
  type SocialRecord,
  type SocialScope,
  type SocialSnapshot,
  type SocialStore,
  type SocialTransaction,
} from "../core/contracts.js";
import { SocialRecordKindSchema } from "../core/decision.js";
import type { SocialRecordOptions } from "../core/model.js";
import { UnixMillisSchema, RecordIdSchema, type RecordId } from "../core/primitives.js";
import type { RecordLimits } from "../../record/extra.js";
import { parseSocialOwner, socialOwnerKey, type SocialOwner } from "../core/owner.js";
import { applyDelta as applySyncDelta } from "./apply.js";
import {
  parseOrderedEntry,
  parseOrderedName,
  parseOrderedPage,
  selectOrderedPage,
  type OrderedEntry,
  type OrderedPage,
} from "../core/ordered.js";

interface MemoryState {
  snapshot: SocialSnapshot;
  claims: Map<string, DecisionClaimState>;
  claimTargets: Map<string, string>;
  opaqueRecords: Map<string, OpaqueSocialRecord>;
  /** by `opaqueKey(kind, stream)`, then by entry id. */
  ordered: Map<string, Map<string, OrderedEntry>>;
  version: number;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function encoded(value: unknown): string {
  return new TextDecoder().decode(canonicalJson(value));
}

function opaqueKey(kind: string, id: string): string {
  return JSON.stringify([kind, id]);
}

function parseOpaqueKind(kind: string): string {
  const parsed = SocialRecordKindSchema.parse(kind);
  if (typeof parsed !== "object") {
    throw new SocialStoreError("corrupt_record", `opaque kind is reserved for social records: ${kind}`);
  }
  return parsed.unknown;
}

function parseOpaqueRecord(
  value: unknown,
  kind: string,
  id: RecordId,
  limits: RecordLimits,
): OpaqueSocialRecord {
  const parsed = opaqueSocialRecordSchema(limits).parse(value);
  if (parsed.recordKind !== kind || parsed.id !== id) {
    throw new SocialStoreError("corrupt_record", `opaque record key mismatch: ${id}`, id);
  }
  return parsed;
}

function checkedUpsert<T extends { readonly id: string; readonly rev: number; readonly v: number }>(
  existing: T | undefined,
  record: T,
): T {
  assertSupportedRecord(record);
  if (existing !== undefined) {
    assertSupportedRecord(existing);
    if (encoded(existing) === encoded(record)) return existing;
    if (record.rev <= existing.rev) {
      throw new SocialStoreError(
        "conflict",
        `record revision did not advance: ${record.id}`,
        RecordIdSchema.parse(record.id),
      );
    }
  }
  return record;
}

function upsert<T extends { readonly id: string; readonly rev: number; readonly v: number }>(rows: readonly T[], record: T): T[] {
  const next = checkedUpsert(rows.find((row) => row.id === record.id), record);
  return rows.some((row) => row.id === record.id)
    ? rows.map((row) => row.id === record.id ? next : row)
    : [...rows, next];
}

function replaceRecord(
  snapshot: SocialSnapshot,
  record: SocialRecord,
  recordSchema: ReturnType<typeof socialRecordSchema>,
): SocialSnapshot {
  const parsed = recordSchema.parse(record);
  switch (parsed.kind) {
    case "social_policy": return {
      ...snapshot,
      policy: checkedUpsert(
        snapshot.policy.id === parsed.record.id ? snapshot.policy : undefined,
        parsed.record,
      ),
    };
    case "friend_edge": return { ...snapshot, edges: upsert(snapshot.edges, parsed.record) };
    case "pending_request": return { ...snapshot, pendingRequests: upsert(snapshot.pendingRequests, parsed.record) };
    case "outbound_request": return { ...snapshot, outboundRequests: upsert(snapshot.outboundRequests, parsed.record) };
    case "relayed_request": return { ...snapshot, relayedRequests: upsert(snapshot.relayedRequests, parsed.record) };
    case "relayed_outcome": return { ...snapshot, relayedOutcomes: upsert(snapshot.relayedOutcomes, parsed.record) };
    case "relay_queue_item": return { ...snapshot, relayItems: upsert(snapshot.relayItems, parsed.record) };
    case "app_grant": return {
      ...snapshot,
      appGrants: upsert(snapshot.appGrants ?? [], parsed.record),
    };
    case "unknown": return snapshot;
  }
}

type TombstoneOperation = Extract<DeltaOperation, { op: "tombstone" }>;

function tombstone<T extends { readonly id: string; readonly rev: number; readonly v: number }>(
  rows: readonly T[],
  operation: TombstoneOperation,
): T[] {
  const record = rows.find((row) => row.id === operation.id);
  if (!record || record.rev !== operation.expected_rev) {
    throw new SocialStoreError("conflict", `record revision changed: ${operation.id}`, operation.id);
  }
  assertSupportedRecord(record);
  if (record.rev === Number.MAX_SAFE_INTEGER) {
    throw new SocialStoreError("corrupt_record", `record revision would overflow: ${operation.id}`, operation.id);
  }
  return rows.map((row) => row.id === operation.id
    ? {
      ...row,
      rev: row.rev + 1,
      updated_at: operation.deleted_at,
      deleted_at: operation.deleted_at,
    }
    : row);
}

function applyOperation(
  snapshot: SocialSnapshot,
  operation: DeltaOperation,
  recordSchema: ReturnType<typeof socialRecordSchema>,
): SocialSnapshot {
  if (operation.op === "upsert") {
    return replaceRecord(snapshot, operation.record, recordSchema);
  }

  const kind = typeof operation.record_kind === "string"
    ? operation.record_kind
    : operation.record_kind.unknown;
  switch (kind) {
    case "friend_edge": return { ...snapshot, edges: tombstone(snapshot.edges, operation) };
    case "pending_request": return { ...snapshot, pendingRequests: tombstone(snapshot.pendingRequests, operation) };
    case "outbound_request": return { ...snapshot, outboundRequests: tombstone(snapshot.outboundRequests, operation) };
    case "relayed_request": return { ...snapshot, relayedRequests: tombstone(snapshot.relayedRequests, operation) };
    case "relayed_outcome": return { ...snapshot, relayedOutcomes: tombstone(snapshot.relayedOutcomes, operation) };
    case "relay_queue_item": return { ...snapshot, relayItems: tombstone(snapshot.relayItems, operation) };
    case "app_grant": return {
      ...snapshot,
      appGrants: tombstone(snapshot.appGrants ?? [], operation),
    };
    case "social_policy": return { ...snapshot, policy: tombstone([snapshot.policy], operation)[0] };
    case "unknown": throw new SocialStoreError("corrupt_record", `unsupported record kind: ${kind}`);
    default: throw new SocialStoreError("corrupt_record", `unsupported record kind: ${kind}`);
  }
}

function applyDelta(
  snapshot: SocialSnapshot,
  delta: SocialDelta,
  recordSchema: ReturnType<typeof socialRecordSchema>,
  deltaSchema: ReturnType<typeof socialDeltaSchema>,
): SocialSnapshot {
  const parsed = deltaSchema.parse(delta);
  if (parsed.claim !== null) {
    throw new SocialStoreError("unavailable", "apply does not accept a claimed decision");
  }
  let next = clone(snapshot);
  for (const operation of parsed.operations) next = applyOperation(next, operation, recordSchema);
  for (const window of parsed.rateWindows) {
    const windows = next.rateWindows;
    next = {
      ...next,
      rateWindows: windows.some((candidate) => candidate.peer === window.peer)
        ? windows.map((candidate) => candidate.peer === window.peer ? clone(window) : candidate)
        : [...windows, clone(window)],
    };
  }
  return next;
}

function cloneState(state: MemoryState): MemoryState {
  return {
    snapshot: clone(state.snapshot),
    claims: new Map([...state.claims].map(([id, claim]) => [id, clone(claim)])),
    claimTargets: new Map(state.claimTargets),
    opaqueRecords: new Map([...state.opaqueRecords].map(([key, record]) => [
      key,
      clone(record),
    ])),
    ordered: new Map([...state.ordered].map(([key, stream]) => [key, new Map(stream)])),
    version: state.version,
  };
}

class MemoryTransaction implements SocialTransaction {
  private closed = false;

  constructor(
    private readonly state: MemoryState,
    private readonly owner: SocialOwner,
    private readonly baseVersion: number,
    private readonly commitState: (state: MemoryState, baseVersion: number) => void,
    private readonly snapshotSchema: ReturnType<typeof socialSnapshotSchema>,
    private readonly recordSchema: ReturnType<typeof socialRecordSchema>,
    private readonly deltaSchema: ReturnType<typeof socialDeltaSchema>,
    private readonly savedDecisionSchema: ReturnType<typeof decisionSchema>,
    private readonly claimStateSchema: ReturnType<typeof decisionClaimStateSchema>,
    private readonly serviceResultSchema: ReturnType<typeof socialServiceResultSchema>,
  ) {}

  private ensureOpen(): void {
    if (this.closed) throw new SocialStoreError("unavailable", "transaction is already closed");
  }

  async load(scope: SocialScope, mode?: "sync"): Promise<SocialSnapshot> {
    this.ensureOpen();
    const parsedScope = SocialScopeSchema.parse(scope);
    if (this.owner.kind === "peer" && parsedScope.localPeer !== this.owner.peer) {
      throw new SocialStoreError("unavailable", "scope local peer does not match this store");
    }
    if (this.owner.kind !== "peer" && this.state.snapshot.localPeer !== parsedScope.localPeer) {
      this.state.snapshot = { ...this.state.snapshot, localPeer: parsedScope.localPeer };
    }
    return snapshotForScope(this.state.snapshot, parsedScope, this.snapshotSchema, mode);
  }

  async loadOpaque(
    kind: string,
    id: string,
    limits: RecordLimits,
  ): Promise<OpaqueSocialRecord | null> {
    this.ensureOpen();
    const recordKind = parseOpaqueKind(kind);
    const recordId = RecordIdSchema.parse(id);
    const value = this.state.opaqueRecords.get(opaqueKey(recordKind, recordId));
    return value === undefined ? null : clone(parseOpaqueRecord(value, recordKind, recordId, limits));
  }

  async listOpaque(kind: string, limits: RecordLimits): Promise<readonly OpaqueSocialRecord[]> {
    this.ensureOpen();
    const recordKind = parseOpaqueKind(kind);
    return [...this.state.opaqueRecords.values()]
      .filter((record) => record.recordKind === recordKind)
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((record) => clone(parseOpaqueRecord(record, recordKind, record.id, limits)));
  }

  async compareExchangeOpaque(
    kind: string,
    id: string,
    expectedRevision: number | null,
    next: OpaqueSocialRecord,
    limits: RecordLimits,
  ): Promise<void> {
    this.ensureOpen();
    const recordKind = parseOpaqueKind(kind);
    const recordId = RecordIdSchema.parse(id);
    const parsed = parseOpaqueRecord(next, recordKind, recordId, limits);
    const key = opaqueKey(recordKind, recordId);
    const existing = this.state.opaqueRecords.get(key);
    if (expectedRevision === null) {
      if (existing !== undefined) {
        throw new SocialStoreError("conflict", `opaque record already exists: ${recordId}`, recordId);
      }
    } else {
      const expected = UnixMillisSchema.parse(expectedRevision);
      if (expected === Number.MAX_SAFE_INTEGER) {
        throw new SocialStoreError("corrupt_record", `opaque record revision overflow: ${recordId}`, recordId);
      }
      if (existing === undefined || existing.revision !== expected ||
          parsed.revision !== expected + 1) {
        throw new SocialStoreError("conflict", `opaque record revision changed: ${recordId}`, recordId);
      }
    }
    this.state.opaqueRecords.set(key, clone(parsed));
  }

  async putOrdered(kind: string, stream: string, entry: OrderedEntry): Promise<boolean> {
    this.ensureOpen();
    const key = opaqueKey(parseOrderedName(kind), parseOrderedName(stream));
    const parsed = parseOrderedEntry(entry);
    const entries = this.state.ordered.get(key) ?? new Map<string, OrderedEntry>();
    if (entries.has(parsed.id)) return false;
    entries.set(parsed.id, clone(parsed));
    this.state.ordered.set(key, entries);
    return true;
  }

  async replaceOrdered(kind: string, stream: string, id: string, value: OrderedEntry["value"]): Promise<boolean> {
    this.ensureOpen();
    const key = opaqueKey(parseOrderedName(kind), parseOrderedName(stream));
    const parsed = parseOrderedEntry({ id, at: 0, value });
    const entries = this.state.ordered.get(key);
    const previous = entries?.get(parsed.id);
    if (!entries || !previous) return false;
    entries.set(parsed.id, clone({ ...previous, value: parsed.value }));
    return true;
  }

  async pageOrdered(kind: string, stream: string, page: OrderedPage): Promise<readonly OrderedEntry[]> {
    this.ensureOpen();
    const key = opaqueKey(parseOrderedName(kind), parseOrderedName(stream));
    const entries = this.state.ordered.get(key)?.values() ?? [];
    return selectOrderedPage(entries, parseOrderedPage(page)).map(clone);
  }

  async loadClaim(id: string): Promise<DecisionClaimState | undefined> {
    this.ensureOpen();
    const claimId = RecordIdSchema.parse(id);
    const claim = this.state.claims.get(claimId);
    return claim === undefined ? undefined : clone(this.claimStateSchema.parse(claim));
  }

  async claimFirstWins(decision: Decision): Promise<DecisionClaimState> {
    this.ensureOpen();
    const parsedDecision = this.savedDecisionSchema.parse(decision);
    const claim = parsedDecision.delta.claim;
    if (claim === null) {
      throw new SocialStoreError("unavailable", "claim_first_wins requires a decision claim");
    }
    const existing = this.state.claims.get(claim.id);
    if (existing !== undefined) {
      const saved = existing.state === "pending" ? existing.decision : existing.result.decision;
      if (encoded(saved) !== encoded(parsedDecision)) {
        throw new SocialStoreError(
          "claim_mismatch",
          `claim id was reused with a different decision: ${claim.id}`,
          claim.id,
        );
      }
      return clone(existing);
    }
    const owner = this.state.claimTargets.get(claim.target);
    if (owner !== undefined && owner !== claim.id) {
      throw new SocialStoreError(
        "claim_conflict",
        `decision target is already claimed: ${claim.target}`,
        undefined,
        claim.target,
      );
    }
    const pending: DecisionClaimState = { state: "pending", decision: clone(parsedDecision) };
    this.state.claims.set(claim.id, pending);
    this.state.claimTargets.set(claim.target, claim.id);
    return clone(pending);
  }

  async apply(delta: SocialDelta, mode?: "sync"): Promise<void> {
    this.ensureOpen();
    if (mode === "sync") {
      this.state.snapshot = applySyncDelta(this.state.snapshot, delta, this.deltaSchema, this.snapshotSchema, mode);
      return;
    }
    const next = applyDelta(this.state.snapshot, delta, this.recordSchema, this.deltaSchema);
    this.state.snapshot = this.snapshotSchema.parse(next);
  }

  async applyAndFinalize(
    claimId: string,
    effectReports: readonly EffectReport[],
    prepare?: (delta: SocialDelta, current: SocialSnapshot) => SocialDelta,
  ): Promise<import("../core/contracts.js").SocialServiceResult> {
    this.ensureOpen();
    const id = RecordIdSchema.parse(claimId);
    const reports = effectReports.map((report) => EffectReportSchema.parse(report));
    const current = this.state.claims.get(id);
    if (current === undefined) {
      throw new SocialStoreError("unavailable", `decision claim not found: ${id}`, id);
    }
    if (current.state === "finalized") return clone(current.result);

    const decision = this.savedDecisionSchema.parse(current.decision);
    if (reports.length !== decision.effects.length ||
        reports.some((report, index) =>
          report.type !== "executed" ||
          report.receipt.effectId !== decision.effects[index]?.id
        )) {
      throw new SocialStoreError("unavailable", "effect reports do not match the saved decision");
    }
    const delta = { ...decision.delta, claim: null };
    const next = applyDelta(
      this.state.snapshot,
      prepare ? prepare(delta, this.state.snapshot) : delta,
      this.recordSchema,
      this.deltaSchema,
    );
    const result = {
      decision,
      effectReports: reports,
    };
    const finalized = {
      state: "finalized" as const,
      result: this.serviceResultSchema.parse(result),
    };
    const nextSnapshot = this.snapshotSchema.parse(next);
    const returned = clone(finalized.result);
    this.state.snapshot = nextSnapshot;
    this.state.claims.set(id, finalized);
    return returned;
  }

  async commit(): Promise<void> {
    this.ensureOpen();
    this.commitState(this.state, this.baseVersion);
    this.closed = true;
  }

  async rollback(): Promise<void> {
    this.ensureOpen();
    this.closed = true;
  }
}

/** an isolated, transactional memory implementation for tests and local composition. */
export function createMemorySocialStore(
  initialSnapshot: SocialSnapshot,
  options?: SocialRecordOptions,
  owner: SocialOwner = { kind: "peer", peer: initialSnapshot.localPeer },
): SocialStore {
  const snapshotSchema = socialSnapshotSchema(options);
  const recordSchema = socialRecordSchema(options);
  const deltaSchema = socialDeltaSchema(options);
  const savedDecisionSchema = decisionSchema(options);
  const claimStateSchema = decisionClaimStateSchema(options);
  const serviceResultSchema = socialServiceResultSchema(options);
  const parsed = snapshotSchema.parse(initialSnapshot);
  const trustedOwner = parseSocialOwner(owner);
  socialOwnerKey(trustedOwner);
  if (trustedOwner.kind === "peer" && trustedOwner.peer !== parsed.localPeer) {
    throw new SocialStoreError("unavailable", "peer owner does not match the initial snapshot");
  }
  const state: MemoryState = {
    snapshot: clone(parsed),
    claims: new Map(),
    claimTargets: new Map(),
    opaqueRecords: new Map(),
    ordered: new Map(),
    version: 0,
  };

  return {
    async begin(): Promise<SocialTransaction> {
      const baseVersion = state.version;
      return new MemoryTransaction(
        cloneState(state),
        trustedOwner,
        baseVersion,
        (draft, expectedVersion) => {
          if (state.version !== expectedVersion) {
            throw new SocialStoreError("conflict", "concurrent memory transaction committed");
          }
          state.snapshot = snapshotSchema.parse(draft.snapshot);
          state.claims = new Map([...draft.claims].map(([id, claim]) => [
            id,
            claimStateSchema.parse(claim),
          ]));
          state.claimTargets = new Map(draft.claimTargets);
          state.opaqueRecords = new Map([...draft.opaqueRecords].map(([key, record]) => [
            key,
            clone(record),
          ]));
          state.ordered = draft.ordered;
          state.version++;
        },
        snapshotSchema,
        recordSchema,
        deltaSchema,
        savedDecisionSchema,
        claimStateSchema,
        serviceResultSchema,
      );
    },
  };
}
