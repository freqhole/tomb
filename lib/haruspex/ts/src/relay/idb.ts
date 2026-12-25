import {
  boundLocator, checkBinding, checkRelayPut, heldExpiry, replaces, tallyRelayHeld,
} from "./policy.js";
import type { UnixMillis } from "../social/core/primitives.js";
import type {
  RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, RelaySlotBinding, RelayStore, RelayTarget,
} from "./ports.js";

// version 1: the relay_items store keyed by id, with indexes for target order, handing peer and
// expiry. version 2: relay_items keyed by [target, id] with suite and slot, and relay_slots, the
// write-key bindings keyed by [kind, locator]. a later version adds its own block in
// onupgradeneeded, keyed on event.oldVersion.
const RELAY_DATABASE_VERSION = 2;
const ITEMS = "relay_items";
const SLOTS = "relay_slots";

type ItemKey = [RelayTarget, string];

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// [target] sorts before [target, receivedAt, id] and [target, []] after it (arrays sort last).
const targetRange = (target: RelayTarget) => IDBKeyRange.bound([target], [target, []]);
const keyOf = ({ target, id }: RelayItem): ItemKey => [target, id];

function createItems(db: IDBDatabase, keyPath: string | string[]): IDBObjectStore {
  const items = db.createObjectStore(ITEMS, { keyPath });
  items.createIndex("target", ["target", "receivedAt", "id"]);
  items.createIndex("handedBy", "handedBy");
  items.createIndex("expiresAt", "expiresAt");
  return items;
}

/** a relay store in IndexedDB; the only relay file that touches it. */
export function createIndexedDbRelayStore(databaseName: string): RelayStore {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(databaseName, RELAY_DATABASE_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (event.oldVersion < 1) createItems(db, "id");
      if (event.oldVersion < 2) {
        // rekey by [target, id]: copy the version 1 rows (suite none, no slot) into a new store.
        const rows = req.transaction!.objectStore(ITEMS).getAll();
        rows.onsuccess = () => {
          db.deleteObjectStore(ITEMS);
          const items = createItems(db, ["target", "id"]);
          for (const row of rows.result as RelayItem[]) items.add({ ...row, suite: row.suite ?? "none" });
        };
        db.createObjectStore(SLOTS, { keyPath: ["kind", "locator"] });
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

  async function write<T>(run: (items: IDBObjectStore, slots: IDBObjectStore) => Promise<T>): Promise<T> {
    const tx = (await open()).transaction([ITEMS, SLOTS], "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("relay transaction aborted"));
    });
    const result = await run(tx.objectStore(ITEMS), tx.objectStore(SLOTS));
    await done;
    return result;
  }

  async function heldFor(target: RelayTarget): Promise<RelayItem[]> {
    const tx = (await open()).transaction(ITEMS, "readonly");
    return request<RelayItem[]>(tx.objectStore(ITEMS).index("target").getAll(targetRange(target)));
  }

  /** deletes `gone`, then every binding whose last item went with them; returns how many items went. */
  async function drop(items: IDBObjectStore, slots: IDBObjectStore, gone: readonly ItemKey[]): Promise<number> {
    for (const key of gone) items.delete(key);
    for (const { kind, locator } of await request(slots.getAll()) as RelaySlotBinding[]) {
      const held = await request(items.index("target").getAll(targetRange(locator))) as RelayItem[];
      if (!held.some((item) => item.kind === kind)) slots.delete([kind, locator]);
    }
    return gone.length;
  }

  const dropWhere = (index: string, query: IDBValidKey | IDBKeyRange, gone: (held: RelayItem) => boolean) =>
    write(async (items, slots) => {
      const held = await request(items.index(index).getAll(query)) as RelayItem[];
      return drop(items, slots, held.filter(gone).map(keyOf));
    });

  const sweep = <T>(now: UnixMillis, result: (keys: ItemKey[]) => T) => write(async (items, slots) => {
    const keys = await request(items.index("expiresAt").getAllKeys(IDBKeyRange.upperBound(now))) as ItemKey[];
    await drop(items, slots, keys);
    return result(keys);
  });

  // assumption (CHAT): the caps need every held item's size, so a put reads the whole store; fine
  // at the default caps (1000 items), an index of running totals is the fix if that grows.
  async function putIn(
    items: IDBObjectStore, item: RelayItem, policy: RelayPolicy, proof: RelayRefusal | undefined, anySender: boolean,
  ): Promise<RelayPutResult> {
    const held = await request(items.getAll()) as RelayItem[];
    const result = checkRelayPut(item, policy, tallyRelayHeld(held, item, anySender), proof);
    if (result.kind === "stored") {
      for (const other of held) if (replaces(item, other, anySender)) items.delete(keyOf(other));
      items.add({ ...item, expiresAt: heldExpiry(item, policy) });
    }
    return result;
  }

  return {
    put: (item, policy) => write((items) => putIn(items, item, policy, undefined, false)),
    async forTarget(target, limit) {
      if (limit <= 0) return [];
      const tx = (await open()).transaction(ITEMS, "readonly");
      return request<RelayItem[]>(tx.objectStore(ITEMS).index("target").getAll(targetRange(target), limit));
    },
    get: async (target, ids) => (await heldFor(target)).filter((held) => ids.includes(held.id)),
    async list(target, after, limit) {
      const held = await heldFor(target);
      const start = held.findIndex((item) => item.id === after) + 1;
      return held.slice(start, start + Math.max(limit, 0));
    },
    remove: (target, ids) => write(async (items, slots) => {
      await drop(items, slots, ids.map((id): ItemKey => [target, id]));
    }),
    retract: (handedBy, ids) => dropWhere("handedBy", handedBy, (held) => ids.includes(held.id)),
    purge: ({ target, handedBy }) =>
      dropWhere("target", targetRange(target), (held) => handedBy === undefined || held.handedBy === handedBy),
    expire: (now) => sweep(now, (keys) => keys.length),
    expireIds: (now) => sweep(now, (keys) => keys.map(([, id]) => id)),
    bindAndPut: (item, proof, policy) => write(async (items, slots) => {
      const locator = boundLocator(item);
      const bound = await request(slots.get([item.kind, locator])) as RelaySlotBinding | undefined;
      const binding = checkBinding(bound, proof, item, policy);
      const result = await putIn(items, item, policy, "refused" in binding ? binding.refused : undefined, true);
      if (result.kind === "stored" && "writePub" in binding) {
        const updated: RelaySlotBinding = {
          kind: item.kind, locator, writePub: binding.writePub, seq: proof.seq, updatedAt: item.receivedAt,
        };
        slots.put(updated);
      }
      return result;
    }),
    async slot(kind, locator) {
      const tx = (await open()).transaction(SLOTS, "readonly");
      return request<RelaySlotBinding | undefined>(tx.objectStore(SLOTS).get([kind, locator]));
    },
  };
}
