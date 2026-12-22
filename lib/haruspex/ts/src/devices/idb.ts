import { parsePeerKey } from "../identity/foundation/peer-key.js";
import type { DeviceOp, DeviceOpStore, IdentityRef } from "./ops.js";
import { admitDeviceOps, DeviceOpsOverQuota } from "./store.js";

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

  const adapter: DeviceOpStore = {
    async add(identity, ops, limits, verify) {
      const db = await open();
      for (;;) {
        const held = await adapter.list(identity);
        const known = new Set(held.map(({ id }) => id));
        const result = await admitDeviceOps(identity, held, ops, limits, verify);
        if (!result.accepted.some(({ id }) => !known.has(id))) return result;

        const tx = db.transaction(OPS, "readwrite");
        const store = tx.objectStore(OPS);
        const committed = await new Promise<boolean>((resolve, reject) => {
          let current = false;
          tx.oncomplete = () => resolve(current);
          tx.onabort = () => reject(tx.error ?? new Error("device operation transaction aborted"));
          const read = store.index(IDENTITY).getAllKeys(identity);
          // proof verification is async; commit only if its snapshot is still current in this transaction.
          read.onsuccess = () => {
            current = read.result.length === known.size && read.result.every((id) => typeof id === "string" && known.has(id));
            if (!current) return;
            for (const op of result.accepted) {
              if (!known.has(op.id)) {
                store.add(op);
                known.add(op.id);
              }
            }
          };
        });
        if (!committed) continue;
        for (const listener of listeners) listener(identity);
        return result;
      }
    },
    async put(identity, ops) {
      const { refused, invalid } = await adapter.add(identity, ops);
      if (refused.length) throw new DeviceOpsOverQuota(refused);
      if (invalid.length) throw new Error(`${invalid.length} invalid device operations`);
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
  return adapter;
}
