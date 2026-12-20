import { canonicalJson } from "../record/canonical.js";
import {
  decisionClaimStateSchema,
  decisionSchema,
  EffectReportSchema,
  socialDeltaSchema,
  socialRecordSchema,
  socialServiceResultSchema,
  socialSnapshotSchema,
  SocialScopeSchema,
  SocialStoreError,
  type Decision,
  type DecisionClaimState,
  type DeltaOperation,
  type EffectReport,
  type SocialDelta,
  type SocialRecord,
  type SocialScope,
  type SocialSnapshot,
  type SocialStore,
  type SocialTransaction,
} from "./contracts.js";
import type { SocialRecordOptions } from "./model.js";
import { RecordIdSchema } from "./primitives.js";

interface MemoryState {
  snapshot: SocialSnapshot;
  claims: Map<string, DecisionClaimState>;
  claimTargets: Map<string, string>;
  version: number;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function encoded(value: unknown): string {
  return new TextDecoder().decode(canonicalJson(value));
}

function checkedUpsert<T extends { readonly id: string; readonly rev: number }>(
  existing: T | undefined,
  record: T,
): T {
  if (existing !== undefined) {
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

function upsert<T extends { readonly id: string; readonly rev: number }>(rows: readonly T[], record: T): T[] {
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

function tombstone<T extends { readonly id: string; readonly rev: number }>(
  rows: readonly T[],
  operation: TombstoneOperation,
): T[] {
  const record = rows.find((row) => row.id === operation.id);
  if (!record || record.rev !== operation.expected_rev) {
    throw new SocialStoreError("conflict", `record revision changed: ${operation.id}`, operation.id);
  }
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

function filteredSnapshot(
  snapshot: SocialSnapshot,
  scope: SocialScope,
  snapshotSchema: ReturnType<typeof socialSnapshotSchema>,
): SocialSnapshot {
  const recordKinds = scope.recordKinds.map((kind) =>
    typeof kind === "string" ? kind : kind.unknown
  );
  const includes = (kind: string) => recordKinds.includes(kind);
  const peers = new Set<string>(scope.peers);
  const includesPeer = (peer: string | null | undefined) =>
    peer !== null && peer !== undefined && peers.has(peer);
  const groups = new Set(scope.groupIds);
  const memberships = snapshot.groupMemberships === null
    ? null
    : {
        ...clone(snapshot.groupMemberships),
        completeFor: snapshot.groupMemberships.completeFor.filter((group) => groups.has(group)),
        memberships: snapshot.groupMemberships.memberships.filter((item) =>
          groups.has(item.groupId) && includesPeer(item.peer)
        ),
      };

  return snapshotSchema.parse({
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
    appGrants: includes("app_grant") ? (snapshot.appGrants ?? []) : [],
    groupMemberships: memberships,
  });
}

function cloneState(state: MemoryState): MemoryState {
  return {
    snapshot: clone(state.snapshot),
    claims: new Map([...state.claims].map(([id, claim]) => [id, clone(claim)])),
    claimTargets: new Map(state.claimTargets),
    version: state.version,
  };
}

class MemoryTransaction implements SocialTransaction {
  private closed = false;

  constructor(
    private readonly state: MemoryState,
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

  async load(scope: SocialScope): Promise<SocialSnapshot> {
    this.ensureOpen();
    const parsedScope = SocialScopeSchema.parse(scope);
    if (parsedScope.localPeer !== this.state.snapshot.localPeer) {
      throw new SocialStoreError("unavailable", "scope local peer does not match this store");
    }
    return filteredSnapshot(this.state.snapshot, parsedScope, this.snapshotSchema);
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

  async apply(delta: SocialDelta): Promise<void> {
    this.ensureOpen();
    const next = applyDelta(this.state.snapshot, delta, this.recordSchema, this.deltaSchema);
    this.state.snapshot = this.snapshotSchema.parse(next);
  }

  async applyAndFinalize(
    claimId: string,
    effectReports: readonly EffectReport[],
  ): Promise<import("./contracts.js").SocialServiceResult> {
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
    const next = applyDelta(
      this.state.snapshot,
      { ...decision.delta, claim: null },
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
): SocialStore {
  const snapshotSchema = socialSnapshotSchema(options);
  const recordSchema = socialRecordSchema(options);
  const deltaSchema = socialDeltaSchema(options);
  const savedDecisionSchema = decisionSchema(options);
  const claimStateSchema = decisionClaimStateSchema(options);
  const serviceResultSchema = socialServiceResultSchema(options);
  const parsed = snapshotSchema.parse(initialSnapshot);
  const state: MemoryState = {
    snapshot: clone(parsed),
    claims: new Map(),
    claimTargets: new Map(),
    version: 0,
  };

  return {
    async begin(): Promise<SocialTransaction> {
      const baseVersion = state.version;
      return new MemoryTransaction(
        cloneState(state),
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
