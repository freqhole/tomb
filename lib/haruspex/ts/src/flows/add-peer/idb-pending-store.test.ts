import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createPendingConnectionSchema,
  createPendingConnectionStore,
  type StoredPendingRemote,
} from "./idb-pending-store.js";

type Pending = StoredPendingRemote<"http" | "wasm">;

function pending(overrides: Partial<Pending> = {}): Pending {
  return {
    id: "old",
    peer_addr: "peer",
    transport: "wasm",
    stage: "knock_pending",
    created_at: 10,
    updated_at: 11,
    server_name: "server",
    server_description: null,
    server_version: null,
    server_image_data: null,
    server_image_type: null,
    knock_username: "alice",
    knock_message: null,
    error_message: null,
    ...overrides,
  };
}

describe("pending connection IndexedDB store", () => {
  let db: IDBDatabase;

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory();
    db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("existing-app", 1);
      request.onupgradeneeded = () => {
        createPendingConnectionSchema(request.result, "pending_remotes");
        createPendingConnectionSchema(request.result, "pending_remotes");
        const store = request.transaction!.objectStore("pending_remotes");
        store.createIndex("unique_name", "server_name", { unique: true });
        store.put(pending());
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  });

  afterEach(() => db.close());

  function makeStore() {
    return createPendingConnectionStore<Pending["transport"]>({
      openDatabase: async () => db,
      storeName: "pending_remotes",
      createId: () => "new",
    });
  }

  it("creates the host-compatible indexes without replacing an existing store", () => {
    const store = db.transaction("pending_remotes").objectStore("pending_remotes");
    expect(Array.from(store.indexNames)).toEqual([
      "by_created_at", "by_peer_addr", "by_stage", "unique_name",
    ]);
  });

  it("reads and updates existing records without changing their id or creation time", async () => {
    const store = makeStore();
    expect(await store.getByPeerAddr("peer")).toEqual(pending());
    const updated = await store.update("old", { stage: "knock_accepted", server_name: "new" });
    expect(updated).toMatchObject({
      id: "old", created_at: 10, stage: "knock_accepted", server_name: "new",
      knock_username: "alice",
    });
    expect(updated!.updated_at).toBeGreaterThan(11);
    expect(await store.get("old")).toEqual(updated);
    expect(await store.update("missing", { stage: "failed" })).toBeUndefined();
  });

  it("creates, lists and removes records by id or peer address", async () => {
    const store = makeStore();
    const { id: _id, created_at: _created, updated_at: _updated, ...input } =
      pending({ peer_addr: "other", transport: "http", server_name: "other server" });
    const created = await store.create(input);
    expect(created).toMatchObject({ ...input, id: "new" });
    expect(created.created_at).toBe(created.updated_at);
    expect(await store.list()).toHaveLength(2);
    await store.removeByPeerAddr("peer");
    expect(await store.get("old")).toBeUndefined();
    expect(await store.get("new")).toEqual(created);
    await store.remove("new");
    await store.removeByPeerAddr("missing");
    expect(await store.list()).toEqual([]);
  });

  it("serializes concurrent updates so neither patch is lost", async () => {
    const store = makeStore();
    await Promise.all([
      store.update("old", { stage: "failed" }),
      store.update("old", { error_message: "offline" }),
    ]);
    expect(await store.get("old")).toMatchObject({ stage: "failed", error_message: "offline" });
  });

  it("rejects if the host database does not contain the configured store", async () => {
    const store = createPendingConnectionStore({
      openDatabase: async () => db,
      storeName: "missing",
      createId: () => "id",
    });
    await expect(store.list()).rejects.toThrow();
  });

  it("reports a failed write rather than returning an uncommitted record", async () => {
    const store = makeStore();
    const { id: _id, created_at: _created, updated_at: _updated, ...input } =
      pending({ peer_addr: "other" });
    await expect(store.create(input)).rejects.toThrow();
    expect(await store.list()).toEqual([pending()]);
  });
});
