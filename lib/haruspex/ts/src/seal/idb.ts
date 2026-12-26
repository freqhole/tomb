import type { SealStore } from "./store.js";

// version 1: the seal_state store keyed by device. a later version adds its own block in
// onupgradeneeded, keyed on event.oldVersion.
const SEAL_DATABASE_VERSION = 1;
const STATES = "seal_state";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** a seal store in IndexedDB; the only seal file that touches it. */
export function createIndexedDbSealStore(databaseName: string): SealStore {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(databaseName, SEAL_DATABASE_VERSION);
    req.onupgradeneeded = (event) => {
      if (event.oldVersion < 1) req.result.createObjectStore(STATES, { keyPath: "device" });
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
      reject(req.error ?? new Error("failed to open seal database"));
    };
  });

  async function write(run: (states: IDBObjectStore) => void): Promise<void> {
    const tx = (await open()).transaction(STATES, "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("seal transaction aborted"));
    });
    run(tx.objectStore(STATES));
    await done;
  }

  return {
    async load(device) {
      const tx = (await open()).transaction(STATES, "readonly");
      const row = await request<{ state: Uint8Array } | undefined>(tx.objectStore(STATES).get(device));
      return row?.state;
    },
    save: (device, state, now) => write((states) => states.put({ device, state: state.slice(), updatedAt: now })),
    delete: (device) => write((states) => states.delete(device)),
  };
}
