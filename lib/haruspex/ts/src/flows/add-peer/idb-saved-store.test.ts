import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSavedConnectionSchema,
  createSavedConnectionStore,
  type StoredConnection,
} from "./idb-saved-store.js";

type Connection = StoredConnection & { name: string };

function record(id: string, active: boolean, updatedAt: number): Connection {
  return {
    remote_id: id,
    name: id,
    is_active: active,
    last_connected_at: null,
    updated_at: updatedAt,
  };
}

function parse(value: unknown): Connection | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<Connection>;
  if (
    typeof row.remote_id !== "string" ||
    typeof row.name !== "string" ||
    typeof row.is_active !== "boolean" ||
    typeof row.updated_at !== "number" ||
    !(row.last_connected_at === null || typeof row.last_connected_at === "number")
  ) {
    return undefined;
  }
  return row as Connection;
}

describe("saved connection IndexedDB store", () => {
  let db: IDBDatabase;

  async function open(name: string, uniqueUpdates = false): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        createSavedConnectionSchema(request.result, "remotes");
        createSavedConnectionSchema(request.result, "remotes");
        const store = request.transaction!.objectStore("remotes");
        if (uniqueUpdates) store.createIndex("unique_update", "updated_at", { unique: true });
        store.put({ ...record("one", true, 1), extra: "preserved" });
        store.put(record("two", false, 2));
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory();
    db = await open("existing-app");
  });
  afterEach(() => db.close());

  function makeStore() {
    return createSavedConnectionStore({
      openDatabase: async () => db,
      storeName: "remotes",
      parse,
    });
  }

  it("uses the existing schema and supports read, write and removal", async () => {
    const indexes = db.transaction("remotes").objectStore("remotes").indexNames;
    expect(Array.from(indexes)).toEqual(["by_created_at", "by_is_active", "by_name"]);
    const store = makeStore();
    expect(await store.get("one")).toMatchObject({ ...record("one", true, 1), extra: "preserved" });
    expect(await store.get("missing")).toBeUndefined();
    await store.put(record("three", false, 3));
    expect(await store.list()).toHaveLength(3);
    await store.remove("three");
    expect(await store.get("three")).toBeUndefined();
  });

  it("switches the active row atomically without discarding host fields", async () => {
    const store = makeStore();
    await store.markActive("two");
    expect(await store.get("one")).toMatchObject({ is_active: false, extra: "preserved" });
    expect(await store.get("two")).toMatchObject({
      is_active: true,
      last_connected_at: expect.any(Number),
    });
  });

  it("rolls back the whole switch when a write fails", async () => {
    db.close();
    db = await open("constraints", true);
    const store = makeStore();
    await expect(store.markActive("two")).rejects.toThrow();
    expect(await store.get("one")).toMatchObject(record("one", true, 1));
    expect(await store.get("two")).toEqual(record("two", false, 2));
  });

  it("surfaces parser and database errors", async () => {
    const broken = createSavedConnectionStore<Connection>({
      openDatabase: async () => db,
      storeName: "remotes",
      parse: () => {
        throw new Error("invalid record");
      },
    });
    await expect(broken.list()).rejects.toThrow("invalid record");
    const missing = createSavedConnectionStore({
      openDatabase: async () => db,
      storeName: "missing",
      parse,
    });
    await expect(missing.list()).rejects.toThrow();
  });
});
