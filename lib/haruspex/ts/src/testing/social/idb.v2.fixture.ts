// the v2 adapter runtime is frozen from 528f103a2ce5e169712058bdad554e2ce92a5490; remove it when v2 support is retired.
import {
  SocialStoreError,
  socialSnapshotSchema,
  decisionClaimStateSchema,
  decisionSchema,
  EffectReportSchema,
  socialServiceResultSchema,
  type SocialSnapshot,
  type SocialTransaction,
  type SocialScope,
  type SocialDelta,
  type Decision,
  type DecisionClaimState,
  type EffectReport,
  type SocialServiceResult,
} from "../../social/core/contracts.js";
import { canonicalJson } from "../../record/canonical.js";
import { RecordIdSchema } from "../../social/core/primitives.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";

type PreviousReleaseSocialTransaction = Omit<
  SocialTransaction,
  "loadOpaque" | "listOpaque" | "compareExchangeOpaque" | "putOrdered" | "replaceOrdered" | "pageOrdered"
>;

interface PreviousReleaseSocialStore {
  begin(): Promise<PreviousReleaseSocialTransaction>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function request<T>(value: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result);
    value.onerror = () => reject(value.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionComplete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

function checkedUpsert<T extends { readonly rev: number }>(
  rows: readonly T[],
  record: T,
  id: (value: T) => string,
): T[] {
  const recordId = id(record);
  const existing = rows.find((row) => id(row) === recordId);
  if (existing !== undefined) {
    if (JSON.stringify(existing) === JSON.stringify(record)) return [...rows];
    if (record.rev <= existing.rev) {
      throw new SocialStoreError("conflict", `record revision did not advance: ${recordId}`);
    }
  }
  return existing === undefined
    ? [...rows, record]
    : rows.map((row) => id(row) === recordId ? record : row);
}

function tombstone<T extends { readonly id: string; readonly rev: number }>(
  rows: readonly T[],
  operation: Extract<SocialDelta["operations"][number], { readonly op: "tombstone" }>,
): T[] {
  const record = rows.find((row) => row.id === operation.id);
  if (record === undefined || record.rev !== operation.expected_rev) {
    throw new SocialStoreError("conflict", `record revision changed: ${operation.id}`, operation.id);
  }
  if (record.rev === Number.MAX_SAFE_INTEGER) {
    throw new SocialStoreError("corrupt_record", `record revision would overflow: ${operation.id}`, operation.id);
  }
  return rows.map((row) => row.id === operation.id
    ? { ...row, rev: row.rev + 1, updated_at: operation.deleted_at, deleted_at: operation.deleted_at }
    : row);
}

function stable(value: unknown): string {
  return new TextDecoder().decode(canonicalJson(value));
}

function claimStorageKey(localPeer: string, id: string): string {
  return JSON.stringify([localPeer, id]);
}

function claimTargetStorageKey(localPeer: string, target: string): string {
  return JSON.stringify([localPeer, target]);
}

function applyDelta(snapshot: SocialSnapshot, delta: SocialDelta): SocialSnapshot {
  let draft = clone(snapshot);
  for (const operation of delta.operations) {
    if (operation.op === "upsert") {
      const { record } = operation;
      switch (record.kind) {
        case "social_policy":
          draft = { ...draft, policy: checkedUpsert([draft.policy], record.record, (value) => value.id)[0] };
          break;
        case "pending_request":
          draft = { ...draft, pendingRequests: checkedUpsert(draft.pendingRequests, record.record, (value) => value.id) };
          break;
        case "outbound_request":
          draft = { ...draft, outboundRequests: checkedUpsert(draft.outboundRequests, record.record, (value) => value.id) };
          break;
        case "relay_queue_item":
          draft = { ...draft, relayItems: checkedUpsert(draft.relayItems, record.record, (value) => value.id) };
          break;
        case "app_grant":
          draft = { ...draft, appGrants: checkedUpsert(draft.appGrants ?? [], record.record, (value) => value.id) };
          break;
        case "relayed_request":
          draft = { ...draft, relayedRequests: checkedUpsert(draft.relayedRequests, record.record, (value) => value.id) };
          break;
        case "relayed_outcome":
          draft = { ...draft, relayedOutcomes: checkedUpsert(draft.relayedOutcomes, record.record, (value) => value.id) };
          break;
        case "friend_edge":
          draft = {
            ...draft,
            edges: checkedUpsert<FriendEdgeRecord>(
              draft.edges,
              record.record as typeof draft.edges[number],
              (edge) => typeof edge.record_id === "string" ? edge.record_id : edge.id,
            ),
          };
          break;
        case "unknown":
          throw new SocialStoreError("corrupt_record", `unsupported unknown record kind: ${record.recordKind}`);
      }
      continue;
    }

    const kind = typeof operation.record_kind === "string"
      ? operation.record_kind
      : operation.record_kind.unknown;
    switch (kind) {
      case "pending_request": draft = { ...draft, pendingRequests: tombstone(draft.pendingRequests, operation) }; break;
      case "outbound_request": draft = { ...draft, outboundRequests: tombstone(draft.outboundRequests, operation) }; break;
      case "relay_queue_item": draft = { ...draft, relayItems: tombstone(draft.relayItems, operation) }; break;
      case "app_grant": draft = { ...draft, appGrants: tombstone(draft.appGrants ?? [], operation) }; break;
      case "relayed_request": draft = { ...draft, relayedRequests: tombstone(draft.relayedRequests, operation) }; break;
      case "relayed_outcome": draft = { ...draft, relayedOutcomes: tombstone(draft.relayedOutcomes, operation) }; break;
      case "friend_edge": throw new SocialStoreError("corrupt_record", "friend edge tombstones are not owned by the social adapter");
      case "social_policy": draft = { ...draft, policy: tombstone([draft.policy], operation)[0] }; break;
      default: throw new SocialStoreError("corrupt_record", `unsupported tombstone record kind: ${kind}`);
    }
  }
  const rateWindows = delta.rateWindows.reduce<SocialSnapshot["rateWindows"]>((windows, window) => {
    const existing = windows.find((candidate) => candidate.peer === window.peer);
    return existing === undefined
      ? [...windows, clone(window)]
      : windows.map((candidate) => candidate.peer === window.peer ? clone(window) : candidate);
  }, draft.rateWindows);
  draft = { ...draft, rateWindows };
  return socialSnapshotSchema().parse(draft);
}

/** isolated IndexedDB-backed social snapshot adapter. */
export function createIndexedDbSocialStore(
  databaseName: string,
  initialSnapshot: SocialSnapshot,
): PreviousReleaseSocialStore {
  const snapshotSchema = socialSnapshotSchema();
  const initial = snapshotSchema.parse(initialSnapshot);

  async function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      // the frozen runtime opens the current database version for the compatibility test.
      const req = indexedDB.open(databaseName, 5);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("social_snapshot")) {
          db.createObjectStore("social_snapshot", { keyPath: "localPeer" });
        }
        if (!db.objectStoreNames.contains("social_claims")) {
          db.createObjectStore("social_claims", { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains("social_meta")) {
          db.createObjectStore("social_meta", { keyPath: "localPeer" });
        }
        if (!db.objectStoreNames.contains("social_claim_targets")) {
          db.createObjectStore("social_claim_targets", { keyPath: "target" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("failed to open social database"));
    });
  }

  async function loadSnapshot(
    db: IDBDatabase,
  ): Promise<{ readonly snapshot: SocialSnapshot; readonly version: number }> {
    const tx = db.transaction(["social_snapshot", "social_meta"], "readonly");
    const snapshotRequest = request(tx.objectStore("social_snapshot").get(initial.localPeer));
    const metaRequest = request(tx.objectStore("social_meta").get(initial.localPeer)) as
      | { readonly localPeer: string; readonly version: number }
      | undefined
      | Promise<{ readonly localPeer: string; readonly version: number } | undefined>;
    const [value, meta] = await Promise.all([snapshotRequest, metaRequest]);
    await transactionComplete(tx);
    return {
      snapshot: value === undefined ? clone(initial) : snapshotSchema.parse(value),
      version: meta?.version ?? 0,
    };
  }

  return {
    async begin(): Promise<PreviousReleaseSocialTransaction> {
      const db = await open();
      const { snapshot: base, version: baseVersion } = await loadSnapshot(db);
      let draft = clone(base);
      let closed = false;

      const ensureOpen = () => {
        if (closed) throw new SocialStoreError("unavailable", "transaction is already closed");
      };

      return {
        async load(scope: SocialScope): Promise<SocialSnapshot> {
          ensureOpen();
          if (scope.localPeer !== draft.localPeer) {
            throw new SocialStoreError("unavailable", "scope local peer does not match this store");
          }
          return snapshotSchema.parse(clone(draft));
        },
        async loadClaim(id: string): Promise<DecisionClaimState | undefined> {
          ensureOpen();
          const tx = db.transaction("social_claims", "readonly");
          const value = await request(tx.objectStore("social_claims").get(
            claimStorageKey(initial.localPeer, RecordIdSchema.parse(id)),
          ));
          await transactionComplete(tx);
          return value === undefined
            ? undefined
            : decisionClaimStateSchema().parse((value as { state: unknown }).state);
        },
        async claimFirstWins(decision: Decision): Promise<DecisionClaimState> {
          ensureOpen();
          const parsed = decisionSchema().parse(decision);
          const claim = parsed.delta.claim;
          if (claim === null) {
            throw new SocialStoreError("unavailable", "claim_first_wins requires a decision claim");
          }
          const claimKey = claimStorageKey(initial.localPeer, claim.id);
          const targetKey = claimTargetStorageKey(initial.localPeer, claim.target);
          const tx = db.transaction(["social_claims", "social_claim_targets"], "readwrite");
          const claims = tx.objectStore("social_claims");
          const targets = tx.objectStore("social_claim_targets");
          const existing = await request(claims.get(claimKey)) as
            | { readonly state: unknown }
            | undefined;
          if (existing !== undefined) {
            const state = decisionClaimStateSchema().parse(existing.state);
            const saved = state.state === "pending" ? state.decision : state.result.decision;
            if (stable(saved) !== stable(parsed)) {
              tx.abort();
              throw new SocialStoreError("claim_mismatch", `claim id was reused: ${claim.id}`, claim.id);
            }
            await transactionComplete(tx);
            return state;
          }
          const owner = await request(targets.get(targetKey)) as
            | { readonly target: string; readonly claimId: string }
            | undefined;
          if (owner !== undefined && owner.claimId !== claim.id) {
            tx.abort();
            throw new SocialStoreError("claim_conflict", `decision target is already claimed: ${claim.target}`, undefined, claim.target);
          }
          const state: DecisionClaimState = { state: "pending", decision: parsed };
          claims.put({ id: claimKey, state });
          targets.put({ target: targetKey, claimId: claim.id });
          await transactionComplete(tx);
          return state;
        },
        async apply(delta: SocialDelta): Promise<void> {
          ensureOpen();
          if (delta.claim !== null) {
            throw new SocialStoreError("unavailable", "apply does not accept a claimed decision");
          }
          draft = applyDelta(draft, delta);
        },
        async applyAndFinalize(
          claimId: string,
          effectReports: readonly EffectReport[],
        ): Promise<SocialServiceResult> {
          ensureOpen();
          const id = RecordIdSchema.parse(claimId);
          const claimKey = claimStorageKey(initial.localPeer, id);
          const reports = effectReports.map((report) => EffectReportSchema.parse(report));
          const tx = db.transaction(
            ["social_snapshot", "social_meta", "social_claims"],
            "readwrite",
          );
          const snapshotRequest = request(tx.objectStore("social_snapshot").get(initial.localPeer));
          const metaRequest = request(tx.objectStore("social_meta").get(initial.localPeer)) as
            Promise<{ readonly localPeer: string; readonly version: number } | undefined>;
          const claimRequest = request(tx.objectStore("social_claims").get(claimKey)) as
            Promise<{ readonly state: unknown } | undefined>;
          const [currentSnapshot, currentMeta, claimRow] = await Promise.all([
            snapshotRequest,
            metaRequest,
            claimRequest,
          ]);
          if ((currentMeta?.version ?? 0) !== baseVersion) {
            tx.abort();
            throw new SocialStoreError("conflict", "concurrent IndexedDB social transaction committed");
          }
          if (claimRow === undefined) {
            tx.abort();
            throw new SocialStoreError("unavailable", `decision claim not found: ${id}`, id);
          }
          const claimState = decisionClaimStateSchema().parse(claimRow.state);
          if (claimState.state === "finalized") {
            await transactionComplete(tx);
            return claimState.result;
          }
          const decision = decisionSchema().parse(claimState.decision);
          if (reports.length !== decision.effects.length ||
              reports.some((report, index) =>
                report.receipt.effectId !== decision.effects[index]?.id
              )) {
            tx.abort();
            throw new SocialStoreError("unavailable", "effect reports do not match the saved decision");
          }
          const current = currentSnapshot === undefined
            ? clone(initial)
            : snapshotSchema.parse(currentSnapshot);
          const next = applyDelta(current, { ...decision.delta, claim: null });
          const result = socialServiceResultSchema().parse({
            decision,
            effectReports: reports,
          });
          tx.objectStore("social_snapshot").put(clone(next));
          tx.objectStore("social_meta").put({
            localPeer: initial.localPeer,
            version: baseVersion + 1,
          });
          tx.objectStore("social_claims").put({
            id: claimKey,
            state: { state: "finalized", result },
          });
          await transactionComplete(tx);
          draft = next;
          closed = true;
          db.close();
          return result;
        },
        async commit(): Promise<void> {
          ensureOpen();
          const tx = db.transaction(["social_snapshot", "social_meta"], "readwrite");
          const currentMeta = await request(
            tx.objectStore("social_meta").get(initial.localPeer),
          ) as { readonly localPeer: string; readonly version: number } | undefined;
          if ((currentMeta?.version ?? 0) !== baseVersion) {
            tx.abort();
            throw new SocialStoreError("conflict", "concurrent IndexedDB social transaction committed");
          }
          tx.objectStore("social_snapshot").put(clone(draft));
          tx.objectStore("social_meta").put({
            localPeer: initial.localPeer,
            version: baseVersion + 1,
          });
          await transactionComplete(tx);
          closed = true;
          db.close();
        },
        async rollback(): Promise<void> {
          ensureOpen();
          closed = true;
          db.close();
        },
      };
    },
  };
}
