import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { createIndexedDbAvatarStore } from "./idb.js";
import { createMemoryAvatarStore } from "./memory.js";
import { avatarHash } from "./value.js";

describe.each([
  ["memory", createMemoryAvatarStore],
  ["IndexedDB", () => createIndexedDbAvatarStore("avatars")],
])("%s avatar store", (_name, create) => {
  afterEach(() => { delete (globalThis as { indexedDB?: IDBFactory }).indexedDB; });

  it("stores, reads and deletes verified data; rejects a mismatched hash", async () => {
    globalThis.indexedDB = new IDBFactory();
    const store = create();
    const data = "data:image/png;base64,AA==";
    const hash = avatarHash(data);
    await store.put(hash, data);
    expect(await store.get(hash)).toBe(data);
    expect(await store.keys()).toEqual([hash]);
    await expect(store.put(hash, "data:image/png;base64,AQ==")).rejects.toThrow("invalid avatar data");
    await store.delete(hash);
    expect(await store.get(hash)).toBeUndefined();
    expect(await store.keys()).toEqual([]);
  });
});
