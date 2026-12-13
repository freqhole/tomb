import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createUserAdmin, type UserAdminClient } from "./user-admin.js";

type Client = UserAdminClient<string, string, string, string>;

function client(name: string): Client {
  return {
    listUsers: vi.fn(async () => [name]),
    listPeers: vi.fn(async () => [`${name}-peer`]),
    listKnocks: vi.fn(async () => [`${name}-knock`]),
    listInvites: vi.fn(async () => [`${name}-invite`]),
    updateRole: vi.fn(async () => {}),
    deleteUser: vi.fn(async () => {}),
    hardDeleteUser: vi.fn(async () => {}),
    restoreUser: vi.fn(async () => {}),
    generateAccountLink: vi.fn(async () => "link-code"),
    generateInvite: vi.fn(async () => {}),
    revokeInvite: vi.fn(async () => {}),
    revokeAllInvites: vi.fn(async () => {}),
    updateInviteRole: vi.fn(async () => {}),
    removePeer: vi.fn(async () => {}),
    restorePeer: vi.fn(async () => {}),
    hardDeletePeer: vi.fn(async () => {}),
  };
}

describe("user administration", () => {
  it("loads the selected target and refreshes the relevant list after mutations", async () => {
    await createRoot(async (dispose) => {
      const state = createUserAdmin<string, string, string, string>();
      const target = client("alice");
      await state.selectTarget(target);
      expect(state.users()).toEqual(["alice"]);
      expect(state.peers()).toEqual(["alice-peer"]);
      expect(state.knocks()).toEqual(["alice-knock"]);
      expect(state.invites()).toEqual(["alice-invite"]);

      await state.updateRole("alice", "admin");
      expect(target.updateRole).toHaveBeenCalledWith("alice", "admin");
      expect(target.listUsers).toHaveBeenCalledTimes(2);
      expect(await state.generateAccountLink("alice")).toBe("link-code");
      expect(target.listInvites).toHaveBeenCalledTimes(2);
      await state.removePeer("alice", "node");
      expect(target.removePeer).toHaveBeenCalledWith("alice", "node");
      expect(target.listPeers).toHaveBeenCalledTimes(2);
      dispose();
    });
  });

  it("does not display or act on late results from a previous target", async () => {
    await createRoot(async (dispose) => {
      const state = createUserAdmin<string, string, string, string>();
      const old = client("old");
      let finishDelete!: () => void;
      old.deleteUser = vi.fn(() => new Promise<void>((resolve) => (finishDelete = resolve)));
      await state.selectTarget(old);
      const deletion = state.deleteUser("old");
      const next = client("new");
      await state.selectTarget(next);
      finishDelete();
      await deletion;
      expect(state.users()).toEqual(["new"]);
      expect(old.listUsers).toHaveBeenCalledTimes(1);
      expect(next.deleteUser).not.toHaveBeenCalled();
      dispose();
    });
  });

  it("discards an old target's delayed list response", async () => {
    await createRoot(async (dispose) => {
      const state = createUserAdmin<string, string, string, string>();
      const old = client("old");
      let finishList!: (users: string[]) => void;
      old.listUsers = vi.fn(() => new Promise<string[]>((resolve) => (finishList = resolve)));
      const loading = state.selectTarget(old);
      await state.selectTarget(client("new"));
      finishList(["old"]);
      await loading;
      expect(state.users()).toEqual(["new"]);
      expect(state.loading()).toBe(false);
      dispose();
    });
  });

  it("reports failed list and mutation operations without fabricating success", async () => {
    await createRoot(async (dispose) => {
      const state = createUserAdmin<string, string, string, string>();
      const target = client("alice");
      target.listKnocks = vi.fn(async () => {
        throw new Error("knocks unavailable");
      });
      await state.selectTarget(target);
      expect(state.error()).toBe("knocks unavailable");
      expect(state.peers()).toEqual(["alice-peer"]);
      target.generateAccountLink = vi.fn(async () => {
        throw new Error("not authorized");
      });
      expect(await state.generateAccountLink("alice")).toBeUndefined();
      expect(state.error()).toBe("not authorized");
      expect(target.listInvites).toHaveBeenCalledTimes(1);
      dispose();
    });
  });
});
