import { IDBFactory } from "fake-indexeddb";
import { beforeEach, expect, it } from "vitest";
import { createIdbLychgateDirectoryStore } from "./directory.js";
import { parseLychgateTarget } from "./client.js";
import { openOrCreateDatabase } from "../storage/idb.js";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

it("persists independent lychgate targets across directory instances", async () => {
  const first = createIdbLychgateDirectoryStore("test-hubs");
  expect(await first.get()).toEqual([]);
  const targets = [parseLychgateTarget("https://example.com"), parseLychgateTarget("ab".repeat(32))];
  await first.set(targets);
  expect(await createIdbLychgateDirectoryStore("test-hubs").get()).toEqual(targets);
  expect(await createIdbLychgateDirectoryStore("other-hubs").get()).toEqual([]);
});

it("rejects corrupt persisted data rather than replacing it with an empty directory", async () => {
  const db = await openOrCreateDatabase("test-hubs", "directory");
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("directory", "readwrite");
    tx.objectStore("directory").put([{ type: "http", url: "http://untrusted.example" }], "targets");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  await expect(createIdbLychgateDirectoryStore("test-hubs").get()).rejects.toThrow();
});
