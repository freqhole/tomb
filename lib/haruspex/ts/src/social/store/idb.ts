import {
  assertSupportedRecord,
  SocialStoreError,
  socialSnapshotSchema,
  opaqueSocialRecordSchema,
  socialDeltaSchema,
  SocialScopeSchema,
  snapshotForScope,
  decisionClaimStateSchema,
  decisionSchema,
  EffectReportSchema,
  socialServiceResultSchema,
  type SocialSnapshot,
  type SocialStore,
  type SocialTransaction,
  type SocialScope,
  type SocialDelta,
  type Decision,
  type DecisionClaimState,
  type EffectReport,
  type SocialServiceResult,
  type OpaqueSocialRecord,
} from "../core/contracts.js";
import { canonicalJson } from "../../record/canonical.js";
import type { RecordLimits } from "../../record/extra.js";
import type { SocialRecordOptions } from "../core/model.js";
import { RecordIdSchema, UnixMillisSchema, type RecordId } from "../core/primitives.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";
import { SocialRecordKindSchema } from "../core/decision.js";
import { upgradeSocialSnapshotRow } from "./idb-upgrade.js";
import { parseSocialOwner, socialOwnerKey, type SocialOwner } from "../core/owner.js";

const OPAQUE_STORAGE_VERSION = 1;
const OPAQUE_STORAGE_MAX_DEPTH = 512;
const SOCIAL_DATABASE_VERSION = 3;
const OPAQUE_STORAGE_ROW_PREFIX = "\u0000freqhole:social:opaque:v1:";

interface OpaqueStoragePayload {
  readonly version: number;
  readonly records: readonly OpaqueSocialRecord[];
}

interface OpaqueStorageRow {
  readonly localPeer: string;
  readonly ownerKey: string;
  readonly payload: OpaqueStoragePayload;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function opaqueKind(kind: string): string {
  const parsed = SocialRecordKindSchema.parse(kind);
  if (typeof parsed !== "object") {
    throw new SocialStoreError("corrupt_record", `opaque kind is reserved for social records: ${kind}`);
  }
  return parsed.unknown;
}

function parseOpaquePayload(value: unknown, required: boolean): OpaqueSocialRecord[] {
  if (value === undefined && !required) return [];
  if (!isObject(value) || value.version !== OPAQUE_STORAGE_VERSION ||
      !Array.isArray(value.records) ||
      Object.keys(value).sort().join(",") !== "records,version") {
    throw new SocialStoreError("corrupt_record", "invalid private opaque record payload");
  }
  const schema = opaqueSocialRecordSchema({
    maxBytes: Number.MAX_SAFE_INTEGER,
    maxDepth: OPAQUE_STORAGE_MAX_DEPTH,
  });
  const records = value.records.map((record) => schema.parse(record));
  const keys = new Set<string>();
  for (const record of records) {
    if (typeof SocialRecordKindSchema.parse(record.recordKind) !== "object") {
      throw new SocialStoreError(
        "corrupt_record",
        `opaque record kind is reserved for social records: ${record.recordKind}`,
        record.id,
      );
    }
    const key = JSON.stringify([record.recordKind, record.id]);
    if (keys.has(key)) {
      throw new SocialStoreError("corrupt_record", `duplicate opaque record: ${record.id}`, record.id);
    }
    keys.add(key);
  }
  return records;
}

function unpackSnapshotRow(
  value: unknown,
  owner: SocialOwner,
  ownerKey: string,
  snapshotSchema: ReturnType<typeof socialSnapshotSchema>,
): { readonly snapshot: SocialSnapshot; readonly opaqueRecords: OpaqueSocialRecord[] } {
  if (!isObject(value)) {
    throw new SocialStoreError("corrupt_record", "invalid persisted social snapshot row");
  }
  if (owner.kind === "peer") {
    if (value.localPeer !== ownerKey) {
      throw new SocialStoreError("corrupt_record", "persisted peer snapshot owner mismatch");
    }
    const { opaqueRecords: opaquePayload, ...snapshotValue } = value;
    return {
      snapshot: snapshotSchema.parse(snapshotValue),
      opaqueRecords: parseOpaquePayload(opaquePayload, false),
    };
  }
  const keys = Object.keys(value).sort();
  if (value.localPeer !== ownerKey || value.ownerLayout !== 1 ||
      !Object.hasOwn(value, "snapshot") ||
      (keys.join(",") !== "localPeer,ownerLayout,snapshot" &&
        keys.join(",") !== "localPeer,opaqueRecords,ownerLayout,snapshot")) {
    throw new SocialStoreError("corrupt_record", "invalid persisted identity-owned snapshot row");
  }
  return {
    snapshot: snapshotSchema.parse(value.snapshot),
    opaqueRecords: parseOpaquePayload(value.opaqueRecords, false),
  };
}

function opaqueStorageKey(ownerKey: string): string {
  if (ownerKey.startsWith(OPAQUE_STORAGE_ROW_PREFIX)) {
    throw new SocialStoreError("corrupt_record", "owner key collides with reserved opaque storage keys");
  }
  return `${OPAQUE_STORAGE_ROW_PREFIX}${ownerKey}`;
}

function packOpaqueStorageRow(
  records: readonly OpaqueSocialRecord[],
  ownerKey: string,
): OpaqueStorageRow {
  return {
    localPeer: opaqueStorageKey(ownerKey),
    ownerKey,
    payload: {
      version: OPAQUE_STORAGE_VERSION,
      records: [...records].sort((left, right) =>
        left.recordKind.localeCompare(right.recordKind) || left.id.localeCompare(right.id)
      ),
    },
  };
}

function unpackOpaqueStorageRow(value: unknown, ownerKey: string): OpaqueSocialRecord[] {
  if (value === undefined) return [];
  if (!isObject(value) ||
      value.localPeer !== opaqueStorageKey(ownerKey) ||
      value.ownerKey !== ownerKey ||
      Object.keys(value).sort().join(",") !== "localPeer,ownerKey,payload") {
    throw new SocialStoreError("corrupt_record", "invalid owner-bound opaque record row");
  }
  return parseOpaquePayload(value.payload, true);
}

function mergeOpaqueRecords(
  legacyRecords: readonly OpaqueSocialRecord[],
  storageRecords: readonly OpaqueSocialRecord[],
): OpaqueSocialRecord[] {
  const records = opaqueMap(legacyRecords);
  for (const record of storageRecords) {
    const key = JSON.stringify([record.recordKind, record.id]);
    const existing = records.get(key);
    if (existing !== undefined && stable(existing) !== stable(record)) {
      throw new SocialStoreError(
        "corrupt_record",
        `conflicting opaque record copies: ${record.id}`,
        record.id,
      );
    }
    records.set(key, clone(record));
  }
  return [...records.values()];
}

function packSnapshotRow(
  snapshot: SocialSnapshot,
  owner: SocialOwner,
  ownerKey: string,
): Record<string, unknown> {
  if (owner.kind === "peer") {
    return { ...clone(snapshot) };
  }
  return {
    localPeer: ownerKey,
    ownerLayout: 1,
    snapshot: clone(snapshot),
  };
}

function checkedMetaVersion(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new SocialStoreError("corrupt_record", "invalid IndexedDB social meta version");
  }
  return value;
}

function socialMetaVersion(value: unknown, ownerKey: string): number {
  if (value === undefined) return 0;
  if (!isObject(value) || value.localPeer !== ownerKey ||
      Object.keys(value).sort().join(",") !== "localPeer,version") {
    throw new SocialStoreError("corrupt_record", "invalid IndexedDB social meta row");
  }
  return checkedMetaVersion(value.version);
}

function nextMetaVersion(value: number): number {
  if (value === Number.MAX_SAFE_INTEGER) {
    throw new SocialStoreError("corrupt_record", "IndexedDB social meta version overflow");
  }
  return value + 1;
}

function opaqueMap(records: readonly OpaqueSocialRecord[]): Map<string, OpaqueSocialRecord> {
  return new Map(records.map((record) => [
    JSON.stringify([record.recordKind, record.id]),
    clone(record),
  ]));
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

function checkedUpsert<T extends { readonly rev: number; readonly v: number }>(
  rows: readonly T[],
  record: T,
  id: (value: T) => string,
): T[] {
  const recordId = id(record);
  assertSupportedRecord({ id: recordId, v: record.v });
  const existing = rows.find((row) => id(row) === recordId);
  if (existing !== undefined) {
    assertSupportedRecord({ id: recordId, v: existing.v });
    if (JSON.stringify(existing) === JSON.stringify(record)) return [...rows];
    if (record.rev <= existing.rev) {
      throw new SocialStoreError("conflict", `record revision did not advance: ${recordId}`);
    }
  }
  return existing === undefined
    ? [...rows, record]
    : rows.map((row) => id(row) === recordId ? record : row);
}

function tombstone<T extends { readonly id: string; readonly rev: number; readonly v: number }>(
  rows: readonly T[],
  operation: Extract<SocialDelta["operations"][number], { readonly op: "tombstone" }>,
): T[] {
  const record = rows.find((row) => row.id === operation.id);
  if (record === undefined || record.rev !== operation.expected_rev) {
    throw new SocialStoreError("conflict", `record revision changed: ${operation.id}`, operation.id);
  }
  assertSupportedRecord(record);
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

function applyDelta(
  snapshot: SocialSnapshot,
  delta: SocialDelta,
  deltaSchema: ReturnType<typeof socialDeltaSchema>,
  snapshotSchema: ReturnType<typeof socialSnapshotSchema>,
): SocialSnapshot {
  const parsed = deltaSchema.parse(delta);
  if (parsed.claim !== null) {
    throw new SocialStoreError("unavailable", "apply does not accept a claimed decision");
  }
  let draft = clone(snapshot);
  for (const operation of parsed.operations) {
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
      case "friend_edge": draft = { ...draft, edges: tombstone(draft.edges, operation) }; break;
      case "social_policy": draft = { ...draft, policy: tombstone([draft.policy], operation)[0] }; break;
      default: throw new SocialStoreError("corrupt_record", `unsupported tombstone record kind: ${kind}`);
    }
  }
  const rateWindows = parsed.rateWindows.reduce<SocialSnapshot["rateWindows"]>((windows, window) => {
    const existing = windows.find((candidate) => candidate.peer === window.peer);
    return existing === undefined
      ? [...windows, clone(window)]
      : windows.map((candidate) => candidate.peer === window.peer ? clone(window) : candidate);
  }, draft.rateWindows);
  draft = { ...draft, rateWindows };
  return snapshotSchema.parse(draft);
}

/** isolated IndexedDB-backed social snapshot adapter. */
export function createIndexedDbSocialStore(
  databaseName: string,
  initialSnapshot: SocialSnapshot,
  options?: SocialRecordOptions,
  owner: SocialOwner = { kind: "peer", peer: initialSnapshot.localPeer },
): SocialStore {
  const snapshotSchema = socialSnapshotSchema(options);
  const deltaSchema = socialDeltaSchema(options);
  const savedDecisionSchema = decisionSchema(options);
  const claimStateSchema = decisionClaimStateSchema(options);
  const serviceResultSchema = socialServiceResultSchema(options);
  const initial = snapshotSchema.parse(initialSnapshot);
  const trustedOwner = parseSocialOwner(owner);
  const ownerKey = socialOwnerKey(trustedOwner);
  if (trustedOwner.kind === "peer" && trustedOwner.peer !== initial.localPeer) {
    throw new SocialStoreError("unavailable", "peer owner does not match the initial snapshot");
  }

  async function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(databaseName, SOCIAL_DATABASE_VERSION);
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      req.onupgradeneeded = (event) => {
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
        // version 3 replaced the friend edge's group name with tags.
        if (event.oldVersion > 0 && event.oldVersion < 3 && req.transaction !== null) {
          const rows = req.transaction.objectStore("social_snapshot").openCursor();
          rows.onsuccess = () => {
            const cursor = rows.result;
            if (cursor === null) return;
            cursor.update(upgradeSocialSnapshotRow(cursor.value));
            cursor.continue();
          };
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => fail(req.error ?? new Error("failed to open social database"));
    });
  }

  async function loadSnapshot(
    db: IDBDatabase,
  ): Promise<{
    readonly snapshot: SocialSnapshot;
    readonly opaqueRecords: OpaqueSocialRecord[];
    readonly version: number;
  }> {
    const tx = db.transaction(["social_snapshot", "social_meta"], "readonly");
    const snapshotStore = tx.objectStore("social_snapshot");
    const snapshotRequest = request(snapshotStore.get(ownerKey));
    const opaqueRequest = request(snapshotStore.get(opaqueStorageKey(ownerKey)));
    const metaRequest = request(tx.objectStore("social_meta").get(ownerKey)) as
      | { readonly localPeer: string; readonly version: number }
      | undefined
      | Promise<{ readonly localPeer: string; readonly version: number } | undefined>;
    const [value, opaqueValue, meta] = await Promise.all([
      snapshotRequest,
      opaqueRequest,
      metaRequest,
    ]);
    await transactionComplete(tx);
    const unpacked = value === undefined
      ? { snapshot: clone(initial), opaqueRecords: [] }
      : unpackSnapshotRow(value, trustedOwner, ownerKey, snapshotSchema);
    return {
      snapshot: unpacked.snapshot,
      opaqueRecords: mergeOpaqueRecords(
        unpacked.opaqueRecords,
        unpackOpaqueStorageRow(opaqueValue, ownerKey),
      ),
      version: socialMetaVersion(meta, ownerKey),
    };
  }

  return {
    async begin(): Promise<SocialTransaction> {
      const db = await open();
      const {
        snapshot: base,
        opaqueRecords: baseOpaqueRecords,
        version: baseVersion,
      } = await loadSnapshot(db);
      let draft = clone(base);
      const opaqueRecords = opaqueMap(baseOpaqueRecords);
      let opaqueDirty = false;
      let closed = false;

      const ensureOpen = () => {
        if (closed) throw new SocialStoreError("unavailable", "transaction is already closed");
      };

      return {
        async load(scope: SocialScope): Promise<SocialSnapshot> {
          ensureOpen();
          const parsedScope = SocialScopeSchema.parse(scope);
          if (trustedOwner.kind === "peer" && parsedScope.localPeer !== trustedOwner.peer) {
            throw new SocialStoreError("unavailable", "scope local peer does not match this store");
          }
          if (trustedOwner.kind !== "peer" && parsedScope.localPeer !== draft.localPeer) {
            draft = { ...draft, localPeer: parsedScope.localPeer };
          }
          return snapshotForScope(draft, parsedScope, snapshotSchema);
        },
        async loadOpaque(
          kind: string,
          id: RecordId,
          limits: RecordLimits,
        ): Promise<OpaqueSocialRecord | null> {
          ensureOpen();
          const recordKind = opaqueKind(kind);
          const recordId = RecordIdSchema.parse(id);
          const key = JSON.stringify([recordKind, recordId]);
          const existing = opaqueRecords.get(key);
          if (existing === undefined) return null;
          const parsed = opaqueSocialRecordSchema(limits).parse(existing);
          if (parsed.recordKind !== recordKind || parsed.id !== recordId) {
            throw new SocialStoreError("corrupt_record", `opaque record key mismatch: ${recordId}`, recordId);
          }
          return clone(parsed);
        },
        async listOpaque(
          kind: string,
          limits: RecordLimits,
        ): Promise<readonly OpaqueSocialRecord[]> {
          ensureOpen();
          const recordKind = opaqueKind(kind);
          const schema = opaqueSocialRecordSchema(limits);
          return [...opaqueRecords.values()]
            .filter((record) => record.recordKind === recordKind)
            .sort((left, right) => left.id.localeCompare(right.id))
            .map((record) => {
              const parsed = schema.parse(record);
              if (parsed.recordKind !== recordKind) {
                throw new SocialStoreError(
                  "corrupt_record",
                  `opaque record kind mismatch: ${record.id}`,
                  record.id,
                );
              }
              return clone(parsed);
            });
        },
        async compareExchangeOpaque(
          kind: string,
          id: RecordId,
          expectedRevision: number | null,
          next: OpaqueSocialRecord,
          limits: RecordLimits,
        ): Promise<void> {
          ensureOpen();
          const recordKind = opaqueKind(kind);
          const recordId = RecordIdSchema.parse(id);
          const parsed = opaqueSocialRecordSchema(limits).parse(next);
          if (parsed.recordKind !== recordKind || parsed.id !== recordId) {
            throw new SocialStoreError("corrupt_record", `opaque record key mismatch: ${recordId}`, recordId);
          }
          const key = JSON.stringify([recordKind, recordId]);
          const existing = opaqueRecords.get(key);
          if (expectedRevision === null) {
            if (existing !== undefined) {
              throw new SocialStoreError(
                "conflict",
                `opaque record already exists: ${recordId}`,
                recordId,
              );
            }
          } else {
            const expected = UnixMillisSchema.parse(expectedRevision);
            if (expected === Number.MAX_SAFE_INTEGER) {
              throw new SocialStoreError(
                "corrupt_record",
                `opaque record revision overflow: ${recordId}`,
                recordId,
              );
            }
            if (existing === undefined || existing.revision !== expected ||
                parsed.revision !== expected + 1) {
              throw new SocialStoreError(
                "conflict",
                `opaque record revision changed: ${recordId}`,
                recordId,
              );
            }
          }
          opaqueRecords.set(key, clone(parsed));
          opaqueDirty = true;
        },
        async loadClaim(id: string): Promise<DecisionClaimState | undefined> {
          ensureOpen();
          const tx = db.transaction("social_claims", "readonly");
          const value = await request(tx.objectStore("social_claims").get(
            claimStorageKey(ownerKey, RecordIdSchema.parse(id)),
          ));
          await transactionComplete(tx);
          return value === undefined
            ? undefined
            : claimStateSchema.parse((value as { state: unknown }).state);
        },
        async claimFirstWins(decision: Decision): Promise<DecisionClaimState> {
          ensureOpen();
          const parsed = savedDecisionSchema.parse(decision);
          const claim = parsed.delta.claim;
          if (claim === null) {
            throw new SocialStoreError("unavailable", "claim_first_wins requires a decision claim");
          }
          const claimKey = claimStorageKey(ownerKey, claim.id);
          const targetKey = claimTargetStorageKey(ownerKey, claim.target);
          const tx = db.transaction(["social_claims", "social_claim_targets"], "readwrite");
          const claims = tx.objectStore("social_claims");
          const targets = tx.objectStore("social_claim_targets");
          const existing = await request(claims.get(claimKey)) as
            | { readonly state: unknown }
            | undefined;
          if (existing !== undefined) {
            const state = claimStateSchema.parse(existing.state);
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
          draft = applyDelta(draft, delta, deltaSchema, snapshotSchema);
        },
        async applyAndFinalize(
          claimId: string,
          effectReports: readonly EffectReport[],
        ): Promise<SocialServiceResult> {
          ensureOpen();
          if (opaqueDirty) {
            throw new SocialStoreError(
              "unavailable",
              "effect finalization cannot discard pending opaque record mutations",
            );
          }
          const id = RecordIdSchema.parse(claimId);
          const claimKey = claimStorageKey(ownerKey, id);
          const reports = effectReports.map((report) => EffectReportSchema.parse(report));
          const tx = db.transaction(
            ["social_snapshot", "social_meta", "social_claims"],
            "readwrite",
          );
          const snapshotStore = tx.objectStore("social_snapshot");
          const snapshotRequest = request(snapshotStore.get(ownerKey));
          const opaqueRequest = request(snapshotStore.get(opaqueStorageKey(ownerKey)));
          const metaRequest = request(tx.objectStore("social_meta").get(ownerKey)) as
            Promise<{ readonly localPeer: string; readonly version: number } | undefined>;
          const claimRequest = request(tx.objectStore("social_claims").get(claimKey)) as
            Promise<{ readonly state: unknown } | undefined>;
          const [currentSnapshot, opaqueValue, currentMeta, claimRow] = await Promise.all([
            snapshotRequest,
            opaqueRequest,
            metaRequest,
            claimRequest,
          ]);
          if (socialMetaVersion(currentMeta, ownerKey) !== baseVersion) {
            tx.abort();
            throw new SocialStoreError("conflict", "concurrent IndexedDB social transaction committed");
          }
          if (claimRow === undefined) {
            tx.abort();
            throw new SocialStoreError("unavailable", `decision claim not found: ${id}`, id);
          }
          const claimState = claimStateSchema.parse(claimRow.state);
          if (claimState.state === "finalized") {
            await transactionComplete(tx);
            return claimState.result;
          }
          const decision = savedDecisionSchema.parse(claimState.decision);
          if (reports.length !== decision.effects.length ||
              reports.some((report, index) =>
                report.receipt.effectId !== decision.effects[index]?.id
              )) {
            tx.abort();
            throw new SocialStoreError("unavailable", "effect reports do not match the saved decision");
          }
          const unpacked = currentSnapshot === undefined
            ? { snapshot: clone(initial), opaqueRecords: [] as OpaqueSocialRecord[] }
            : unpackSnapshotRow(currentSnapshot, trustedOwner, ownerKey, snapshotSchema);
          const currentOpaqueRecords = mergeOpaqueRecords(
            unpacked.opaqueRecords,
            unpackOpaqueStorageRow(opaqueValue, ownerKey),
          );
          const current = unpacked.snapshot;
          const next = applyDelta(
            current,
            { ...decision.delta, claim: null },
            deltaSchema,
            snapshotSchema,
          );
          const result = serviceResultSchema.parse({
            decision,
            effectReports: reports,
          });
          const nextVersion = nextMetaVersion(baseVersion);
          snapshotStore.put(packSnapshotRow(next, trustedOwner, ownerKey));
          snapshotStore.put(packOpaqueStorageRow(currentOpaqueRecords, ownerKey));
          tx.objectStore("social_meta").put({
            localPeer: ownerKey,
            version: nextVersion,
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
          const snapshotStore = tx.objectStore("social_snapshot");
          const currentMeta = await request(
            tx.objectStore("social_meta").get(ownerKey),
          ) as { readonly localPeer: string; readonly version: number } | undefined;
          if (socialMetaVersion(currentMeta, ownerKey) !== baseVersion) {
            tx.abort();
            throw new SocialStoreError("conflict", "concurrent IndexedDB social transaction committed");
          }
          const nextVersion = nextMetaVersion(baseVersion);
          snapshotStore.put(packSnapshotRow(draft, trustedOwner, ownerKey));
          snapshotStore.put(packOpaqueStorageRow([...opaqueRecords.values()], ownerKey));
          tx.objectStore("social_meta").put({
            localPeer: ownerKey,
            version: nextVersion,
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
