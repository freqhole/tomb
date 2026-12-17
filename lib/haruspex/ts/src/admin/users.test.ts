import { describe, expect, it, vi } from "vitest";
import { adminUserAdminClient, adminUserOps } from "./users.js";
import type { AdminDispatch } from "./dispatch.js";

function dispatchWith(results: Record<string, unknown>) {
  const dispatchOrThrow = vi.fn(async (command: string) => results[command] ?? null);
  return { dispatch: { dispatchOrThrow } as AdminDispatch, dispatchOrThrow };
}

const user = {
  id: "u1",
  username: "alice",
  role: "member",
  created_at: 1,
  updated_at: 1,
  deleted_at: null,
  haruspex_user_id: null,
};

describe("adminUserOps", () => {
  it("lists users with the deleted toggle and validates the rows", async () => {
    const { dispatch, dispatchOrThrow } = dispatchWith({ users_list: [user] });
    expect(await adminUserOps(dispatch).listUsers({ includeDeleted: true })).toEqual([user]);
    expect(dispatchOrThrow).toHaveBeenCalledWith("users_list", { include_deleted: true });
    await expect(
      adminUserOps(dispatchWith({ users_list: [{ id: 1 }] }).dispatch).listUsers(),
    ).rejects.toThrow();
  });

  it("returns the generated codes and the account-link code", async () => {
    const { dispatch, dispatchOrThrow } = dispatchWith({
      invites_generate: { codes: [{ code: "a-1" }, { code: "b-2" }] },
      users_generate_account_link: { code: "link-9" },
    });
    const ops = adminUserOps(dispatch);
    expect(await ops.generateInvites({ count: 2, role: "member" })).toEqual(["a-1", "b-2"]);
    expect(dispatchOrThrow).toHaveBeenCalledWith("invites_generate", {
      count: 2,
      word_count: undefined,
      role: "member",
      expires_hours: undefined,
    });
    expect(await ops.generateAccountLink("u1")).toBe("link-9");
  });

  it("sends role, peer and delete commands in the wire shape", async () => {
    const { dispatch, dispatchOrThrow } = dispatchWith({});
    const ops = adminUserOps(dispatch);
    await ops.updateRole("u1", "admin");
    await ops.removePeer("u1", "n1");
    await ops.hardDeletePeer("n1");
    expect(dispatchOrThrow).toHaveBeenCalledWith("users_update_role", {
      user_id: "u1",
      role: "admin",
    });
    expect(dispatchOrThrow).toHaveBeenCalledWith("peers_remove", { user_id: "u1", node_id: "n1" });
    expect(dispatchOrThrow).toHaveBeenCalledWith("peers_hard_delete", { node_id: "n1" });
    expect(await ops.revokeAllInvites()).toBe(0);
  });

  it("allows a peer and reports whether it created the account", async () => {
    const { dispatch } = dispatchWith({
      peers_allow: { user_id: "u2", username: "pi", node_id: "n", created_user: true },
    });
    expect(await adminUserOps(dispatch).allowPeer({ nodeId: "n", username: "pi" })).toEqual({
      userId: "u2",
      username: "pi",
      createdUser: true,
    });
  });
});

describe("adminUserAdminClient", () => {
  it("fits the user-admin hook: lists and invite generation use the options", async () => {
    const { dispatch, dispatchOrThrow } = dispatchWith({
      users_list: [user],
      invites_generate: { codes: [{ code: "x" }] },
    });
    const client = adminUserAdminClient(dispatch, { includeDeleted: true, inviteRole: "viewer" });
    expect(await client.listUsers()).toEqual([user]);
    await client.generateInvite();
    expect(dispatchOrThrow).toHaveBeenCalledWith("users_list", { include_deleted: true });
    expect(dispatchOrThrow).toHaveBeenCalledWith(
      "invites_generate",
      expect.objectContaining({ role: "viewer" }),
    );
  });
});
