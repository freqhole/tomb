import { IDBFactory } from "fake-indexeddb";
import { beforeEach, expect, it } from "vitest";
import { createIdbHubDirectoryStore } from "./directory.js";
import { parseHubTarget } from "./client.js";
import { openOrCreateDatabase } from "../storage/indexeddb.js";

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

it("persists independent hub targets across directory instances", async () => {
  const first = createIdbHubDirectoryStore("test-hubs");
  expect(await first.get()).toEqual([]);
  const targets = [parseHubTarget("https://example.com"), parseHubTarget("ab".repeat(32))];
  await first.set(targets);
  expect(await createIdbHubDirectoryStore("test-hubs").get()).toEqual(targets);
  expect(await createIdbHubDirectoryStore("other-hubs").get()).toEqual([]);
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
  await expect(createIdbHubDirectoryStore("test-hubs").get()).rejects.toThrow();
});
