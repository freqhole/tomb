import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createIdbPeerTrustStore,
  createPeerTrustSchema,
  type StoredPeerNode,
  type StoredPeerUser,
} from "./idb-peer-trust-store.js";

type User = StoredPeerUser & { role: "admin" | "viewer"; app_data: string };
type Node = StoredPeerNode & { app_data: string };

describe("peer trust IndexedDB store", () => {
  let db: IDBDatabase;
  let nextId = 0;

  beforeEach(async () => {
    globalThis.indexedDB = new IDBFactory();
    nextId = 0;
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("existing-app", 1);
      request.onupgradeneeded = () => {
        createPeerTrustSchema(request.result, "users", "nodes");
        createPeerTrustSchema(request.result, "users", "nodes");
        request.transaction!.objectStore("nodes").createIndex("unique_name", "instance_name", {
          unique: true,
        });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  });
  afterEach(() => db.close());

  function makeStore(name: string | null = null) {
    return createIdbPeerTrustStore<User, Node>({
      openDatabase: async () => db,
      userStoreName: "users",
      nodeStoreName: "nodes",
      createUser: (username, role, now) => ({
        id: `user-${++nextId}`,
        username,
        role,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        app_data: "user data",
      }),
      createNode: (node_id, user_id, now) => ({
        node_id,
        user_id,
        instance_name: name,
        created_at: now,
        last_seen_at: null,
        deleted_at: null,
        app_data: "node data",
      }),
    });
  }

  it("keeps same-name peers separate and preserves host fields on retry", async () => {
    const store = makeStore();
    const first = await store.allowPeer("first", "alice", "admin");
    const second = await store.allowPeer("second", "alice", "viewer");
    expect(first.user_id).not.toBe(second.user_id);
    await store.allowPeer("second", "renamed", "admin");
    expect(await store.findUserByNodeId("first")).toMatchObject({
      role: "admin",
      username: "alice",
    });
    expect(await store.listPeerNodesWithUsers()).toHaveLength(2);
    const tx = db.transaction(["users", "nodes"]);
    const user = tx.objectStore("users").get(second.user_id);
    const node = tx.objectStore("nodes").get("second");
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    expect(user.result).toMatchObject({ app_data: "user data", username: "renamed" });
    expect(node.result).toMatchObject({ app_data: "node data", user_id: second.user_id });
  });

  it("rolls back user creation when writing the node fails", async () => {
    const store = makeStore("same name");
    const first = await store.allowPeer("first", "alice", "viewer");
    await expect(store.allowPeer("second", "bob", "viewer")).rejects.toThrow();
    expect(await store.findUserByNodeId("second")).toBeNull();
    expect(await store.listPeerNodesWithUsers()).toMatchObject([{ user_id: first.user_id }]);
    const request = db.transaction("users").objectStore("users").getAll();
    const users = await new Promise<User[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as User[]);
      request.onerror = () => reject(request.error);
    });
    expect(users).toHaveLength(1);
  });
});
