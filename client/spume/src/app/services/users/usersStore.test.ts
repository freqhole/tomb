import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeAppDB } from "../storage/db";
import {
  allowPeer,
  createUser,
  findUserByNodeId,
  getPeerNode,
  getUser,
  removePeerNode,
  upsertPeerNode,
} from "./usersStore";

describe("browser peer trust", () => {
  beforeEach(() => {
    closeAppDB();
    indexedDB = new IDBFactory();
  });
  afterEach(() => closeAppDB());

  it("preserves a user and their other node when removing one node", async () => {
    const user = await createUser({ username: "alice", role: "member" });
    await upsertPeerNode(user.id, "first");
    await upsertPeerNode(user.id, "second");
    await removePeerNode("first");
    expect(await findUserByNodeId("first")).toBeNull();
    expect(await getUser(user.id)).toEqual(user);
    expect(await findUserByNodeId("second")).toMatchObject({
      user_id: user.id,
      username: "alice",
      role: "member",
    });
    await removePeerNode("second");
    expect(await getUser(user.id)).toBeNull();
  });

  it("handles concurrent removals and missing nodes", async () => {
    const user = await createUser({ username: "alice", role: "viewer" });
    await upsertPeerNode(user.id, "first");
    await upsertPeerNode(user.id, "second");
    await Promise.all([
      removePeerNode("first"),
      removePeerNode("second"),
      removePeerNode("missing"),
    ]);
    expect(await getUser(user.id)).toBeNull();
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
    const node = await getPeerNode("first");
    if (node) expect(await findUserByNodeId("first")).toMatchObject({ user_id: node.user_id });
  });
});
