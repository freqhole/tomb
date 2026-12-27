import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  legacyFriendRecordId,
  peerKeyFriendRecordId,
  peerKeyFromLegacyIrohNodeId,
  type IrohNodeId,
  type LegacyIrohMigrationFact,
} from "../identity/index.js";
import { setupFakeIndexedDB } from "../testing/idb-harness.js";
import { bumpRev } from "./envelope.js";
import { createExtraCounter, ext } from "./extra.js";
import {
  createFriendEdgeStore,
  friendEdgeSchema,
  type FriendEdgeRecord,
} from "./friend-edge.js";

const extraFixture: {
  input: Record<string, unknown>;
  edit: Record<string, unknown>;
  expected: Record<string, unknown>;
} = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/record/friend-edge-extra.json", import.meta.url),
  "utf8",
));
const tombstoneFixture: {
  input: Record<string, unknown>;
  now: number;
  expected: Record<string, unknown>;
} = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/record/friend-edge-tombstone.json", import.meta.url),
  "utf8",
));

beforeEach(() => {
  setupFakeIndexedDB();
});

function cloneInput(input: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(input));
}

function openTestDb(name: string, version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => upgrade?.(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    tx.onerror = () => reject(tx.error);
  });
}

async function expectHostStoreUntouched(name: string, version: number): Promise<void> {
  const db = await openTestDb(name);
  expect(db.version).toBe(version);
  expect(Array.from(db.objectStoreNames)).toEqual(["friends"]);
  const tx = db.transaction("friends", "readonly");
  const store = tx.objectStore("friends");
  expect(store.keyPath).toBe("id");
  expect(Array.from(store.indexNames)).toEqual(["host_index"]);
  const row = store.get("host-row");
  await transactionDone(tx);
  expect(row.result).toEqual({ id: "host-row", owner: "host" });
  db.close();
}

describe("friend edge proof record", () => {
  it("preserves fixture extra and namespaced ext across edits", async () => {
    const store = createFriendEdgeStore({ databaseName: "extra-db", storeName: "friends" });
    const parsed = friendEdgeSchema().parse(extraFixture.input) as FriendEdgeRecord;
    await store.put(parsed);
    const edited = { ...parsed, alias: extraFixture.edit.alias as string };
    await store.put(edited);
    expect(await store.get(parsed.id)).toEqual(extraFixture.expected);
    expect(ext("skein", z.object({ v: z.number(), color: z.number() }))(await store.get(parsed.id)))
      .toEqual({ v: 1, color: 255 });
    expect(ext("missing", z.unknown())(await store.get(parsed.id))).toBeUndefined();
  });

  it("keeps tombstone rows and excludes them from default lists", async () => {
    const store = createFriendEdgeStore({ databaseName: "tombstone-db", storeName: "friends" });
    const parsed = friendEdgeSchema().parse(tombstoneFixture.input) as FriendEdgeRecord;
    const bumped = bumpRev(parsed, tombstoneFixture.now);
    bumped.deleted_at = tombstoneFixture.now;
    expect(bumped).toEqual(tombstoneFixture.expected);
    await store.put(bumped);
    expect(await store.get(bumped.id)).toEqual(tombstoneFixture.expected);
    expect(await store.list()).toEqual([]);
    expect(await store.list({ includeDeleted: true })).toEqual([tombstoneFixture.expected]);
  });

  it("refuses unsupported new, existing and tombstoned versions without changing the row", async () => {
    const databaseName = "future-edge-db";
    const store = createFriendEdgeStore({ databaseName, storeName: "friends" });
    const current = friendEdgeSchema().parse(extraFixture.input);
    const future = { ...current, v: 2, rev: 3 };
    const unsupported = { code: "unsupported_version", recordId: current.id };
    await expect(store.put(future)).rejects.toMatchObject(unsupported);
    expect(await store.get(current.id)).toBeNull();
    await store.put(current);

    const db = await openTestDb(databaseName);
    try {
      const seed = db.transaction("friends", "readwrite");
      seed.objectStore("friends").put(future);
      await transactionDone(seed);
      await expect(store.get(current.id)).rejects.toMatchObject(unsupported);
      await expect(store.list()).rejects.toMatchObject(unsupported);
      await expect(store.put({ ...current, rev: 4 })).rejects.toMatchObject(unsupported);
      await expect(store.put({ ...current, rev: 4, deleted_at: 9 })).rejects.toMatchObject(unsupported);
      const read = db.transaction("friends", "readonly");
      const row = read.objectStore("friends").get(current.id);
      await transactionDone(read);
      expect(row.result).toEqual(future);
    } finally {
      db.close();
    }
  });

  it("rejects mismatched peer status and accepts unknown key schemes", () => {
    const base = cloneInput(extraFixture.input);
    expect(friendEdgeSchema().safeParse({
      ...base,
      peer_key_status: "resolved",
      peer_key: null,
    }).success).toBe(false);
    expect(friendEdgeSchema().safeParse({
      ...base,
      peer_key_status: "resolved",
      peer_key: "ed25519-v1:aa",
    }).success).toBe(false);
    for (const peer_key of ["ab".repeat(32), `ed25519-v1:${"AB".repeat(32)}`]) {
      expect(friendEdgeSchema().safeParse({ ...base, peer_key_status: "resolved", peer_key }).success).toBe(false);
    }
    const unknown = friendEdgeSchema().parse({
      ...base,
      peer_key_status: "resolved",
      peer_key: "future-v1:aabb",
    });
    expect(unknown.peer_key).toBe("future-v1:aabb");
  });

  it("uses checked stable ids without changing legacy ids on resolution", () => {
    const iroh: IrohNodeId = { transport: "iroh", node_id: "node-abc" };
    const legacy = legacyFriendRecordId(iroh);
    expect(legacy).toEqual({ ok: true, record_id: "legacy:6e6f64652d616263" });

    const validIroh: IrohNodeId = { transport: "iroh", node_id: "ab".repeat(32) };
    const validLegacy = legacyFriendRecordId(validIroh);
    expect(validLegacy.ok).toBe(true);
    const fact: LegacyIrohMigrationFact = "legacy_ed25519_v1_verified";
    const migrated = peerKeyFromLegacyIrohNodeId(validIroh, fact);
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) throw new Error("migration helper failed");
    const stable = peerKeyFriendRecordId(migrated.peer_key);
    expect(stable.ok).toBe(true);
    if (!stable.ok) throw new Error("peer id helper failed");
    expect(stable.record_id).toMatch(/^peer:[0-9a-f]{64}$/);

    const legacyRecord = friendEdgeSchema().parse({
      ...cloneInput(extraFixture.input),
      id: "legacy:616e6f64652d616263",
      iroh_node_id: validIroh,
      peer_key: null,
      peer_key_status: "unresolved",
    });
    const promoted: FriendEdgeRecord = {
      ...legacyRecord,
      peer_key: migrated.peer_key,
      peer_key_status: "resolved",
    };
    expect(promoted.id).toBe("legacy:616e6f64652d616263");
    expect(promoted.iroh_node_id).toEqual(validIroh);
  });

  it("runs record bounds and drops a 65527-byte extra through the store", async () => {
    const bounds = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/record/bounds.json", import.meta.url),
      "utf8",
    )) as {
      base: Record<string, unknown>;
      cases: Array<{
        target: "extra" | "ext";
        kind: "bytes" | "depth";
        padding?: number;
        layers?: number;
        dropped: boolean;
      }>;
    };
    for (const vector of bounds.cases) {
      const bag = vector.kind === "bytes"
        ? { pad: "x".repeat(vector.padding!) }
        : (() => {
            let value: unknown = 0;
            for (let i = 0; i < vector.layers!; i++) value = [value];
            return { pad: value };
          })();
      const counter = createExtraCounter();
      const {
        future_field: _futureField,
        nested_future: _nestedFuture,
        ...base
      } = extraFixture.input;
      const input = vector.target === "extra"
        ? { ...base, ...bag }
        : { ...base, ext: bag };
      const parsed = friendEdgeSchema(counter).parse(input);
      expect(counter.dropped).toBe(vector.dropped ? 1 : 0);
      if (vector.target === "extra") {
        expect(Object.hasOwn(parsed, "pad")).toBe(!vector.dropped);
      } else {
        expect(parsed.ext).toEqual(vector.dropped ? {} : bag);
      }
    }

    const counter = createExtraCounter();
    const store = createFriendEdgeStore({
      databaseName: "bounds-db",
      storeName: "friends",
      schema: friendEdgeSchema(counter),
    });
    const parsed = friendEdgeSchema(counter).parse({
      ...extraFixture.input,
      pad: "x".repeat(65527),
    });
    await store.put(parsed);
    const stored = await store.get(parsed.id);
    expect(stored && Object.hasOwn(stored, "pad")).toBe(false);
    expect(counter.dropped).toBeGreaterThanOrEqual(1);
  });

  it("preserves larger app data and rejects reads under a smaller limit", async () => {
    const schema = friendEdgeSchema({ maxBytes: 70_000 });
    const options = { databaseName: "custom-bounds-db", storeName: "friends" };
    const larger = createFriendEdgeStore({ ...options, schema });
    const original = schema.parse({ ...extraFixture.input, pad: "x".repeat(65_527) });
    await larger.put(original);
    expect(await larger.get(original.id)).toEqual(original);

    const smaller = createFriendEdgeStore({
      ...options,
      schema: friendEdgeSchema({ maxBytes: 65_536 }),
    });
    await expect(smaller.get(original.id)).rejects.toThrow(z.ZodError);
    await expect(smaller.list()).rejects.toThrow(z.ZodError);
    await expect(smaller.put({ ...original, alias: "changed" })).rejects.toThrow(z.ZodError);
    const defaultStore = createFriendEdgeStore(options);
    await expect(defaultStore.get(original.id)).rejects.toThrow(z.ZodError);
    await expect(defaultStore.put(original)).rejects.toThrow(z.ZodError);
    expect(await larger.get(original.id)).toEqual(original);
  });

  it("creates keyPath and indexes and lists in updated_at descending order", async () => {
    const store = createFriendEdgeStore({ databaseName: "index-db", storeName: "friends" });
    const low = friendEdgeSchema().parse({ ...extraFixture.input, id: "low", updated_at: 100 });
    const mid = friendEdgeSchema().parse({ ...extraFixture.input, id: "mid", updated_at: 200 });
    const high = friendEdgeSchema().parse({ ...extraFixture.input, id: "high", updated_at: 300 });
    await Promise.all([store.put(low), store.put(mid), store.put(high)]);
    expect((await store.list()).map(record => record.id)).toEqual(["high", "mid", "low"]);

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("index-db");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const storeInfo = db.transaction("friends", "readonly").objectStore("friends");
    expect(storeInfo.keyPath).toBe("id");
    expect(storeInfo.indexNames.contains("by_updated_at")).toBe(true);
    expect(storeInfo.indexNames.contains("by_peer")).toBe(true);
    expect(storeInfo.index("by_updated_at").keyPath).toBe("updated_at");
    expect(storeInfo.index("by_updated_at").unique).toBe(false);
    expect(storeInfo.index("by_peer").keyPath).toBe("peer_key");
    expect(storeInfo.index("by_peer").unique).toBe(false);
    db.close();
  });

  it("rejects a host-owned store with the wrong keyPath without modification", async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("host-db", 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("friends", { keyPath: "hostKey" });
      };
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });
    const store = createFriendEdgeStore({ databaseName: "host-db", storeName: "friends" });
    await expect(store.put(friendEdgeSchema().parse(extraFixture.input))).rejects.toThrow(
      "unmarked record store",
    );

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("host-db");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const hostStore = db.transaction("friends", "readonly").objectStore("friends");
    expect(hostStore.keyPath).toBe("hostKey");
    db.close();
  });

  it("rejects a compatible-looking unmarked host store without changing its rows or schema", async () => {
    const db = await openTestDb("unmarked-db", 1, upgrade => {
      const store = upgrade.createObjectStore("friends", { keyPath: "id" });
      store.createIndex("host_index", "owner");
      store.put({ id: "host-row", owner: "host" });
    });
    db.close();
    const store = createFriendEdgeStore({ databaseName: "unmarked-db", storeName: "friends" });
    await expect(store.put(friendEdgeSchema().parse(extraFixture.input))).rejects.toThrow(
      "unmarked record store",
    );
    await expectHostStoreUntouched("unmarked-db", 1);
  });

  it.each([undefined, { key: "record-v1", version: 99 }])(
    "rejects a missing or invalid private marker without changing host data",
    async marker => {
      const db = await openTestDb("bad-marker-db", 1, upgrade => {
        const store = upgrade.createObjectStore("friends", { keyPath: "id" });
        store.put({ id: "host-row", owner: "host" });
        const privateStore = upgrade.createObjectStore("friends__haruspex_record_v1", { keyPath: "key" });
        if (marker) privateStore.put(marker);
      });
      db.close();
      const store = createFriendEdgeStore({ databaseName: "bad-marker-db", storeName: "friends" });
      await expect(store.put(friendEdgeSchema().parse(extraFixture.input))).rejects.toThrow(
        /record (private store|marker)/,
      );
      const reopened = await openTestDb("bad-marker-db");
      expect(reopened.version).toBe(1);
      const tx = reopened.transaction(["friends", "friends__haruspex_record_v1"], "readonly");
      const active = tx.objectStore("friends");
      expect(active.indexNames.length).toBe(0);
      const hostRow = active.get("host-row");
      const markerRow = tx.objectStore("friends__haruspex_record_v1").get("record-v1");
      await transactionDone(tx);
      expect(hostRow.result).toEqual({ id: "host-row", owner: "host" });
      expect(markerRow.result).toEqual(marker);
      reopened.close();
    },
  );

  it("rejects an unmarked store created by a competing upgrade after the probe", async () => {
    const db = await openTestDb("race-db", 1);
    db.close();
    const originalOpen = indexedDB.open.bind(indexedDB);
    let injected = false;
    const spy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
      if (name === "race-db" && version === 2 && !injected) {
        injected = true;
        const host = originalOpen(name, version);
        host.onupgradeneeded = () => {
          const store = host.result.createObjectStore("friends", { keyPath: "id" });
          store.createIndex("host_index", "owner");
          store.put({ id: "host-row", owner: "host" });
        };
        host.onsuccess = () => host.result.close();
      }
      return originalOpen(name, version);
    });
    try {
      const store = createFriendEdgeStore({ databaseName: "race-db", storeName: "friends" });
      await expect(store.put(friendEdgeSchema().parse(extraFixture.input))).rejects.toThrow(
        "unmarked record store",
      );
      expect(injected).toBe(true);
    } finally {
      spy.mockRestore();
    }
    await expectHostStoreUntouched("race-db", 2);
  });

  it.each([
    ["by_updated_at", "updated_at", true],
    ["by_updated_at", "wrong", false],
    ["by_peer", "peer_key", true],
    ["by_peer", "wrong", false],
  ] as const)("rejects an incompatible owned %s index", async (indexName, keyPath, unique) => {
    const db = await openTestDb("bad-index-db", 1, upgrade => {
      const store = upgrade.createObjectStore("friends", { keyPath: "id" });
      store.createIndex(indexName, keyPath, { unique });
      upgrade.createObjectStore("friends__haruspex_record_v1", { keyPath: "key" })
        .put({ key: "record-v1", version: 1 });
    });
    db.close();
    const store = createFriendEdgeStore({ databaseName: "bad-index-db", storeName: "friends" });
    await expect(store.put(friendEdgeSchema().parse(extraFixture.input))).rejects.toThrow(
      "incompatible record index schema",
    );
    const reopened = await openTestDb("bad-index-db");
    const active = reopened.transaction("friends").objectStore("friends");
    expect(reopened.version).toBe(1);
    expect(active.index(indexName).keyPath).toBe(keyPath);
    expect(active.index(indexName).unique).toBe(unique);
    expect(active.indexNames.length).toBe(1);
    reopened.close();
  });

  it("allows concurrent first opens to retain writes", async () => {
    const first = createFriendEdgeStore({ databaseName: "concurrent-db", storeName: "friends" });
    const second = createFriendEdgeStore({ databaseName: "concurrent-db", storeName: "friends" });
    const a = friendEdgeSchema().parse({ ...extraFixture.input, id: "a" });
    const b = friendEdgeSchema().parse({ ...extraFixture.input, id: "b" });
    await Promise.all([first.put(a), second.put(b)]);
    expect((await first.list()).map(record => record.id).sort()).toEqual(["a", "b"]);
  });
});
