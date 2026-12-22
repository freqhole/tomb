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
import { openSocialDatabase } from "./idb-upgrade.js";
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
          finalized = true;
          closed = true;
          db.close();
          return result;
        },
        async commit(): Promise<void> {
          if (finalized) return;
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
