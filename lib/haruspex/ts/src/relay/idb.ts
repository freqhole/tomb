import {
  boundLocator, checkAdmission, checkBinding, checkRelayPut, heldExpiry, oldestFirst, replaces, tallyRelayHeld,
} from "./policy.js";
import type { PeerKey } from "../identity/index.js";
import type { UnixMillis } from "../social/core/primitives.js";
import type {
  RelayItem, RelayPolicy, RelayPutResult, RelayRefusal, RelaySlotBinding, RelayStore, RelayTarget,
} from "./ports.js";

// version 1: the relay_items store keyed by id, with indexes for target order, handing peer and
// expiry. version 2: relay_items keyed by [target, id] with suite and slot, and relay_slots, the
// write-key bindings keyed by [kind, locator]. version 3 retains bindings until item expiry.
// version 4 adds relay_forgotten, the devices that signed a relay-forget, keyed by device.
// a later version adds its own block in
// onupgradeneeded, keyed on event.oldVersion.
const RELAY_DATABASE_VERSION = 4;
const ITEMS = "relay_items";
const SLOTS = "relay_slots";
const FORGOTTEN = "relay_forgotten";

type ItemKey = [RelayTarget, string];
type StoredSlot = RelaySlotBinding & { readonly expiresAt: UnixMillis };
/** a held request copy keeps who deposited it, for the admission caps. */
type StoredItem = RelayItem & { readonly admission?: { readonly app: string; readonly applicant: PeerKey } };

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
      if (event.oldVersion < 3) {
        const slots = req.transaction!.objectStore(SLOTS);
        slots.createIndex("expiresAt", "expiresAt");
        if (event.oldVersion >= 2) {
          const items = req.transaction!.objectStore(ITEMS);
          const cursor = slots.openCursor();
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (row === null) return;
            const binding = row.value as RelaySlotBinding;
            const held = items.index("target").getAll(targetRange(binding.locator));
            held.onsuccess = () => {
              const expiresAt = (held.result as RelayItem[])
                .filter((item) => item.kind === binding.kind)
                .reduce((latest, item) => Math.max(latest, item.expiresAt), 0);
              row.update({ ...binding, expiresAt });
              row.continue();
            };
          };
        }
      }
      if (event.oldVersion < 4) db.createObjectStore(FORGOTTEN);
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

  async function write<T>(
    run: (items: IDBObjectStore, slots: IDBObjectStore, forgotten: IDBObjectStore) => Promise<T>,
  ): Promise<T> {
    const tx = (await open()).transaction([ITEMS, SLOTS, FORGOTTEN], "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("relay transaction aborted"));
    });
    const result = await run(tx.objectStore(ITEMS), tx.objectStore(SLOTS), tx.objectStore(FORGOTTEN));
    await done;
    return result;
  }

  async function heldFor(target: RelayTarget): Promise<RelayItem[]> {
    const tx = (await open()).transaction(ITEMS, "readonly");
    return request<RelayItem[]>(tx.objectStore(ITEMS).index("target").getAll(targetRange(target)));
  }

  /** deletes items without removing their retained bindings. */
  function drop(items: IDBObjectStore, gone: readonly ItemKey[]): number {
    for (const key of gone) items.delete(key);
    return gone.length;
  }

  const dropWhere = (index: string, query: IDBValidKey | IDBKeyRange, gone: (held: RelayItem) => boolean) =>
    write(async (items) => {
      const held = await request(items.index(index).getAll(query)) as RelayItem[];
      return drop(items, held.filter(gone).map(keyOf));
    });

  const sweep = <T>(now: UnixMillis, result: (keys: ItemKey[]) => T) => write(async (items, slots) => {
    const keys = await request(items.index("expiresAt").getAllKeys(IDBKeyRange.upperBound(now))) as ItemKey[];
    drop(items, keys);
    const expired = await request(slots.index("expiresAt").getAllKeys(IDBKeyRange.upperBound(now)));
    for (const key of expired) slots.delete(key);
    return result(keys);
  });

  // assumption: the caps need every held item's size, so a put reads the whole store; fine
  // at the default caps (1000 items), an index of running totals is the fix if that grows.
  async function putIn(
    items: IDBObjectStore, item: RelayItem, policy: RelayPolicy, proof: RelayRefusal | undefined, anySender: boolean,
    admission?: StoredItem["admission"],
  ): Promise<RelayPutResult> {
    const held = await request(items.getAll()) as StoredItem[];
    const checked = admission === undefined ? undefined : checkAdmission(
      held.flatMap((other) => other.admission === undefined ? [] : [{ ...other, ...other.admission }]),
      item, admission.app, admission.applicant,
    );
    if (checked !== undefined) return checked;
    const result = checkRelayPut(item, policy, tallyRelayHeld(held, item, anySender), proof);
    if (result.kind === "stored") {
      for (const other of held) if (replaces(item, other, anySender)) items.delete(keyOf(other));
      items.add({ ...item, expiresAt: heldExpiry(item, policy), ...(admission !== undefined && { admission }) });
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
    remove: (target, ids) => write(async (items) => {
      drop(items, ids.map((id): ItemKey => [target, id]));
    }),
    async ofKinds(kinds, limit) {
      if (limit <= 0 || kinds.length === 0) return [];
      const tx = (await open()).transaction(ITEMS, "readonly");
      const held = await request<RelayItem[]>(tx.objectStore(ITEMS).getAll());
      return held.filter((item) => kinds.includes(item.kind)).sort(oldestFirst).slice(0, limit);
    },
    retract: (handedBy, ids) => dropWhere("handedBy", handedBy, (held) => ids.includes(held.id)),
    purge: ({ target, handedBy }) =>
      dropWhere("target", targetRange(target), (held) => handedBy === undefined || held.handedBy === handedBy),
    forget: (device, kinds) => write(async (items, _, forgotten) => {
      forgotten.put(true, device);
      const held = await request(items.index("target").getAll(targetRange(device))) as RelayItem[];
      return drop(items, held.filter((item) => kinds.includes(item.kind)).map(keyOf));
    }),
    async forgotten(device) {
      const tx = (await open()).transaction(FORGOTTEN, "readonly");
      return await request(tx.objectStore(FORGOTTEN).count(device)) > 0;
    },
    expire: (now) => sweep(now, (keys) => keys.length),
    expireIds: (now) => sweep(now, (keys) => keys.map(([, id]) => id)),
    bindAndPut: (item, proof, policy) => write(async (items, slots) => {
      const locator = boundLocator(item);
      let bound = await request(slots.get([item.kind, locator])) as StoredSlot | undefined;
      if (bound !== undefined && bound.expiresAt <= item.receivedAt) {
        slots.delete([item.kind, locator]);
        bound = undefined;
      }
      const binding = checkBinding(bound, proof, item, policy);
      const result = await putIn(items, item, policy, "refused" in binding ? binding.refused : undefined, true);
      if (result.kind === "stored" && "writePub" in binding) {
        const updated: StoredSlot = {
          kind: item.kind, locator, writePub: binding.writePub, seq: proof.seq, updatedAt: item.receivedAt,
          expiresAt: heldExpiry(item, policy),
        };
        slots.put(updated);
      }
      return result;
    }),
    retractSlot: (kind, locator, slot, expectedWritePub, seq, now) => write(async (items, slots) => {
      const key = [kind, locator];
      const bound = await request(slots.get(key)) as StoredSlot | undefined;
      if (bound === undefined) return 0;
      if (bound.expiresAt <= now) {
        slots.delete(key);
        return 0;
      }
      if (bound.writePub !== expectedWritePub || seq <= bound.seq) return 0;
      slots.put({ ...bound, seq });
      const held = await request(items.index("target").getAll(targetRange(locator))) as RelayItem[];
      return drop(items, held.filter((item) => item.kind === kind && item.slot === slot).map(keyOf));
    }),
    async slot(kind, locator) {
      const tx = (await open()).transaction(SLOTS, "readonly");
      const bound = await request<StoredSlot | undefined>(tx.objectStore(SLOTS).get([kind, locator]));
      if (bound === undefined) return undefined;
      const { expiresAt: _, ...binding } = bound;
      return binding;
    },
    putAdmission: (item, policy, app, applicant) =>
      write((items) => putIn(items, item, policy, undefined, false, { app, applicant })),
  };
}
