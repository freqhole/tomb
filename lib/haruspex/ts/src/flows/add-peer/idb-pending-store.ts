import type { PendingRemote } from "./types.js";

export type StoredPendingRemote<Transport extends string = string> =
  Omit<PendingRemote, "transport"> & {
    transport: Transport;
    created_at: number;
    updated_at: number;
  };

export function createPendingConnectionSchema(db: IDBDatabase, storeName: string): void {
  if (db.objectStoreNames.contains(storeName)) return;
  const store = db.createObjectStore(storeName, { keyPath: "id" });
  store.createIndex("by_peer_addr", "peer_addr");
  store.createIndex("by_stage", "stage");
  store.createIndex("by_created_at", "created_at");
}

export function createPendingConnectionStore<Transport extends string>(options: {
  openDatabase: () => Promise<IDBDatabase>;
  storeName: string;
  createId: () => string;
}) {
  type Record = StoredPendingRemote<Transport>;
  type Input = Omit<Record, "id" | "created_at" | "updated_at">;
  type Patch = Partial<Omit<Record, "id" | "created_at">>;

  async function transaction<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore, setResult: (result: T) => void) => void,
  ): Promise<T> {
    const db = await options.openDatabase();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(options.storeName, mode);
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error("pending connection transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("pending connection transaction failed"));
      operation(tx.objectStore(options.storeName), (value) => {
        result = value;
      });
    });
  }

  return {
    async create(input: Input): Promise<Record> {
      const now = Date.now();
      const record: Record = { ...input, id: options.createId(), created_at: now, updated_at: now };
      return transaction("readwrite", (store, setResult) => {
        store.put(record);
        setResult(record);
      });
    },
    list(): Promise<Record[]> {
      return transaction("readonly", (store, setResult) => {
        const request = store.getAll();
        request.onsuccess = () => setResult(request.result as Record[]);
      });
    },
    get(id: string): Promise<Record | undefined> {
      return transaction("readonly", (store, setResult) => {
        const request = store.get(id);
        request.onsuccess = () => setResult(request.result as Record | undefined);
      });
    },
    getByPeerAddr(peerAddr: string): Promise<Record | undefined> {
      return transaction("readonly", (store, setResult) => {
        const request = store.index("by_peer_addr").get(peerAddr);
        request.onsuccess = () => setResult(request.result as Record | undefined);
      });
    },
    update(id: string, patch: Patch): Promise<Record | undefined> {
      return transaction("readwrite", (store, setResult) => {
        const request = store.get(id);
        request.onsuccess = () => {
          const current = request.result as Record | undefined;
          if (!current) {
            setResult(undefined);
            return;
          }
          const updated: Record = { ...current, ...patch, updated_at: Date.now() };
          store.put(updated);
          setResult(updated);
        };
      });
    },
    remove(id: string): Promise<void> {
      return transaction("readwrite", (store) => {
        store.delete(id);
      });
    },
    removeByPeerAddr(peerAddr: string): Promise<void> {
      return transaction("readwrite", (store) => {
        const request = store.index("by_peer_addr").openCursor(peerAddr);
        request.onsuccess = () => request.result?.delete();
      });
    },
  };
}
