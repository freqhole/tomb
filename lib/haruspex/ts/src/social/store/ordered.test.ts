import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { parsePeerKey } from "../../identity/index.js";
import type { SocialSnapshot, SocialStore } from "../core/contracts.js";
import type { OrderedEntry, OrderedPage } from "../core/ordered.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import { createIndexedDbSocialStore } from "./idb.js";
import { createMemorySocialStore } from "./memory.js";

const parsed = parsePeerKey("ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
if (!parsed.ok) throw new Error("invalid test peer key");
const localPeer = parsed.peer_key;

const snapshot: SocialSnapshot = {
  localPeer,
  policy: defaultSocialPolicy(),
  edges: [],
  pendingRequests: [],
  outboundRequests: [],
  relayedRequests: [],
  relayedOutcomes: [],
  rateWindows: [],
  relayItems: [],
  appGrants: [],
  groupMemberships: null,
};

let databases = 0;
const adapters: readonly [string, () => SocialStore][] = [
  ["memory", () => createMemorySocialStore(snapshot)],
  ["indexeddb", () => createIndexedDbSocialStore(`ordered-${databases++}`, snapshot)],
];

const entry = (id: string, at: number): OrderedEntry => ({ id, at, value: { text: id } });
const ids = (entries: readonly OrderedEntry[]) => entries.map((one) => one.id);

describe.each(adapters)("ordered entries (%s)", (_, open) => {
  async function seeded(): Promise<SocialStore> {
    const store = open();
    const tx = await store.begin();
    // written out of order, two at the same time, and one in another stream.
    for (const [id, at] of [["c", 30], ["a", 10], ["e", 50], ["b", 20], ["d", 30]] as const) {
      expect(await tx.putOrdered("chat_message", "t1", entry(id, at))).toBe(true);
    }
    await tx.putOrdered("chat_message", "t2", entry("x", 25));
    await tx.commit();
    return store;
  }

  async function page(store: SocialStore, request: OrderedPage) {
    const tx = await store.begin();
    const found = await tx.pageOrdered("chat_message", "t1", request);
    await tx.rollback();
    return ids(found);
  }

  it("pages newest first by time then id, before and after a cursor", async () => {
    const store = await seeded();
    expect(await page(store, { limit: 2 })).toEqual(["e", "d"]);
    expect(await page(store, { before: { at: 30, id: "d" }, limit: 2 })).toEqual(["c", "b"]);
    expect(await page(store, { before: { at: 20, id: "b" }, limit: 5 })).toEqual(["a"]);
    expect(await page(store, { before: { at: 10, id: "a" }, limit: 5 })).toEqual([]);
    expect(await page(store, { after: { at: 10, id: "a" }, limit: 2 })).toEqual(["c", "b"]);
    expect(await page(store, { after: { at: 30, id: "c" }, limit: 5 })).toEqual(["e", "d"]);
  });

  it("keeps the first write of an id and survives a reopen of the transaction", async () => {
    const store = await seeded();
    const tx = await store.begin();
    expect(await tx.putOrdered("chat_message", "t1", { id: "a", at: 99, value: "again" })).toBe(false);
    expect(await tx.putOrdered("chat_message", "t1", entry("f", 60))).toBe(true);
    expect(ids(await tx.pageOrdered("chat_message", "t1", { limit: 1 }))).toEqual(["f"]);
    await tx.rollback();
    expect(await page(store, { limit: 10 })).toEqual(["e", "d", "c", "b", "a"]);
  });

  it("replaces values in place, including pending inserts, and rolls back replacements", async () => {
    const store = await seeded();
    const tx = await store.begin();
    expect(await tx.replaceOrdered("chat_message", "t1", "a", { text: "edited" })).toBe(true);
    expect(await tx.replaceOrdered("chat_message", "t1", "missing", "unknown")).toBe(false);
    expect(await tx.replaceOrdered("chat_message", "t2", "a", "wrong stream")).toBe(false);
    expect(await tx.putOrdered("chat_message", "t1", entry("f", 60))).toBe(true);
    expect(await tx.replaceOrdered("chat_message", "t1", "f", "pending")).toBe(true);
    expect(await tx.putOrdered("chat_message", "t1", entry("a", 99))).toBe(false);
    expect(await tx.pageOrdered("chat_message", "t1", { limit: 10 })).toEqual([
      { id: "f", at: 60, value: "pending" }, entry("e", 50), entry("d", 30), entry("c", 30),
      entry("b", 20), { id: "a", at: 10, value: { text: "edited" } },
    ]);
    await tx.commit();

    const rollback = await store.begin();
    expect(await rollback.replaceOrdered("chat_message", "t1", "a", "rolled back")).toBe(true);
    expect((await rollback.pageOrdered("chat_message", "t1", { before: { at: 20, id: "b" }, limit: 1 }))[0])
      .toEqual({ id: "a", at: 10, value: "rolled back" });
    await rollback.rollback();

    const read = await store.begin();
    expect(await read.pageOrdered("chat_message", "t1", { limit: 10 })).toEqual([
      { id: "f", at: 60, value: "pending" }, entry("e", 50), entry("d", 30), entry("c", 30),
      entry("b", 20), { id: "a", at: 10, value: { text: "edited" } },
    ]);
    expect(await read.pageOrdered("chat_message", "t2", { limit: 10 })).toEqual([entry("x", 25)]);
    await read.rollback();
  });

  it("does not commit a stale replacement over a newer transaction", async () => {
    const store = await seeded();
    const stale = await store.begin();
    const winner = await store.begin();
    await stale.pageOrdered("chat_message", "t1", { limit: 10 });
    expect(await stale.replaceOrdered("chat_message", "t1", "a", "stale")).toBe(true);
    expect(await winner.replaceOrdered("chat_message", "t1", "a", "winner")).toBe(true);
    await winner.commit();
    await expect(stale.commit()).rejects.toMatchObject({ code: "conflict" });
    await stale.rollback();
    const read = await store.begin();
    expect((await read.pageOrdered("chat_message", "t1", { before: { at: 20, id: "b" }, limit: 1 }))[0])
      .toEqual({ id: "a", at: 10, value: "winner" });
    await read.rollback();
  });

  it("refuses a page limit out of bounds", async () => {
    const store = await seeded();
    const tx = await store.begin();
    await expect(tx.pageOrdered("chat_message", "t1", { limit: 0 })).rejects.toThrow();
    await tx.rollback();
  });
});
