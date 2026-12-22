import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { DeviceOp, DeviceOpStore, IdentityRef } from "./ops.js";
import { checkDeviceOpBatch } from "./store.js";

const OPS = "device_ops";
const IDENTITY = "identity";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** a dedicated database, versioned independently of the other stores. */
export function createIndexedDbDeviceOpStore(databaseName: string): DeviceOpStore {
  const listeners = new Set<Parameters<NonNullable<DeviceOpStore["subscribe"]>>[0]>();
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(databaseName, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(OPS, { keyPath: "id" }).createIndex(IDENTITY, "statement.identity");
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        opened = undefined;
      };
      resolve(db);
    };
    req.onerror = () => {
      opened = undefined;
      reject(req.error ?? new Error("failed to open device operation database"));
    };
  });

  return {
    async put(identity, ops) {
      checkDeviceOpBatch(identity, ops);
      if (ops.length === 0) return;
      const tx = (await open()).transaction(OPS, "readwrite");
      const store = tx.objectStore(OPS);
      let changed = false;
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("device operation transaction aborted"));
        try {
          for (const op of ops) {
            const insert = store.add(op);
            insert.onsuccess = () => { changed = true; };
            insert.onerror = (event) => {
              // the only uniqueness constraint is the primary id; keep the first copy.
              if (insert.error?.name === "ConstraintError") event.preventDefault();
            };
          }
        } catch (error) {
          tx.abort();
          reject(error);
        }
      });
      if (changed) for (const listener of listeners) listener(identity);
    },
    async list(identity) {
      const store = (await open()).transaction(OPS).objectStore(OPS);
      return request<DeviceOp[]>(store.index(IDENTITY).getAll(identity));
    },
    async identities() {
      const store = (await open()).transaction(OPS).objectStore(OPS);
      const cursor = store.index(IDENTITY).openKeyCursor(undefined, "nextunique");
      return new Promise<IdentityRef[]>((resolve, reject) => {
        const keys: IdentityRef[] = [];
        cursor.onerror = () => reject(cursor.error);
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) {
            resolve(keys);
          } else {
            const key = typeof row.key === "string" ? parsePeerKey(row.key) : null;
            if (!key?.ok) {
              reject(new Error("invalid stored device operation identity"));
              return;
            }
            keys.push(key.peer_key);
            row.continue();
          }
        };
      });
    },
    subscribe(changed) {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  };
}
