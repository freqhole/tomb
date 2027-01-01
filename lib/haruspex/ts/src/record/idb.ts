import type { z } from "zod";
import type { Envelope } from "./envelope.js";
import { ENVELOPE_INDEX_PEER, ENVELOPE_INDEX_UPDATED_AT } from "./envelope.js";
import { envelopeVersionHeader as versionHeader } from "./schema.js";

export interface EnvelopeIdbOptions<T extends Envelope> {
  databaseName: string;
  storeName: string;
  schema: z.ZodType<T>;
  peerKeyPath?: string;
  checkVersion?: (record: { id: string; v: number }) => void;
}

export interface EnvelopeStore<T extends Envelope> {
  get(id: string): Promise<T | null>;
  put(record: T): Promise<void>;
  list(options?: { includeDeleted?: boolean }): Promise<T[]>;
}

const PRIVATE_STORE_SUFFIX = "__haruspex_record_v1";
const RECORD_MARKER = "record-v1";

interface RecordMarker {
  key: typeof RECORD_MARKER;
  version: 1;
}

function reqPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function validateMarker(marker: unknown, privateStoreName: string): void {
  if (typeof marker !== "object" || marker === null) {
    throw new Error(`unmarked record private store already exists: ${privateStoreName}`);
  }
  const candidate = marker as Partial<RecordMarker>;
  if (candidate.key !== RECORD_MARKER || candidate.version !== 1) {
    throw new Error(`incompatible record marker in ${privateStoreName}`);
  }
}

function validateActiveStore(store: IDBObjectStore, peerKeyPath?: string): void {
  if (store.keyPath !== "id" || store.autoIncrement) {
    throw new Error(`incompatible record store schema: ${store.name}`);
  }
  const indexes: Array<[string, string | undefined]> = [
    [ENVELOPE_INDEX_UPDATED_AT, "updated_at"],
    [ENVELOPE_INDEX_PEER, peerKeyPath],
  ];
  for (const [name, path] of indexes) {
    if (path === undefined || !store.indexNames.contains(name)) continue;
    const index = store.index(name);
    if (index.keyPath !== path || index.unique || index.multiEntry) {
      throw new Error(`incompatible record index schema: ${store.name}.${name}`);
    }
  }
}

async function probeMarker(
  databaseName: string,
  privateStoreName: string,
): Promise<{ db: IDBDatabase; marker: unknown }> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("failed to probe record database"));
  });
  db.onversionchange = () => db.close();
  if (!db.objectStoreNames.contains(privateStoreName)) {
    return { db, marker: undefined };
  }
  const privateStore = db.transaction(privateStoreName, "readonly").objectStore(privateStoreName);
  if (privateStore.keyPath !== "key" || privateStore.autoIncrement) {
    db.close();
    throw new Error(`incompatible record private store schema: ${privateStoreName}`);
  }
  try {
    const marker = await reqPromise(privateStore.get(RECORD_MARKER));
    validateMarker(marker, privateStoreName);
    return { db, marker };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function openDb(
  databaseName: string,
  storeName: string,
  peerKeyPath?: string,
): Promise<IDBDatabase> {
  const privateStoreName = `${storeName}${PRIVATE_STORE_SUFFIX}`;

  for (let attempt = 0; attempt < 4; attempt++) {
    const probe = await probeMarker(databaseName, privateStoreName);
    const db = probe.db;
    const marker = probe.marker;

    if (db.objectStoreNames.contains(storeName)) {
      if (marker === undefined) {
        db.close();
        throw new Error(`unmarked record store already exists: ${storeName}`);
      }
      try {
        const active = db.transaction(storeName, "readonly").objectStore(storeName);
        validateActiveStore(active, peerKeyPath);
      } catch (error) {
        db.close();
        throw error;
      }
    }

    const needsMarker = marker === undefined;
    const needsStore = !db.objectStoreNames.contains(storeName);
    let needsUpdatedIndex = false;
    let needsPeerIndex = false;
    if (db.objectStoreNames.contains(storeName)) {
      const active = db.transaction(storeName, "readonly").objectStore(storeName);
      needsUpdatedIndex =
        !active.indexNames.contains(ENVELOPE_INDEX_UPDATED_AT) ||
        active.index(ENVELOPE_INDEX_UPDATED_AT).keyPath !== "updated_at";
      needsPeerIndex =
        peerKeyPath !== undefined &&
        (!active.indexNames.contains(ENVELOPE_INDEX_PEER) ||
          active.index(ENVELOPE_INDEX_PEER).keyPath !== peerKeyPath);
    }

    if (!needsMarker && !needsStore && !needsUpdatedIndex && !needsPeerIndex) {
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
        reject(new Error(`record database upgrade blocked: ${databaseName}`));
      };
      request.onupgradeneeded = () => {
        if (blocked) {
          const upgradeDb = request.result;
          upgradeDb.close();
          request.transaction?.abort();
          return;
        }
        const upgradeDb = request.result;
        const tx = request.transaction!;
        tx.onabort = () => reject(tx.error ?? new Error("record database upgrade aborted"));
        tx.onerror = () => reject(tx.error ?? new Error("record database upgrade failed"));
        const initialize = () => {
          let activeStore: IDBObjectStore;
          if (!upgradeDb.objectStoreNames.contains(storeName)) {
            activeStore = upgradeDb.createObjectStore(storeName, { keyPath: "id" });
          } else {
            activeStore = tx.objectStore(storeName);
            validateActiveStore(activeStore, peerKeyPath);
          }
          if (!activeStore.indexNames.contains(ENVELOPE_INDEX_UPDATED_AT)) {
            activeStore.createIndex(ENVELOPE_INDEX_UPDATED_AT, "updated_at", { unique: false });
          }
          if (peerKeyPath && !activeStore.indexNames.contains(ENVELOPE_INDEX_PEER)) {
            activeStore.createIndex(ENVELOPE_INDEX_PEER, peerKeyPath, { unique: false });
          }
        };
        try {
          if (!upgradeDb.objectStoreNames.contains(privateStoreName)) {
            if (upgradeDb.objectStoreNames.contains(storeName)) {
              throw new Error(`unmarked record store already exists: ${storeName}`);
            }
            const privateStore = upgradeDb.createObjectStore(privateStoreName, { keyPath: "key" });
            privateStore.put({ key: RECORD_MARKER, version: 1 });
            initialize();
          } else {
            const privateStore = tx.objectStore(privateStoreName);
            if (privateStore.keyPath !== "key" || privateStore.autoIncrement) {
              throw new Error(`incompatible record private store schema: ${privateStoreName}`);
            }
            const markerRequest = privateStore.get(RECORD_MARKER);
            markerRequest.onerror = () => tx.abort();
            markerRequest.onsuccess = () => {
              try {
                validateMarker(markerRequest.result, privateStoreName);
                initialize();
              } catch (error) {
                reject(error);
                tx.abort();
              }
            };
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
        reject(request.error ?? new Error("record database upgrade failed"));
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

    upgraded?.close();
  }

  throw new Error(`could not open record database ${databaseName}: competing upgrade`);
}

export function createEnvelopeIdbStore<T extends Envelope>(
  options: EnvelopeIdbOptions<T>,
): EnvelopeStore<T> {
  const { databaseName, storeName, schema, peerKeyPath, checkVersion } = options;
  function checkStoredVersion(value: unknown): void {
    if (checkVersion) checkVersion(versionHeader.parse(value));
  }

  return {
    async get(id: string): Promise<T | null> {
      const db = await openDb(databaseName, storeName, peerKeyPath);
      try {
        return await new Promise<T | null>((resolve, reject) => {
          const tx = db.transaction(storeName, "readonly");
          tx.onabort = () => reject(tx.error ?? new Error("record transaction aborted"));
          tx.onerror = () => reject(tx.error ?? new Error("record transaction failed"));
          const request = tx.objectStore(storeName).get(id);
          request.onsuccess = () => {
            if (request.result === undefined) {
              resolve(null);
              return;
            }
            try {
              checkStoredVersion(request.result);
              resolve(schema.parse(request.result));
            } catch (error) {
              reject(error);
              tx.abort();
            }
          };
          request.onerror = () => tx.abort();
        });
      } finally {
        db.close();
      }
    },

    async put(record: T): Promise<void> {
      checkVersion?.(record);
      const parsed = schema.parse(record);
      const db = await openDb(databaseName, storeName, peerKeyPath);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          tx.onabort = () => reject(tx.error ?? new Error("record transaction aborted"));
          tx.onerror = () => reject(tx.error ?? new Error("record transaction failed"));
          tx.oncomplete = () => resolve();
          const store = tx.objectStore(storeName);
          const write = () => { store.put(parsed).onerror = () => tx.abort(); };
          if (!checkVersion) {
            write();
            return;
          }
          const existing = store.get(parsed.id);
          existing.onerror = () => tx.abort();
          existing.onsuccess = () => {
            try {
              if (existing.result !== undefined) checkStoredVersion(existing.result);
              write();
            } catch (error) {
              reject(error);
              tx.abort();
            }
          };
        });
      } finally {
        db.close();
      }
    },

    async list(listOptions?: { includeDeleted?: boolean }): Promise<T[]> {
      const db = await openDb(databaseName, storeName, peerKeyPath);
      try {
        return await new Promise<T[]>((resolve, reject) => {
          const tx = db.transaction(storeName, "readonly");
          tx.onabort = () => reject(tx.error ?? new Error("record transaction aborted"));
          tx.onerror = () => reject(tx.error ?? new Error("record transaction failed"));
          const rows: T[] = [];
          const request = tx.objectStore(storeName).index(ENVELOPE_INDEX_UPDATED_AT).openCursor(null, "prev");
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
              resolve(rows);
              return;
            }
            try {
              checkStoredVersion(cursor.value);
              const parsed = schema.parse(cursor.value);
              if (listOptions?.includeDeleted || parsed.deleted_at === null) rows.push(parsed);
              cursor.continue();
            } catch (error) {
              reject(error);
              tx.abort();
            }
          };
          request.onerror = () => tx.abort();
        });
      } finally {
        db.close();
      }
    },
  };
}
