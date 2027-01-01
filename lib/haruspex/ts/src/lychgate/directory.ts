import { openOrCreateDatabase } from "../storage/idb.js";
import { LychgateTargetsSchema, type LychgateDirectoryStore } from "./client.js";

export function createIdbLychgateDirectoryStore(databaseName = "haruspex.hubs"): LychgateDirectoryStore {
  const storeName = "directory";
  return {
    async get() {
      const db = await openOrCreateDatabase(databaseName, storeName);
      try {
        const value = await new Promise<unknown>((resolve, reject) => {
          const tx = db.transaction(storeName, "readonly");
          const request = tx.objectStore(storeName).get("targets");
          let result: unknown;
          request.onsuccess = () => {
            result = request.result;
          };
          tx.oncomplete = () => resolve(result);
          tx.onabort = () =>
            reject(tx.error ?? new DOMException("lychgate directory read aborted", "AbortError"));
        });
        return LychgateTargetsSchema.parse(value === undefined ? [] : value);
      } finally {
        db.close();
      }
    },
    async set(targets) {
      const checked = LychgateTargetsSchema.parse(targets);
      const db = await openOrCreateDatabase(databaseName, storeName);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          tx.objectStore(storeName).put(checked, "targets");
          tx.oncomplete = () => resolve();
          tx.onabort = () =>
            reject(tx.error ?? new DOMException("lychgate directory write aborted", "AbortError"));
        });
      } finally {
        db.close();
      }
    },
  };
}
