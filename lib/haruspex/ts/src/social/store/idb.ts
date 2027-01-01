import {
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
import type { RecordLimits } from "../../record/extra.js";
import type { SocialRecordOptions } from "../core/model.js";
import { RecordIdSchema, UnixMillisSchema, type RecordId } from "../core/primitives.js";
import { ORDERED_ID_INDEX, ORDERED_STORE, openSocialDatabase } from "./idb-upgrade.js";
import {
  parseOrderedEntry,
  parseOrderedName,
  parseOrderedPage,
  selectOrderedPage,
  type OrderedEntry,
  type OrderedPage,
} from "../core/ordered.js";

function storedEntry(row: unknown): unknown {
  if (typeof row !== "object" || row === null) return row;
  const { id, at, value } = row as Record<string, unknown>;
  return { id, at, value };
}
import { applyDelta } from "./apply.js";
import {
  claimStorageKey,
  claimTargetStorageKey,
  clone,
  mergeOpaqueRecords,
  nextMetaVersion,
  opaqueKind,
  opaqueMap,
  opaqueStorageKey,
  packOpaqueStorageRow,
  packSnapshotRow,
  socialMetaVersion,
  stable,
  unpackOpaqueStorageRow,
  unpackSnapshotRow,
} from "./rows.js";
import { parseSocialOwner, socialOwnerKey, type SocialOwner } from "../core/owner.js";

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

function orderedRows(store: IDBObjectStore, query: IDBKeyRange, count: number, direction: "next" | "prev"): Promise<unknown[]> {
  const bulk = store as IDBObjectStore & {
    getAllRecords?(options: { query: IDBKeyRange; count: number; direction: "next" | "prev" }): IDBRequest<{ value: unknown }[]>;
  };
  if (typeof bulk.getAllRecords === "function") {
    return request(bulk.getAllRecords({ query, count, direction })).then(rows => rows.map(row => row.value));
  }
  return new Promise((resolve, reject) => {
    const found: unknown[] = [];
    const cursor = store.openCursor(query, direction);
    cursor.onerror = () => reject(cursor.error ?? new Error("IndexedDB cursor failed"));
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (row === null) {
        resolve(found);
        return;
      }
      found.push(row.value);
      if (found.length === count) resolve(found);
      else row.continue();
    };
  });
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
      const db = await openSocialDatabase(databaseName);
      const {
        snapshot: base,
        opaqueRecords: baseOpaqueRecords,
        version: baseVersion,
      } = await loadSnapshot(db);
      let draft = clone(base);
      const opaqueRecords = opaqueMap(baseOpaqueRecords);
      let opaqueDirty = false;
      const orderedWrites = new Map<string, {
        readonly kind: string;
        readonly stream: string;
        readonly entry: OrderedEntry;
        readonly inserted: boolean;
      }>();
      const orderedPageReads = new Map<string, OrderedEntry>();
      let closed = false;
      let finalized = false;

      const ensureOpen = () => {
        if (closed) throw new SocialStoreError("unavailable", "transaction is already closed");
      };

      return {
        async load(scope: SocialScope, mode?: "sync"): Promise<SocialSnapshot> {
          ensureOpen();
          const parsedScope = SocialScopeSchema.parse(scope);
          if (trustedOwner.kind === "peer" && parsedScope.localPeer !== trustedOwner.peer) {
            throw new SocialStoreError("unavailable", "scope local peer does not match this store");
          }
          if (trustedOwner.kind !== "peer" && parsedScope.localPeer !== draft.localPeer) {
            draft = { ...draft, localPeer: parsedScope.localPeer };
          }
          return snapshotForScope(draft, parsedScope, snapshotSchema, mode);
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
        async putOrdered(kind: string, stream: string, entry: OrderedEntry): Promise<boolean> {
          ensureOpen();
          const orderedKind = parseOrderedName(kind);
          const orderedStream = parseOrderedName(stream);
          const parsed = parseOrderedEntry(entry);
          const key = JSON.stringify([orderedKind, orderedStream, parsed.id]);
          if (orderedWrites.has(key)) return false;
          const tx = db.transaction(ORDERED_STORE, "readonly");
          const existing = await request(tx.objectStore(ORDERED_STORE).index(ORDERED_ID_INDEX)
            .getKey([ownerKey, orderedKind, orderedStream, parsed.id]));
          await transactionComplete(tx);
          if (existing !== undefined) return false;
          orderedWrites.set(key, { kind: orderedKind, stream: orderedStream, entry: clone(parsed), inserted: true });
          return true;
        },
        async replaceOrdered(kind, stream, id, value): Promise<boolean> {
          ensureOpen();
          const orderedKind = parseOrderedName(kind);
          const orderedStream = parseOrderedName(stream);
          const parsed = parseOrderedEntry({ id, at: 0, value });
          const key = JSON.stringify([orderedKind, orderedStream, parsed.id]);
          const pending = orderedWrites.get(key);
          if (pending) {
            orderedWrites.set(key, { ...pending, entry: clone({ ...pending.entry, value: parsed.value }) });
            return true;
          }
          let previous = orderedPageReads.get(key);
          if (previous === undefined) {
            const tx = db.transaction(ORDERED_STORE, "readonly");
            const row = await request(tx.objectStore(ORDERED_STORE).index(ORDERED_ID_INDEX)
              .get([ownerKey, orderedKind, orderedStream, parsed.id]));
            await transactionComplete(tx);
            if (row === undefined) return false;
            previous = parseOrderedEntry(storedEntry(row));
          }
          orderedWrites.set(key, {
            kind: orderedKind, stream: orderedStream, entry: clone({ ...previous, value: parsed.value }), inserted: false,
          });
          return true;
        },
        async pageOrdered(
          kind: string,
          stream: string,
          page: OrderedPage,
        ): Promise<readonly OrderedEntry[]> {
          ensureOpen();
          const orderedKind = parseOrderedName(kind);
          const orderedStream = parseOrderedName(stream);
          const parsed = parseOrderedPage(page);
          const prefix = [ownerKey, orderedKind, orderedStream];
          // an array sorts after every number, so `[]` in the time slot closes the stream's range.
          const range = parsed.after !== undefined
            ? IDBKeyRange.bound([...prefix, parsed.after.at, parsed.after.id], [...prefix, []], true, false)
            : parsed.before !== undefined
              ? IDBKeyRange.bound(prefix, [...prefix, parsed.before.at, parsed.before.id], false, true)
              : IDBKeyRange.bound(prefix, [...prefix, []]);
          const tx = db.transaction(ORDERED_STORE, "readonly");
          const rows = await orderedRows(tx.objectStore(ORDERED_STORE), range, parsed.limit,
            parsed.after !== undefined ? "next" : "prev");
          await transactionComplete(tx);
          const pending = [...orderedWrites.values()]
            .filter((write) => write.inserted && write.kind === orderedKind && write.stream === orderedStream)
            .map((write) => write.entry);
          // a following replacement can reuse this page's cursor; commit checks the owner version.
          orderedPageReads.clear();
          const stored = rows.map((row) => {
            const entry = parseOrderedEntry(storedEntry(row));
            const key = JSON.stringify([orderedKind, orderedStream, entry.id]);
            orderedPageReads.set(key, entry);
            return orderedWrites.get(key)?.entry ?? entry;
          });
          return selectOrderedPage([...stored, ...pending], parsed).map(clone);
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
        async apply(delta: SocialDelta, mode?: "sync"): Promise<void> {
          ensureOpen();
          draft = applyDelta(draft, delta, deltaSchema, snapshotSchema, mode);
        },
        async applyAndFinalize(
          claimId: string,
          effectReports: readonly EffectReport[],
          prepare?: (delta: SocialDelta, current: SocialSnapshot) => SocialDelta,
        ): Promise<SocialServiceResult> {
          ensureOpen();
          if (orderedWrites.size > 0) {
            throw new SocialStoreError(
              "unavailable",
              "effect finalization cannot discard pending ordered record mutations",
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
            if (opaqueDirty) {
              tx.abort();
              throw new SocialStoreError("unavailable", "finalized replay cannot discard pending opaque record mutations");
            }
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
          const delta = { ...decision.delta, claim: null };
          const next = applyDelta(
            current,
            prepare ? prepare(delta, current) : delta,
            deltaSchema,
            snapshotSchema,
          );
          const result = serviceResultSchema.parse({
            decision,
            effectReports: reports,
          });
          const nextVersion = nextMetaVersion(baseVersion);
          snapshotStore.put(packSnapshotRow(next, trustedOwner, ownerKey));
          snapshotStore.put(packOpaqueStorageRow(opaqueDirty ? [...opaqueRecords.values()] : currentOpaqueRecords, ownerKey));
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
          finalized = true;
          closed = true;
          db.close();
          return result;
        },
        async commit(): Promise<void> {
          if (finalized) return;
          ensureOpen();
          const tx = db.transaction([
            "social_snapshot", "social_meta", ...orderedWrites.size > 0 ? [ORDERED_STORE] : [],
          ], "readwrite");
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
          const orderedStore = orderedWrites.size > 0 ? tx.objectStore(ORDERED_STORE) : undefined;
          for (const { kind, stream, entry, inserted } of orderedWrites.values()) {
            const row = { owner: ownerKey, kind, stream, at: entry.at, id: entry.id, value: entry.value };
            if (inserted) orderedStore?.add(row);
            else orderedStore?.put(row);
          }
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
