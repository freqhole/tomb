import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, vi } from "vitest";

import { createIdbKnockStore } from "../../knock/idb.js";
import type { CreateKnockInput, KnockDecision, KnockRecord, KnockScope } from "../../knock/types.js";

export const NODE_ID = "ab".repeat(32);
export const OTHER_NODE_ID = "cd".repeat(32);
export const browseScope: KnockScope = { kind: "browse" };
export const acceptDecision: KnockDecision = { byNodeId: OTHER_NODE_ID, outcome: "accepted", at: 123 };
export const denyDecision: KnockDecision = { byNodeId: OTHER_NODE_ID, outcome: "denied", at: 123 };

export function setupKnockStoreTestEnvironment(): void {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
}

export function makeStore(storeName = "knocks", databaseName = "app-db") {
  return createIdbKnockStore({ databaseName, storeName });
}

export function inbound(id = "knock"): CreateKnockInput {
  return { id, nodeId: NODE_ID, direction: "inbound", scope: browseScope };
}

export function mergeRecord(id = "knock", patch: Partial<KnockRecord> = {}): KnockRecord {
  return legacyRecord(id, patch);
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

export function openDatabase(
  databaseName = "app-db",
  version?: number,
  upgrade?: (db: IDBDatabase, tx: IDBTransaction) => void,
) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, version);
    request.onupgradeneeded = () => upgrade?.(request.result, request.transaction!);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function committed(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    tx.onerror = () => reject(tx.error);
  });
}

export async function seedLegacy(rows: Array<KnockRecord & { scopeKey?: string }>) {
  const db = await openDatabase("app-db", 1, (db) => {
    const active = db.createObjectStore("knocks", { keyPath: "id" });
    active.createIndex("nodeId", "nodeId");
    active.createIndex("dedup", ["nodeId", "scopeKey", "status"]);
    db.createObjectStore("host-data", { keyPath: "id" });
  });
  const tx = db.transaction(["knocks", "host-data"], "readwrite");
  const done = committed(tx);
  for (const row of rows) tx.objectStore("knocks").put(row);
  tx.objectStore("host-data").put({ id: "host", value: "untouched" });
  await done;
  db.close();
}

export function legacyRecord(id: string, patch: Partial<KnockRecord> = {}): KnockRecord {
  return {
    id,
    nodeId: NODE_ID,
    direction: "inbound",
    scope: browseScope,
    message: "",
    status: "pending",
    createdAt: 1,
    decisions: [],
    ...patch,
  };
}

export function abortNextWrite(method: "put" | "delete" = "put", mode: IDBTransactionMode = "readwrite") {
  const original = IDBObjectStore.prototype[method];
  const spy = vi.spyOn(IDBObjectStore.prototype, method);
  spy.mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
    const request = Reflect.apply(original, this, args) as IDBRequest;
    if (this.transaction.mode === mode) {
      spy.mockRestore();
      const tx = this.transaction;
      request.addEventListener("success", () => tx.abort(), { once: true });
    }
    return request;
  });
  return spy;
}

export async function rawRow(id = "knock") {
  const db = await openDatabase();
  try {
    const tx = db.transaction("knocks", "readonly");
    const request = tx.objectStore("knocks").get(id);
    return await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
