import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeAppDB, initAppDB } from "../storage/db";
import { STORE_USERS, STORE_USER_PEER_NODES, type User, type UserPeerNode } from "../storage/types";
import { allowPeer, findUserByNodeId, removePeerNode } from "./usersStore";

async function seedExistingUser(): Promise<User> {
  const db = await initAppDB();
  const user: User = {
    id: "existing-user",
    username: "alice",
    role: "member",
    api_key: null,
    created_at: 1,
    updated_at: 1,
    deleted_at: null,
    haruspex_user_id: null,
    metadata: "existing metadata",
  };
  await db.put(STORE_USERS, user);
  for (const node_id of ["first", "second"]) {
    const node: UserPeerNode = {
      node_id,
      user_id: user.id,
      instance_name: null,
      metadata: null,
      created_at: 1,
      last_seen_at: null,
      deleted_at: null,
    };
    await db.put(STORE_USER_PEER_NODES, node);
  }
  return user;
}

describe("browser peer trust", () => {
  beforeEach(() => {
    closeAppDB();
    indexedDB = new IDBFactory();
  });
  afterEach(() => closeAppDB());

  it("preserves a user and their other node when removing one node", async () => {
    const user = await seedExistingUser();
    const db = await initAppDB();
    await removePeerNode("first");
    expect(await findUserByNodeId("first")).toBeNull();
    expect(await db.get(STORE_USERS, user.id)).toEqual(user);
    expect(await findUserByNodeId("second")).toMatchObject({
      user_id: user.id,
      username: "alice",
      role: "member",
    });
    await removePeerNode("second");
    expect(await db.get(STORE_USERS, user.id)).toBeUndefined();
  });

  it("handles concurrent removals and missing nodes", async () => {
    const user = await seedExistingUser();
    const db = await initAppDB();
    await Promise.all([
      removePeerNode("first"),
      removePeerNode("second"),
      removePeerNode("missing"),
    ]);
    expect(await db.get(STORE_USERS, user.id)).toBeUndefined();
    expect(await findUserByNodeId("first")).toBeNull();
    expect(await findUserByNodeId("second")).toBeNull();
  });

  it("keeps new same-name peers separate, without changing another peer's role", async () => {
    const first = await allowPeer("first", "alice", "admin");
    const second = await allowPeer("second", "alice", "viewer");
    expect(second.user_id).not.toBe(first.user_id);
    expect(await findUserByNodeId("first")).toMatchObject({
      user_id: first.user_id,
      role: "admin",
    });
    expect(await findUserByNodeId("second")).toMatchObject({
      user_id: second.user_id,
      role: "viewer",
    });
    const again = await allowPeer("second", "alice updated", "member");
    expect(again).toMatchObject({
      user_id: second.user_id,
      username: "alice updated",
      role: "member",
    });
    expect(await findUserByNodeId("first")).toMatchObject({ username: "alice", role: "admin" });
  });

  it("does not leave an orphan node when trust and removal race", async () => {
    await allowPeer("first", "alice", "viewer");
    await Promise.all([removePeerNode("first"), allowPeer("first", "alice", "member")]);
    const node = (await (await initAppDB()).get(STORE_USER_PEER_NODES, "first")) as
      UserPeerNode | undefined;
    if (node) expect(await findUserByNodeId("first")).toMatchObject({ user_id: node.user_id });
  });
});
