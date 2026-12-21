import { checkRelayPut, heldExpiry } from "./policy.js";
import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";
import type { RelayItem, RelayStore } from "./ports.js";

// version 1: the relay_items store keyed by id, with indexes for target order, handing peer and
// expiry. a later version adds its own block in onupgradeneeded, keyed on event.oldVersion.
const RELAY_DATABASE_VERSION = 1;
const ITEMS = "relay_items";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// [target] sorts before [target, receivedAt, id] and [target, []] after it (arrays sort last).
const targetRange = (target: PeerKey) => IDBKeyRange.bound([target], [target, []]);

/** a relay store in IndexedDB; the only relay file that touches it. */
export function createIndexedDbRelayStore(databaseName: string): RelayStore {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(databaseName, RELAY_DATABASE_VERSION);
    req.onupgradeneeded = (event) => {
      if (event.oldVersion < 1) {
        const items = req.result.createObjectStore(ITEMS, { keyPath: "id" });
        items.createIndex("target", ["target", "receivedAt", "id"]);
        items.createIndex("handedBy", "handedBy");
        items.createIndex("expiresAt", "expiresAt");
      }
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
      reject(req.error ?? new Error("failed to open relay database"));
    };
  });

  async function write<T>(run: (items: IDBObjectStore) => Promise<T>): Promise<T> {
    const tx = (await open()).transaction(ITEMS, "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("relay transaction aborted"));
    });
    const result = await run(tx.objectStore(ITEMS));
    await done;
    return result;
  }

  const sweep = <T>(now: UnixMillis, result: (keys: string[]) => T) => write(async (items) => {
    // the primary key is RelayItem.id, even when read through the expiry index.
    const keys = await request(items.index("expiresAt").getAllKeys(IDBKeyRange.upperBound(now))) as string[];
    for (const key of keys) items.delete(key);
    return result(keys);
  });

  return {
    put: (item, policy) => write(async (items) => {
      const [existing, total, fromPeer, forTarget] = await Promise.all([
        request(items.getKey(item.id)),
        request(items.count()),
        request(items.index("handedBy").count(item.handedBy)),
        request(items.index("target").count(targetRange(item.target))),
      ]);
      const result = checkRelayPut(item, policy, {
        duplicate: existing !== undefined,
        total,
        fromPeer,
        forTarget,
      });
      if (result.kind === "stored") items.add({ ...item, expiresAt: heldExpiry(item, policy) });
      return result;
    }),
    async forTarget(target, limit) {
      if (limit <= 0) return [];
      const tx = (await open()).transaction(ITEMS, "readonly");
      return request<RelayItem[]>(tx.objectStore(ITEMS).index("target").getAll(targetRange(target), limit));
    },
    remove: (ids) => write(async (items) => {
      for (const id of ids) items.delete(id);
    }),
    expire: (now) => sweep(now, (keys) => keys.length),
    expireIds: (now) => sweep(now, (keys) => keys),
  };
}
