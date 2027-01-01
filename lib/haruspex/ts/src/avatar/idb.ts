import type { AvatarStore } from "./ports.js";
import { isAvatarHash, validAvatarData } from "./value.js";

export function createIndexedDbAvatarStore(databaseName: string): AvatarStore {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("avatars"); };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opened = undefined; };
      resolve(db);
    };
    request.onerror = () => {
      opened = undefined;
      reject(request.error ?? new Error("failed to open avatar database"));
    };
  });

  async function transaction<T>(
    mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const tx = (await open()).transaction("avatars", mode);
    const request = run(tx.objectStore("avatars"));
    const result = await new Promise<T>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("avatar request failed"));
    });
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("avatar transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("avatar transaction failed"));
    });
    return result;
  }

  return {
    async get(hash) {
      if (!isAvatarHash(hash)) throw new Error("invalid avatar hash");
      const value: unknown = await transaction("readonly", (store) => store.get(hash.toLowerCase()));
      if (value !== undefined && (typeof value !== "string" || !validAvatarData(hash, value))) {
        throw new Error("invalid stored avatar data");
      }
      return value;
    },
    async put(hash, data) {
      if (!validAvatarData(hash, data)) throw new Error("invalid avatar data");
      await transaction("readwrite", (store) => store.put(data, hash.toLowerCase()));
    },
    async delete(hash) {
      if (!isAvatarHash(hash)) throw new Error("invalid avatar hash");
      await transaction("readwrite", (store) => store.delete(hash.toLowerCase()));
    },
    async keys() {
      return (await transaction("readonly", (store) => store.getAllKeys())).filter(isAvatarHash);
    },
  };
}
