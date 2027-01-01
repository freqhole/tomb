/** Existing host records may contain app-specific fields and legacy formats. */
export interface StoredConnection {
  remote_id: string;
  is_active: boolean;
  last_connected_at: number | null;
  updated_at: number;
}

export function createSavedConnectionSchema(db: IDBDatabase, storeName: string): void {
  if (db.objectStoreNames.contains(storeName)) return;
  const store = db.createObjectStore(storeName, { keyPath: "remote_id" });
  store.createIndex("by_name", "name");
  store.createIndex("by_is_active", "is_active");
  store.createIndex("by_created_at", "created_at");
}

export function createSavedConnectionStore<T extends StoredConnection>(options: {
  openDatabase: () => Promise<IDBDatabase>;
  storeName: string;
  parse: (value: unknown) => T | undefined;
}) {
  async function transaction<R>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore, setResult: (result: R) => void) => void,
  ): Promise<R> {
    const db = await options.openDatabase();
    return new Promise<R>((resolve, reject) => {
      const tx = db.transaction(options.storeName, mode);
      let result: R;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error("saved connection transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("saved connection transaction failed"));
      operation(tx.objectStore(options.storeName), (value) => {
        result = value;
      });
    });
  }

  return {
    async list(): Promise<T[]> {
      const records = await transaction<unknown[]>("readonly", (store, setResult) => {
        const request = store.getAll();
        request.onsuccess = () => setResult(request.result);
      });
      return records.map(options.parse).filter((record): record is T => record !== undefined);
    },
    async get(id: string): Promise<T | undefined> {
      const record = await transaction<unknown>("readonly", (store, setResult) => {
        const request = store.get(id);
        request.onsuccess = () => setResult(request.result);
      });
      return options.parse(record);
    },
    put(record: T): Promise<void> {
      return transaction("readwrite", (store) => {
        store.put(record);
      });
    },
    remove(id: string): Promise<void> {
      return transaction("readwrite", (store) => {
        store.delete(id);
      });
    },
    markActive(id: string): Promise<void> {
      return transaction("readwrite", (store) => {
        const now = Date.now();
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          const raw: unknown = cursor.value;
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            store.transaction.abort();
            return;
          }
          const record = raw as Record<string, unknown>;
          if (record.remote_id === id) {
            cursor.update({ ...record, is_active: true, last_connected_at: now, updated_at: now });
          } else if (record.is_active) {
            cursor.update({ ...record, is_active: false, updated_at: now });
          }
          cursor.continue();
        };
      });
    },
  };
}
