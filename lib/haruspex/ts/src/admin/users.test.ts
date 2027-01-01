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

  it("accepts omitted optional fields from generated admin row schemas", async () => {
    const userWithOmittedDeletedAt = {
      id: user.id,
      username: user.username,
      role: user.role,
      created_at: user.created_at,
      updated_at: user.updated_at,
      haruspex_user_id: user.haruspex_user_id,
    };
    const peerWithOmittedOptionalFields = {
      user_id: "u1",
      node_id: "n1",
      created_at: 1,
      username: "alice",
      role: "member",
    };
    const inviteWithOmittedOptionalFields = {
      code: "invite",
      code_type: "invite",
      grants_role: "member",
      created_at: 1,
      is_active: true,
    };
    const dispatch = dispatchWith({
      users_list: [userWithOmittedDeletedAt],
      peers_list_all: [peerWithOmittedOptionalFields],
      invites_list: [inviteWithOmittedOptionalFields],
    }).dispatch;
    const ops = adminUserOps(dispatch);
    expect(await ops.listUsers()).toEqual([userWithOmittedDeletedAt]);
    expect(await ops.listPeers()).toEqual([peerWithOmittedOptionalFields]);
    expect(await ops.listInvites()).toEqual([inviteWithOmittedOptionalFields]);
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
  it("lists pending knocks by default and all knocks when requested", async () => {
    const { dispatch, dispatchOrThrow } = dispatchWith({});
    await adminUserAdminClient(dispatch).listKnocks();
    expect(dispatchOrThrow).toHaveBeenLastCalledWith("knocks_list", undefined);
    await adminUserAdminClient(dispatch, { includeAllKnocks: true }).listKnocks();
    expect(dispatchOrThrow).toHaveBeenLastCalledWith("knocks_list_all", undefined);
  });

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
      { count: undefined, word_count: undefined, role: "viewer", expires_hours: undefined },
    );
  });
});
