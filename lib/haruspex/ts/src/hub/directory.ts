import { openOrCreateDatabase } from "../storage/indexeddb.js";
import { HubTargetsSchema, type HubDirectoryStore } from "./client.js";

export function createIdbHubDirectoryStore(databaseName = "haruspex.hubs"): HubDirectoryStore {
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
            reject(tx.error ?? new DOMException("hub directory read aborted", "AbortError"));
        });
        return HubTargetsSchema.parse(value === undefined ? [] : value);
      } finally {
        db.close();
      }
    },
    async set(targets) {
      const checked = HubTargetsSchema.parse(targets);
      const db = await openOrCreateDatabase(databaseName, storeName);
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(storeName, "readwrite");
          tx.objectStore(storeName).put(checked, "targets");
          tx.oncomplete = () => resolve();
          tx.onabort = () =>
            reject(tx.error ?? new DOMException("hub directory write aborted", "AbortError"));
        });
      } finally {
        db.close();
      }
    },
  };
}
