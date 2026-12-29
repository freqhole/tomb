import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { AdminDispatch } from "../../admin/dispatch.js";
import type { KnockRow } from "../../admin/knocks.js";
import type { KnockStore, KnockTransport } from "../../knock/types.js";
import { createAppHostDirectory, type AppHost } from "./app-directory.js";
import { withDirectFriendTrust, type AppDirectory } from "../ui/apps/app-directory.js";

const knock: KnockRow = {
  id: "k1", node_id: "node-agnes", username: "agnes", message: "let me in", status: "pending", created_at: 1_700_000_000,
};

/** a tiny app host: answers the admin commands from in-memory rows and records every call. */
function fakeApp() {
  const users = [
    { id: "u1", username: "nancy", role: "root", created_at: 1, updated_at: 1, haruspex_user_id: "id-nancy" },
    { id: "u2", username: "rollo", role: "member", created_at: 1, updated_at: 1 },
    { id: "u3", username: "gone", role: "member", created_at: 1, updated_at: 1, deleted_at: 5 },
  ];
  let knocks: KnockRow[] = [knock, { ...knock, id: "k0", status: "rejected" }];
  const info = { name: "freqhole", description: "music", image_blob_id: "blob" };
  const calls: [string, unknown][] = [];
  const dispatchOrThrow = vi.fn(async (command: string, args?: unknown) => {
    calls.push([command, args]);
    switch (command) {
      case "server_info": return info;
      case "server_get_image_thumbnail": return { data: "iVBORw0KGgo" };
      case "users_list": return users;
      case "knocks_list": return knocks;
      case "knocks_accept":
      case "knocks_reject":
        knocks = knocks.filter(row => row.id !== (args as { knock_id: string }).knock_id);
        return null;
      case "users_update_role": return null;
      case "server_update_info": Object.assign(info, args); return null;
      case "server_update_image": return null;
      case "users_delete": throw Object.assign(new Error("boom"), { response: { errors: [{ detail: "cannot remove the last admin" }] } });
      default: throw new Error(`unexpected ${command}`);
    }
  });
  return { dispatch: { dispatchOrThrow } as AdminDispatch, calls };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe("createAppHostDirectory", () => {
  it("adds a positive friend signal only for two directly matching canonical keys", () => {
    const requesterNode = "ab".repeat(32);
    const friendIdentity = `ed25519-v1:${"cd".repeat(32)}`;
    const person = (id: string) => ({ id, name: id, initials: "X", tone: "pink" as const, description: "" });
    const directory: AppDirectory = {
      apps: [{
        id: "freqhole",
        name: "freqhole",
        access: "admin",
        knocks: [{ id: "knock-match", person: person(requesterNode) }],
      }],
    };

    expect(withDirectFriendTrust(directory, [person(`ed25519-v1:${requesterNode}`)])
      .apps[0]?.knocks?.[0]?.trust).toEqual({ friend: true });
    expect(withDirectFriendTrust(directory, [person(friendIdentity)])
      .apps[0]?.knocks?.[0]?.trust).toBeUndefined();
  });

  it("preserves existing trust signals while adding a direct confirmed friend match", () => {
    const requesterKey = `ed25519-v1:${"ab".repeat(32)}`;
    const person = (id: string) => ({ id, name: "agnes", initials: "A", tone: "pink" as const, description: "" });
    const directory: AppDirectory = {
      apps: [{
        id: "freqhole", name: "freqhole", access: "admin",
        knocks: [{ id: "k1", person: person(requesterKey), trust: { apps: ["skein"] } }],
      }],
    };
    expect(withDirectFriendTrust(directory, [person(requesterKey)]).apps[0]?.knocks?.[0]?.trust)
      .toEqual({ apps: ["skein"], friend: true });
  });

  it("shows an administered app from its admin commands and acts through them", async () => {
    const app = fakeApp();
    const hosts: AppHost[] = [{ id: "freqhole", name: "placeholder", admin: app.dispatch }];
    const directory = createRoot(() => createAppHostDirectory({ hosts }));
    await settle();

    const [view] = directory.apps;
    expect(view).toMatchObject({ id: "freqhole", name: "freqhole", description: "music", access: "admin" });
    expect(view?.icon).toBe("data:image/png;base64,iVBORw0KGgo");
    expect(view?.members?.map(member => [member.person.id, member.person.name, member.role]))
      .toEqual([["id-nancy", "nancy", "admin"], ["u2", "rollo", "member"]]);
    expect(view?.knocks).toEqual([expect.objectContaining({
      id: "k1", message: "let me in", receivedAt: 1_700_000_000_000, person: expect.objectContaining({ id: "node-agnes", name: "agnes" }),
    })]);

    directory.onKnockDecision?.("freqhole", "k1", "approve");
    directory.onMemberRole?.("freqhole", "u2", "admin");
    directory.onUpdate?.("freqhole", { name: "freqhole two", description: "more music", icon: "data:image/png;base64,AAA" });
    await settle();
    const reads = ["server_info", "server_get_image_thumbnail", "users_list", "knocks_list"];
    expect(app.calls.filter(([command]) => !reads.includes(command))).toEqual([
      ["knocks_accept", { knock_id: "k1", role: "member", username: "agnes", user_id: null }],
      ["users_update_role", { user_id: "u2", role: "admin" }],
      ["server_update_info", { name: "freqhole two", description: "more music" }],
      ["server_update_image", { data: "data:image/png;base64,AAA", filename: "icon" }],
    ]);
    expect(directory.apps[0]?.knocks).toEqual([]);
    expect(directory.apps[0]?.name).toBe("freqhole two");
    expect(directory.canClearIcon).toBe(false);
  });

  it("hides an ignored request without answering it and shows a failed command's error", async () => {
    const app = fakeApp();
    const errors: string[] = [];
    const directory = createRoot(() => createAppHostDirectory({
      hosts: [{ id: "freqhole", name: "freqhole", admin: app.dispatch }],
      onError: (_app, action) => errors.push(action),
    }));
    await settle();

    directory.onKnockDecision?.("freqhole", "k1", "ignore");
    expect(directory.apps[0]?.knocks).toEqual([]);
    directory.onRemoveMember?.("freqhole", "u2");
    await settle();
    expect(app.calls.map(([command]) => command)).not.toContain("knocks_reject");
    expect(directory.apps[0]?.error).toBe("cannot remove the last admin");
    expect(errors).toEqual(["remove"]);
  });

  it("sends a knock for an app this person cannot get into and marks it pending", async () => {
    const createKnock = vi.fn(async (input: { id: string }) => ({ id: input.id }));
    const store = { createKnock } as unknown as KnockStore;
    const sendKnock = vi.fn(async (_node: string, request: { knockId: string }) => ({ knockId: request.knockId, ackerNodeId: "host" }));
    const transport = { sendKnock, checkKnockStatus: vi.fn() } as unknown as KnockTransport;
    const directory = createRoot(() => createAppHostDirectory({
      hosts: [{ id: "playlistz", name: "playlistz", knock: { store, transport, nodeId: "host" } }],
      knockId: () => "knock-1",
    }));
    expect(directory.apps[0]?.access).toBe("none");

    directory.onKnock?.("playlistz", { username: "nancy", message: " hi " });
    await settle();
    expect(sendKnock).toHaveBeenCalledWith("host", {
      knockId: "knock-1", scope: { kind: "account", requestedUsername: "nancy" }, message: "hi", requesterName: "nancy",
    });
    expect(directory.apps[0]?.access).toBe("pending");
  });
});
