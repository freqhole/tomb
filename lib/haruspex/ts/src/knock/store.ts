// idb-backed KnockStore.

import type {
  CreateKnockInput,
  KnockDecision,
  KnockPolicyResult,
  KnockRecord,
  KnockScope,
  KnockStore,
} from "./types.js";
import { KnockConflictError, KnockMergeConflictError } from "./types.js";
import { assertUnreachable } from "../exhaustive.js";
import { defaultSocialPolicy } from "../social/policy/defaults.js";
import type { KnockSettings } from "../social/policy/types.js";

export interface KnockStoreOptions {
  databaseName: string;
  storeName: string;
  /** effective app policy; every writer must use the same policy. */
  policy?: Pick<KnockSettings, "retryAfterHours">;
}

const NODE_ID_INDEX = "nodeId";
const DEDUP_INDEX = "dedup";
const PRIVATE_STORE_SUFFIX = "__haruspex_k1";
const QUARANTINE_MARKER = "quarantine-v1";

function deletedIdKey(id: string): string {
  return JSON.stringify(["deleted-knock-v1", id]);
}

type ClaimState = "not_started" | "may_have_started";

interface KnockRow extends KnockRecord {
  scopeKey: string;
  __haruspexK1Quarantined?: true;
  __haruspexK1ClaimId?: string;
  __haruspexK1ClaimState?: ClaimState;
  __haruspexK1ClaimDecision?: KnockDecision;
  __haruspexK1FinalResult?: KnockPolicyResult;
}

function scopeKey(scope: KnockScope): string {
  switch (scope.kind) {
    case "account":
      return JSON.stringify(["account", scope.requestedUsername ?? ""]);
    case "browse":
      return JSON.stringify(["browse"]);
    case "resource":
      return JSON.stringify(["resource", scope.resourceId, scope.requestedRole ?? ""]);
    default:
      return assertUnreachable(scope, "knock scope kind");
  }
}

function validateScope(scope: unknown): asserts scope is KnockScope {
  if (!scope || typeof scope !== "object") {
    throw new Error("invalid stored knock scope");
  }
  const candidate = scope as Partial<KnockScope>;
  if (candidate.kind === "account") {
    const account = candidate as { kind: "account"; requestedUsername?: unknown };
    if (account.requestedUsername !== undefined && typeof account.requestedUsername !== "string") {
      throw new Error("invalid stored knock account scope");
    }
  } else if (candidate.kind === "browse") {
    return;
  } else if (candidate.kind === "resource") {
    const resource = candidate as { kind: "resource"; resourceId?: unknown; requestedRole?: unknown };
    if (typeof resource.resourceId !== "string") {
      throw new Error("invalid stored knock resource scope");
    }
    if (resource.requestedRole !== undefined && typeof resource.requestedRole !== "string") {
      throw new Error("invalid stored knock resource role");
    }
  } else {
    throw new Error("invalid stored knock scope");
  }
}

function validateMergeRecord(record: KnockRecord): void {
  if (!record || typeof record !== "object") {
    throw new Error("invalid knock merge record");
  }
  if (typeof record.id !== "string" || record.id.length === 0) {
    throw new Error("knock merge record requires an id");
  }
  if (typeof record.nodeId !== "string" || record.nodeId.length === 0) {
    throw new Error("knock merge record requires a node id");
  }
  if (record.direction !== "inbound" && record.direction !== "outbound") {
    throw new Error("invalid knock merge direction");
  }
  if (record.status !== "pending") {
    throw new Error("only pending knocks can be merged");
  }
  if (!Array.isArray(record.decisions) || record.decisions.length !== 0) {
    throw new Error("knock merge record cannot contain decisions");
  }
  if (record.processedAt !== undefined || record.processedBy !== undefined) {
    throw new Error("knock merge record cannot contain a processed timestamp or actor");
  }
  if (record.dismissedAt !== undefined) {
    throw new Error("knock merge record cannot contain a local dismissal");
  }
  if (record.grantedResourceIds !== undefined) {
    throw new Error("knock merge record cannot contain granted resource ids");
  }
  if (typeof record.message !== "string") {
    throw new Error("knock merge record requires a message");
  }
  if (typeof record.createdAt !== "number" || !Number.isFinite(record.createdAt)) {
    throw new Error("knock merge record requires a finite creation timestamp");
  }
  validateScope(record.scope);
}

function scopeEqual(a: KnockScope, b: KnockScope): boolean {
  validateScope(a);
  validateScope(b);
  return scopeKey(a) === scopeKey(b);
}

function latestDenialAt(rows: KnockRow[], scope: KnockScope): number | undefined {
  let latest: number | undefined;
  for (const row of rows) {
    if (!scopeEqual(row.scope, scope)) continue;
    if (!Number.isSafeInteger(row.processedAt) || row.processedAt! < 0 ||
        typeof row.processedBy !== "string" || !row.processedBy) {
      throw new Error("invalid denied knock history");
    }
    if (latest === undefined || row.processedAt! > latest) latest = row.processedAt;
  }
  return latest;
}

function metadataEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (JSON.stringify(aKeys) !== JSON.stringify(bKeys)) return false;
  const aa = a as Record<string, unknown>;
  const bb = b as Record<string, unknown>;
  return aKeys.every((key) => metadataEqual(aa[key], bb[key]));
}

function toRow(record: KnockRecord): KnockRow {
  validateScope(record.scope);
  return { ...record, scopeKey: scopeKey(record.scope) };
}

function fromRow(row: KnockRow): KnockRecord {
  const {
    scopeKey: _scopeKey,
    __haruspexK1Quarantined: _quarantined,
    __haruspexK1ClaimId: _claimId,
    __haruspexK1ClaimState: _claimState,
    __haruspexK1ClaimDecision: _claimDecision,
    __haruspexK1FinalResult: _finalResult,
    ...record
  } = row;
  return record;
}

function rejectOrTransactionError(tx: IDBTransaction, reject: (reason?: unknown) => void): void {
  tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
}

function onRequestSuccess<T>(
  request: IDBRequest<T>,
  tx: IDBTransaction,
  reject: (reason?: unknown) => void,
  action: () => void,
): void {
  request.onerror = () => tx.abort();
  request.onsuccess = () => {
    try {
      action();
    } catch (error) {
      reject(error);
      tx.abort();
    }
  };
}

function reqPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function validatePrivateStore(store: IDBObjectStore): void {
  if (store.keyPath !== "key" || store.autoIncrement) {
    throw new Error(`incompatible knock private store schema: ${store.name}`);
  }
}

function validateMarker(marker: unknown, privateStoreName: string): void {
  if (marker === undefined) {
    throw new Error(`unmarked knock private store already exists: ${privateStoreName}`);
  }
  if (
    typeof marker !== "object" ||
    marker === null ||
    (marker as { key?: unknown }).key !== QUARANTINE_MARKER ||
    (marker as { version?: unknown }).version !== 1
  ) {
    throw new Error(`incompatible knock quarantine marker in ${privateStoreName}`);
  }
}

async function probeMarker(
  databaseName: string,
  privateStoreName: string,
): Promise<{ db: IDBDatabase; marker: unknown }> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("failed to probe knock database"));
  });
  db.onversionchange = () => db.close();
  if (!db.objectStoreNames.contains(privateStoreName)) {
    return { db, marker: undefined };
  }
  const privateStore = db.transaction(privateStoreName, "readonly").objectStore(privateStoreName);
  try {
    validatePrivateStore(privateStore);
    const marker = await reqPromise(privateStore.get(QUARANTINE_MARKER));
    validateMarker(marker, privateStoreName);
    return { db, marker };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function openDb(databaseName: string, storeName: string): Promise<IDBDatabase> {
  const privateStoreName = `${storeName}${PRIVATE_STORE_SUFFIX}`;

  for (let attempt = 0; attempt < 4; attempt++) {
    const probe = await probeMarker(databaseName, privateStoreName);
    const db = probe.db;
    const marker = probe.marker;

    if (db.objectStoreNames.contains(storeName)) {
      const active = db.transaction(storeName, "readonly").objectStore(storeName);
      if (active.keyPath !== "id") {
        db.close();
        throw new Error(`incompatible knock store schema: ${storeName}`);
      }
    }

    const needsMarker = marker === undefined;
    const needsActiveStore = !db.objectStoreNames.contains(storeName);
    let needsIndexes = false;
    if (db.objectStoreNames.contains(storeName)) {
      const active = db.transaction(storeName, "readonly").objectStore(storeName);
      needsIndexes =
        !active.indexNames.contains(NODE_ID_INDEX) ||
        !active.indexNames.contains(DEDUP_INDEX) ||
        (active.indexNames.contains(NODE_ID_INDEX) &&
          active.index(NODE_ID_INDEX).keyPath !== "nodeId") ||
        (active.indexNames.contains(DEDUP_INDEX) &&
          JSON.stringify(active.index(DEDUP_INDEX).keyPath) !==
            JSON.stringify(["nodeId", "scopeKey", "status"]));
    }
    if (!needsMarker && !needsActiveStore && !needsIndexes) {
      db.onversionchange = () => db.close();
      return db;
    }

    const nextVersion = db.version + 1;
    db.close();

    const upgraded = await new Promise<IDBDatabase | null>((resolve, reject) => {
      const request = indexedDB.open(databaseName, nextVersion);
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        reject(new Error(`knock database upgrade blocked: ${databaseName}`));
      };
      request.onupgradeneeded = () => {
        if (blocked) {
          const upgradeDb = request.result;
          upgradeDb.close();
          const tx = request.transaction;
          tx?.abort();
          return;
        }
        const upgradeDb = request.result;
        const tx = request.transaction!;
        tx.onabort = () => reject(tx.error ?? new Error("knock database upgrade aborted"));
        tx.onerror = () => reject(tx.error ?? new Error("knock database upgrade failed"));

        const migrate = (privateStore: IDBObjectStore, createdPrivateStore: boolean) => {
          let activeStore: IDBObjectStore;
          if (!upgradeDb.objectStoreNames.contains(storeName)) {
            activeStore = upgradeDb.createObjectStore(storeName, { keyPath: "id" });
          } else {
            activeStore = tx.objectStore(storeName);
            if (activeStore.keyPath !== "id") {
              throw new Error(`incompatible knock store schema: ${storeName}`);
            }
          }
          if (activeStore.indexNames.contains(NODE_ID_INDEX) &&
            activeStore.index(NODE_ID_INDEX).keyPath !== "nodeId") {
            activeStore.deleteIndex(NODE_ID_INDEX);
          }
          if (!activeStore.indexNames.contains(NODE_ID_INDEX)) {
            activeStore.createIndex(NODE_ID_INDEX, "nodeId", { unique: false });
          }
          if (activeStore.indexNames.contains(DEDUP_INDEX) &&
            JSON.stringify(activeStore.index(DEDUP_INDEX).keyPath) !==
              JSON.stringify(["nodeId", "scopeKey", "status"])) {
            activeStore.deleteIndex(DEDUP_INDEX);
          }
          if (!activeStore.indexNames.contains(DEDUP_INDEX)) {
            activeStore.createIndex(DEDUP_INDEX, ["nodeId", "scopeKey", "status"], { unique: false });
          }

          const cursorReq = activeStore.openCursor();
          onRequestSuccess(cursorReq, tx, reject, () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              if (createdPrivateStore) {
                privateStore.put({ key: QUARANTINE_MARKER, version: 1 });
              }
              return;
            }
            const row = cursor.value as KnockRow;
            validateScope(row.scope);
            const updated: KnockRow = { ...row, scopeKey: scopeKey(row.scope) };
            if (createdPrivateStore && row.direction === "inbound" && row.status === "pending") {
              updated.__haruspexK1Quarantined = true;
            }
            const putReq = cursor.update(updated);
            putReq.onerror = () => tx.abort();
            cursor.continue();
          });
        };
        try {
          if (!upgradeDb.objectStoreNames.contains(privateStoreName)) {
            const privateStore = upgradeDb.createObjectStore(privateStoreName, { keyPath: "key" });
            migrate(privateStore, true);
          } else {
            const privateStore = tx.objectStore(privateStoreName);
            validatePrivateStore(privateStore);
            const markerReq = privateStore.get(QUARANTINE_MARKER);
            onRequestSuccess(markerReq, tx, reject, () => {
              validateMarker(markerReq.result, privateStoreName);
              migrate(privateStore, false);
            });
          }
        } catch (error) {
          reject(error);
          tx.abort();
        }
      };
      request.onerror = () => {
        if (!blocked && request.error?.name === "VersionError") {
          resolve(null);
          return;
        }
        reject(request.error ?? new Error("knock database upgrade failed"));
      };
      request.onsuccess = () => {
        if (blocked) {
          request.result.close();
          return;
        }
        const upgradedDb = request.result;
        upgradedDb.onversionchange = () => upgradedDb.close();
        resolve(upgradedDb);
      };
    });

    // a competing opener can win this version for another store without
    // dispatching our upgrade handler. re-probe the store and marker, not
    // merely the database version; only VersionError is retryable.
    upgraded?.close();
  }

  throw new Error(`could not open knock database ${databaseName}: competing upgrade`);
}

function exactResult(a: KnockPolicyResult, b: KnockPolicyResult): boolean {
  if (a.grantedRole !== b.grantedRole) return false;
  if (a.grantedResourceIds === undefined && b.grantedResourceIds === undefined) return true;
  if (!a.grantedResourceIds || !b.grantedResourceIds) return false;
  if (a.grantedResourceIds.length !== b.grantedResourceIds.length) return false;
  return a.grantedResourceIds.every((value, index) => value === b.grantedResourceIds![index]);
}

export function createIdbKnockStore(options: KnockStoreOptions): KnockStore {
  const { databaseName, storeName } = options;
  const retryHours = options.policy === undefined
    ? defaultSocialPolicy().knock.retryAfterHours
    : options.policy.retryAfterHours;
  if (!Number.isSafeInteger(retryHours) || retryHours < 1 || retryHours > 720) {
    throw new RangeError("invalid knock retry policy");
  }
  const retryMs = retryHours * 60 * 60 * 1000;
  const privateStoreName = `${storeName}${PRIVATE_STORE_SUFFIX}`;

  return {
    async createKnock(input: CreateKnockInput): Promise<KnockRecord> {
      const db = await openDb(databaseName, storeName);
      try {
        scopeKey(input.scope);
        return await new Promise<KnockRecord>((resolve, reject) => {
          const tx = db.transaction([storeName, privateStoreName], "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const dedupIndex = store.index(DEDUP_INDEX);
          const id = input.id ?? crypto.randomUUID();
          const deleted = tx.objectStore(privateStoreName).get(deletedIdKey(id));
          onRequestSuccess(deleted, tx, reject, () => {
            if (deleted.result !== undefined) {
              throw new Error(`knock ${id} was deleted and its id cannot be reused`);
            }
          const getId = store.get(id);
          onRequestSuccess(getId, tx, reject, () => {
            const existing = getId.result as KnockRow | undefined;
            if (existing) {
              if (existing.__haruspexK1Quarantined === true) {
                reject(new Error(`knock ${id} is quarantined`));
                tx.abort();
                return;
              }
              if (
                existing.status === "pending" &&
                existing.nodeId === input.nodeId &&
                existing.direction === input.direction &&
                scopeEqual(existing.scope, input.scope) &&
                existing.message === (input.message ?? "") &&
                metadataEqual(existing.metadata, input.metadata)
              ) {
                tx.oncomplete = () => resolve(fromRow(existing));
                return;
              }
              reject(new Error(`knock ${id} conflicts with existing content or terminal state`));
              tx.abort();
              return;
            }

            const key = scopeKey(input.scope);
            const range = IDBKeyRange.only([input.nodeId, key, "pending"]);
            const checkReq = dedupIndex.getAllKeys(range);
            onRequestSuccess(checkReq, tx, reject, () => {
              if (checkReq.result.length > 0) {
                reject(new KnockConflictError(input.nodeId, input.scope));
                tx.abort();
                return;
              }

              const now = Date.now();
              const deniedRange = IDBKeyRange.bound(
                [input.nodeId, key, "denied"],
                [input.nodeId, key, "denied"],
              );
              const deniedReq = dedupIndex.getAll(deniedRange);
              onRequestSuccess(deniedReq, tx, reject, () => {
                const deniedAt = latestDenialAt(deniedReq.result as KnockRow[], input.scope);
                if (deniedAt !== undefined && now - deniedAt < retryMs) {
                  reject(new KnockConflictError(input.nodeId, input.scope));
                  tx.abort();
                  return;
                }

                const record: KnockRecord = {
                  id,
                  nodeId: input.nodeId,
                  direction: input.direction,
                  scope: input.scope,
                  message: input.message ?? "",
                  status: "pending",
                  createdAt: input.createdAt ?? now,
                  decisions: [],
                  ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
                };
                const putReq = store.put(toRow(record));
                putReq.onerror = () => tx.abort();
                tx.oncomplete = () => resolve(record);
              });
              });
            });
          });
          tx.oncomplete = () => undefined;
        });
      } finally {
        db.close();
      }
    },

    async mergeKnock(record: KnockRecord): Promise<boolean> {
      validateMergeRecord(record);
      const key = scopeKey(record.scope);
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<boolean>((resolve, reject) => {
          const tx = db.transaction([storeName, privateStoreName], "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          let inserted = false;
          tx.oncomplete = () => resolve(inserted);

          const deleted = tx.objectStore(privateStoreName).get(deletedIdKey(record.id));
          onRequestSuccess(deleted, tx, reject, () => {
            if (deleted.result !== undefined) {
              throw new Error(`knock ${record.id} was deleted and its id cannot be reused`);
            }

            const getId = store.get(record.id);
            onRequestSuccess(getId, tx, reject, () => {
              const existing = getId.result as KnockRow | undefined;
              if (existing) {
                if (existing.__haruspexK1Quarantined === true) {
                  throw new Error(`knock ${record.id} is quarantined`);
                }
                if (
                  existing.nodeId !== record.nodeId ||
                  existing.direction !== record.direction ||
                  !scopeEqual(existing.scope, record.scope)
                ) {
                  throw new KnockMergeConflictError(record.id);
                }
                return;
              }
              if (record.direction !== "inbound") {
                throw new Error("only inbound knocks can be merged");
              }

              const dedupIndex = store.index(DEDUP_INDEX);
              const pendingRange = IDBKeyRange.only([record.nodeId, key, "pending"]);
              const pendingReq = dedupIndex.getAllKeys(pendingRange);
              onRequestSuccess(pendingReq, tx, reject, () => {
                if (pendingReq.result.length > 0) return;

                const deniedRange = IDBKeyRange.only([record.nodeId, key, "denied"]);
                const deniedReq = dedupIndex.getAll(deniedRange);
                onRequestSuccess(deniedReq, tx, reject, () => {
                  const deniedAt = latestDenialAt(deniedReq.result as KnockRow[], record.scope);
                  if (deniedAt !== undefined && Date.now() - deniedAt < retryMs) {
                    throw new KnockConflictError(record.nodeId, record.scope);
                  }

                  const imported: KnockRecord = {
                    id: record.id,
                    nodeId: record.nodeId,
                    direction: "inbound",
                    scope: record.scope,
                    message: record.message,
                    status: "pending",
                    createdAt: record.createdAt,
                    decisions: [],
                    ...(record.metadata !== undefined ? { metadata: record.metadata } : {}),
                  };
                  const putReq = store.put(toRow(imported));
                  onRequestSuccess(putReq, tx, reject, () => {
                    inserted = true;
                  });
                });
              });
            });
          });
        });
      } finally {
        db.close();
      }
    },

    async getKnock(id: string): Promise<KnockRecord | null> {
      const db = await openDb(databaseName, storeName);
      try {
        const tx = db.transaction(storeName, "readonly");
        const row = await reqPromise(tx.objectStore(storeName).get(id)) as KnockRow | undefined;
        return row ? fromRow(row) : null;
      } finally {
        db.close();
      }
    },

    async listPending(): Promise<KnockRecord[]> {
      const db = await openDb(databaseName, storeName);
      try {
        const tx = db.transaction(storeName, "readonly");
        const rows = await reqPromise(tx.objectStore(storeName).getAll()) as KnockRow[];
        return rows
          .filter((row) =>
            row.status === "pending" &&
            row.dismissedAt === undefined &&
            row.__haruspexK1Quarantined !== true)
          .map(fromRow)
          .sort((a, b) => b.createdAt - a.createdAt);
      } finally {
        db.close();
      }
    },

    async listQuarantinedKnocks(): Promise<KnockRecord[]> {
      const db = await openDb(databaseName, storeName);
      try {
        const tx = db.transaction(storeName, "readonly");
        const rows = await reqPromise(tx.objectStore(storeName).getAll()) as KnockRow[];
        return rows
          .filter((row) => row.__haruspexK1Quarantined === true)
          .map(fromRow)
          .sort((a, b) => b.createdAt - a.createdAt);
      } finally {
        db.close();
      }
    },

    async listAll(): Promise<KnockRecord[]> {
      const db = await openDb(databaseName, storeName);
      try {
        const tx = db.transaction(storeName, "readonly");
        const rows = await reqPromise(tx.objectStore(storeName).getAll()) as KnockRow[];
        return rows.map(fromRow).sort((a, b) => b.createdAt - a.createdAt);
      } finally {
        db.close();
      }
    },

    async findByNodeId(nodeId: string): Promise<KnockRecord | null> {
      const db = await openDb(databaseName, storeName);
      try {
        const tx = db.transaction(storeName, "readonly");
        const rows = await reqPromise(
          tx.objectStore(storeName).index(NODE_ID_INDEX).getAll(nodeId),
        ) as KnockRow[];
        rows.sort((a, b) => b.createdAt - a.createdAt);
        return rows.length ? fromRow(rows[0]) : null;
      } finally {
        db.close();
      }
    },

    async recordDecision(
      id: string,
      decision: KnockDecision,
      patch?: { grantedResourceIds?: string[] },
    ): Promise<KnockRecord> {
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<KnockRecord>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (!row) {
              reject(new Error(`knock ${id} not found`));
              tx.abort();
              return;
            }
            if (row.direction !== "outbound") {
              reject(new Error(`direct inbound status is not allowed for knock ${id}`));
              tx.abort();
              return;
            }
            if (row.status !== "pending") {
              reject(new Error(`knock ${id} is already terminal`));
              tx.abort();
              return;
            }
            if ((decision as { outcome: string }).outcome === "pending") {
              tx.oncomplete = () => resolve(fromRow(row));
              return;
            }
            if (decision.outcome !== "accepted" && decision.outcome !== "denied") {
              throw new Error(`invalid outbound decision for knock ${id}`);
            }
            const record = fromRow(row);
            const updated: KnockRecord = {
              ...record,
              status: decision.outcome,
              processedAt: decision.at,
              processedBy: decision.byNodeId,
              decisions: [...record.decisions, decision],
              grantedResourceIds: patch?.grantedResourceIds ?? record.grantedResourceIds,
            };
            const putReq = store.put(toRow(updated));
            putReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve(updated);
          });
        });
      } finally {
        db.close();
      }
    },

    async claimDecision(id: string, decision: KnockDecision): Promise<string | null> {
      if (decision.outcome !== "accepted" || decision.grantedRole !== undefined) {
        throw new Error("claimDecision requires an unprefilled acceptance decision");
      }
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<string | null>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (!row) {
              reject(new Error(`knock ${id} not found`));
              tx.abort();
              return;
            }
            if (row.__haruspexK1Quarantined === true) {
              reject(new Error(`knock ${id} is quarantined`));
              tx.abort();
              return;
            }
            if (
              row.direction !== "inbound" ||
              row.status !== "pending" ||
              row.dismissedAt !== undefined ||
              row.__haruspexK1ClaimId
            ) {
              tx.oncomplete = () => resolve(null);
              return;
            }
            const claimId = crypto.randomUUID();
            const updated: KnockRow = {
              ...row,
              __haruspexK1ClaimId: claimId,
              __haruspexK1ClaimState: "not_started",
              __haruspexK1ClaimDecision: decision,
            };
            const putReq = store.put(updated);
            putReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve(claimId);
          });
        });
      } finally {
        db.close();
      }
    },

    async markMayHaveStarted(id: string, claimId: string): Promise<boolean> {
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<boolean>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (
              !row ||
              row.__haruspexK1ClaimId !== claimId ||
              row.__haruspexK1ClaimState !== "not_started"
            ) {
              tx.oncomplete = () => resolve(false);
              return;
            }
            const updated: KnockRow = { ...row, __haruspexK1ClaimState: "may_have_started" };
            const putReq = store.put(updated);
            putReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve(true);
          });
        });
      } finally {
        db.close();
      }
    },

    async completeDecision(
      id: string,
      claimId: string,
      result: KnockPolicyResult,
    ): Promise<KnockRecord> {
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<KnockRecord>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (!row || row.__haruspexK1ClaimId !== claimId) {
              reject(new Error(`knock ${id} does not have claim ${claimId}`));
              tx.abort();
              return;
            }
            if (row.status === "accepted") {
              if (
                row.__haruspexK1FinalResult &&
                exactResult(row.__haruspexK1FinalResult, result)
              ) {
                tx.oncomplete = () => resolve(fromRow(row));
                return;
              }
              reject(new Error(`knock ${id} claim or result mismatch`));
              tx.abort();
              return;
            }
            if (
              row.direction !== "inbound" ||
              row.status !== "pending" ||
              row.__haruspexK1ClaimState !== "may_have_started" ||
              !row.__haruspexK1ClaimDecision
            ) {
              reject(new Error(`knock ${id} claim is not in may_have_started state`));
              tx.abort();
              return;
            }
            const audit: KnockDecision = {
              ...row.__haruspexK1ClaimDecision,
              ...(result.grantedRole !== undefined ? { grantedRole: result.grantedRole } : {}),
            };
            const record = fromRow(row);
            const updated: KnockRow = {
              ...row,
              status: "accepted",
              processedAt: audit.at,
              processedBy: audit.byNodeId,
              decisions: [...record.decisions, audit],
              grantedResourceIds: result.grantedResourceIds,
              __haruspexK1FinalResult: result,
            };
            const putReq = store.put(updated);
            putReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve(fromRow(updated));
          });
        });
      } finally {
        db.close();
      }
    },

    async denyDecision(id: string, decision: KnockDecision): Promise<KnockRecord> {
      if (decision.outcome !== "denied" || decision.grantedRole !== undefined) {
        throw new Error("denial must not contain a granted role");
      }
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<KnockRecord>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (!row) {
              reject(new Error(`knock ${id} not found`));
              tx.abort();
              return;
            }
            if (
              row.__haruspexK1Quarantined === true ||
              row.direction !== "inbound" ||
              row.status !== "pending" ||
              row.dismissedAt !== undefined ||
              row.__haruspexK1ClaimId
            ) {
              reject(new Error(`knock ${id} cannot be denied`));
              tx.abort();
              return;
            }
            const record = fromRow(row);
            const updated: KnockRecord = {
              ...record,
              status: "denied",
              processedAt: decision.at,
              processedBy: decision.byNodeId,
              decisions: [...record.decisions, decision],
            };
            const putReq = store.put(toRow(updated));
            putReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve(updated);
          });
        });
      } finally {
        db.close();
      }
    },

    async ignoreKnock(id: string): Promise<KnockRecord> {
      const db = await openDb(databaseName, storeName);
      try {
        return await new Promise<KnockRecord>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (!row) {
              reject(new Error(`knock ${id} not found`));
              tx.abort();
              return;
            }
            if (
              row.__haruspexK1Quarantined === true ||
              row.direction !== "inbound" ||
              row.status !== "pending" ||
              row.__haruspexK1ClaimId
            ) {
              reject(new Error(`knock ${id} cannot be ignored`));
              tx.abort();
              return;
            }
            const updated: KnockRow = { ...row, dismissedAt: Date.now() };
            const putReq = store.put(updated);
            putReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve(fromRow(updated));
          });
        });
      } finally {
        db.close();
      }
    },

    async deleteKnock(id: string): Promise<void> {
      const db = await openDb(databaseName, storeName);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction([storeName, privateStoreName], "readwrite");
          rejectOrTransactionError(tx, reject);
          const store = tx.objectStore(storeName);
          const getReq = store.get(id);
          onRequestSuccess(getReq, tx, reject, () => {
            const row = getReq.result as KnockRow | undefined;
            if (!row) {
              tx.oncomplete = () => resolve();
              return;
            }
            if (row.__haruspexK1Quarantined === true) {
              reject(new Error(`knock ${id} is quarantined and cannot be deleted`));
              tx.abort();
              return;
            }
            if (row.status === "pending" && row.__haruspexK1ClaimId) {
              reject(new Error(`knock ${id} has a durable claim and cannot be deleted`));
              tx.abort();
              return;
            }
            const fenceReq = tx.objectStore(privateStoreName).put({
              key: deletedIdKey(id),
              version: 1,
            });
            fenceReq.onerror = () => tx.abort();
            const deleteReq = store.delete(id);
            deleteReq.onerror = () => tx.abort();
            tx.oncomplete = () => resolve();
          });
        });
      } finally {
        db.close();
      }
    },
  };
}
