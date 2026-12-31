// @vitest-environment jsdom

import { createComponent, createRoot, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { describe, expect, it, vi } from "vitest";
import type { AdminDispatch } from "../../admin/dispatch.js";
import type { KnockRow } from "../../admin/knocks.js";
import type { KnockStore, KnockTransport } from "../../knock/types.js";
import { createRemotePeer, type BridgeRequest } from "../../peer/remote.js";
import { makeAdminRequestTrust } from "../../testing/fixtures/knock-fixtures.js";
import { cast, castDeviceSigner } from "../../testing/peer/cast.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { createPeerAppDirectory, createPeerInviteDirectory } from "../ui/apps/peer-invite-directory.js";
import { memberAppRowId } from "../ui/apps/member-app-directory.js";
import { navigate } from "../ui/social-panel/route.js";
import { SocialPanel } from "../ui/social-panel/social-panel.jsx";
import { createAppHostDirectory, type AppHost } from "./app-directory.js";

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

describe("app directories", () => {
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

  const appId = "necropolis";

  function peerHost() {
    const resource = { kind: "app", id: appId };
    let hosting = true;
    let requests = ["approve", "deny", "ignore"].map(id => ({
      id, name: id, message: `please let me ${id}`, status: "pending", createdAt: 42,
      nodeId: cast.sluggo.key,
      trust: makeAdminRequestTrust({ requesterIdentity: cast.rollo.key, friend: true }),
    }));
    let members = [
      { id: "root", name: "nancy", role: "root", status: "active" },
      { id: "admin", name: "agnes", role: "admin", status: "active" },
      { id: "member", name: "rollo", role: "member", status: "active" },
    ];
    const ok = (value: unknown) => ({ ok: true as const, value });
    const fail = (code: string, message = code) => ({ ok: false as const, error: { code, message } });
    const call = vi.fn(({ method, params }: BridgeRequest) => {
      switch (method) {
        case "snapshot": return ok({
          key: cast.nancy.key, name: "nancy", edges: [], pendingRequests: [], outboundRequests: [], online: [],
          connection: "online", audience: "friends", reachability: "friends", findings: [],
          ...(hosting ? { localAppHosts: [appId] } : {}),
        });
      case "notifications_set_context": return ok({});
        case "administeredResources": return ok(hosting ? [resource, { kind: "hub", id: "hub" }, { kind: "app", id: "refused" }] : []);
        case "listApps": return ok(ok([
          { id: appId, name: "necropolis", relayUse: "use" },
          { id: "registered", name: "registered only", relayUse: "use" },
        ]));
        case "admin": {
          if (!hosting || (params?.resource as typeof resource)?.id !== resource.id) return fail("not_admin");
          const request = params?.request as { kind: string; id?: string; role?: string; proof?: unknown; options?: { offset: number } };
          switch (request.kind) {
            case "list_invites": return ok([]);
            case "open": return ok(null);
            case "list_members": return ok(request.options?.offset ? [] : members);
            case "list_requests": return ok(requests);
            case "decide": requests = requests.filter(row => row.id !== request.id); return ok(null);
            case "change_role":
            case "remove":
              if (request.id === "root") return fail("root_protected", "root is structural");
              if (members.find(member => member.id === request.id)?.role === "admin" &&
                members.filter(member => member.role === "admin").length === 1) {
                return fail("last_admin", "cannot remove or demote the last active admin");
              }
              if (request.kind === "remove") members = members.filter(member => member.id !== request.id);
              else members = members.map(member => member.id === request.id ? { ...member, role: request.role! } : member);
              return ok(null);
          }
        }
      }
      return fail("unknown_method");
    });
    const channel = createLoopbackChannel(call);
    return {
      peer: createRemotePeer(channel),
      call,
      request: (request: unknown) => ({ method: "admin", params: { resource, request } }),
      loseAuthority: () => { hosting = false; channel.emit({ type: "changed" }); },
    };
  }

  describe("peer-backed app administration", () => {
    it("dispatches only to an authorized app, refreshes requests and members, and leaves proof to the authority", async () => {
      const { peer, call, request, loseAuthority } = peerHost();
      const root = createRoot(dispose => {
        const [revision, revise] = createSignal(0);
        const directory = createPeerAppDirectory(peer, revision);
        const binding = createPeerInviteDirectory(() => directory, peer, undefined, () => false);
        return { ...binding, dispose, refreshSource: () => revise(value => value + 1) };
      });
      try {
        const { directory, refresh } = root;
        await vi.waitFor(() => expect(directory()?.apps.map(app => app.id)).toEqual([appId]));
        await refresh(appId);
        expect(call.mock.calls.filter(([frame]) => frame.method === "admin" &&
          (frame.params?.request as { kind: string }).kind === "list_requests")).toHaveLength(1);
        const actions = directory()!;
        expect(actions.apps[0]?.knocks?.[0]).toMatchObject({ person: { id: cast.rollo.key }, trust: { friend: true }, receivedAt: 42 });
        await expect(actions.onCreateInvite?.(appId, { role: "admin" })).rejects.toThrow();
        await expect(actions.onCreateInvite?.("registered", { role: "member" })).resolves.toBeUndefined();
        actions.onMemberRole?.("registered", "member", "admin");
        actions.onKnockDecision?.(appId, "approve", "approve", "member");
        actions.onKnockDecision?.(appId, "deny", "decline");
        actions.onKnockDecision?.(appId, "ignore", "ignore");
        await vi.waitFor(() => expect(directory()?.apps[0]?.knocks).toEqual([]));
        for (const [id, decision] of [["approve", { kind: "accept", role: "member" }], ["deny", { kind: "deny" }], ["ignore", { kind: "ignore" }]]) {
          expect(call).toHaveBeenCalledWith(request({ kind: "decide", id, decision }));
        }
        expect(call.mock.calls.filter(([frame]) => frame.method === "admin").every(([frame]) =>
          [appId, "refused"].includes((frame.params?.resource as { id: string }).id))).toBe(true);
        expect(call).not.toHaveBeenCalledWith(request(expect.objectContaining({ kind: "generate_invites" })));

        actions.onRemoveMember?.(appId, "root");
        await vi.waitFor(() => expect(directory()?.apps[0]?.error).toBe("root is structural"));
        actions.onMemberRole?.(appId, "admin", "viewer");
        await vi.waitFor(() => expect(directory()?.apps[0]?.error).toBe("cannot remove or demote the last active admin"));
        const memberRole = () => directory()?.apps[0]?.members?.find(member => member.person.id === "member")?.role;
        actions.onMemberRole?.(appId, "member", "admin");
        await vi.waitFor(() => expect(memberRole()).toBe("admin"));
        expect(call).toHaveBeenCalledWith(request({ kind: "change_role", id: "member", role: "admin" }));
        actions.onMemberRole?.(appId, "member", "blocked");
        await vi.waitFor(() => expect(memberRole()).toBe("blocked"));
        actions.onRemoveMember?.(appId, "member");
        await vi.waitFor(() => expect(directory()?.apps[0]?.members).toHaveLength(2));
        expect(directory()?.apps[0]?.error).toBeUndefined();
        loseAuthority();
        root.refreshSource();
        await vi.waitFor(() => expect(directory()?.apps).toEqual([]));
      } finally {
        root.dispose();
      }
    });

    it("binds the existing panel without a supplied directory and hides admin UI after authority is lost", async () => {
      const { peer, call, request, loseAuthority } = peerHost();
      const host = document.body.appendChild(document.createElement("div"));
      const dispose = render(() => createComponent(SocialPanel, {
        peer, open: true, expandable: false, chat: "off", route: navigate({ kind: "admin-event", id: appId }),
      }), host);
      const detail = () => host.querySelector(".hx-app-detail");
      try {
        await vi.waitFor(() => expect(detail()?.textContent).toContain("necropolis"));
        expect(detail()?.textContent).toContain("your friend");
        expect(detail()?.querySelector(".hx-app-detail__new-invite")).not.toBeNull();
        Array.from(detail()!.querySelectorAll("button")).find(button => button.textContent === "decline")!.click();
        await vi.waitFor(() => expect(call).toHaveBeenCalledWith(request({ kind: "decide", id: expect.any(String), decision: { kind: "deny" } })));

        Array.from(detail()!.querySelectorAll("[data-accordion-title]")).find(title => title.textContent === "members")!.closest("button")!.click();
        const row = (id: string) => detail()!.querySelector<HTMLElement>(`[data-member="${id}"]`)!;
        const blockButton = (id: string) => Array.from(row(id).querySelectorAll("button")).find(button => button.textContent === "block");
        const block = (id: string) => {
          blockButton(id)!.click();
          row(id).querySelector<HTMLButtonElement>('.hx-flow-notice button[data-variant="danger"]')!.click();
        };
        expect(blockButton("root")).toBeUndefined();
        block("admin");
        await vi.waitFor(() => expect(detail()?.querySelector('[role="alert"]')?.textContent).toBe("cannot remove or demote the last active admin"));
        expect(row("admin").querySelector("select")?.value).toBe("admin");
        block("member");
        await vi.waitFor(() => expect(row("member").querySelector("select")?.selectedOptions[0]?.textContent).toBe("blocked"));
        expect(call).toHaveBeenCalledWith(request({ kind: "change_role", id: "member", role: "blocked" }));
        expect(blockButton("member")).toBeUndefined();
        expect(detail()?.querySelector('[role="alert"]')).toBeNull();
        loseAuthority();
        await vi.waitFor(() => expect(detail()).toBeNull());
      } finally {
        dispose();
        host.remove();
      }
    });

    it("approves the selected host's request from the existing panel without opening a route probe", async () => {
      const phone = castDeviceSigner("nancy", "phone").key;
      const laptop = castDeviceSigner("nancy", "laptop").key;
      const desktop = castDeviceSigner("nancy", "desktop").key;
      const spare = castDeviceSigner("nancy", "spare").key;
      const joined = cast.fritzi.key;
      const nonAdmin = cast.butch.key;
      const resource = { kind: "app", id: appId };
      const device = (key: string, status = "active") => ({
        key, status, addedBy: cast.nancy.key, addedAt: 1, removedBy: null, removedAt: null, conflict: false,
      });
      let devices = [device(phone), device(laptop), device(desktop), device(spare, "removed")];
      let failedHost: string | undefined;
      const refused = new Set<string>([nonAdmin]);
      let rulesTooNew = false;
      const approved = new Set<string>();
      const ok = (value: unknown) => ({ ok: true as const, value });
      const fail = { ok: false as const, error: { code: "failed", message: "unavailable" } };
      const call = vi.fn(({ method, params }: BridgeRequest) => {
        switch (method) {
          case "snapshot": return ok({
            key: cast.nancy.key, name: "nancy", edges: [], pendingRequests: [], outboundRequests: [], online: [],
            connection: "online", audience: "friends", reachability: "friends", findings: [],
            access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [], joinedApps: [
              { authority: joined, app: appId, title: "joined wall", joined_at: 1 },
              { authority: nonAdmin, app: appId, title: "viewer wall", joined_at: 1 },
            ] },
            devices: { currentKey: phone, now: 100, appearance: {
              [phone]: { label: "phone" }, [laptop]: { label: "laptop" }, [desktop]: { label: "desktop" },
            }, history: {
              set: { identity: cast.nancy.key, rules: 1, retired: false, devices, heads: [], rejected: [], degraded: [] },
              ops: [], frozen: false, rulesTooNew,
            } },
          });
          case "notifications_set_context": return ok({});
          case "administeredResources": return ok([resource]);
          case "listApps": return ok(ok([{ id: appId, name: "local wall", relayUse: "use" }]));
          case "linkedHostedApps": {
            queueMicrotask(() => channel.emit({ type: "changed" }));
            const authority = params.device;
            return authority !== failedHost && (authority === laptop || authority === desktop)
              ? ok([{ authority, app: appId }]) : fail;
          }
          case "admin": {
            const authority = params.authority as string | undefined;
            const request = params.request as { kind: string };
            if (authority !== undefined && refused.has(authority)) return fail;
            const name = authority === laptop ? "agnes" : authority === desktop ? "rollo" : authority === joined ? "butch" : "local";
            switch (request.kind) {
              case "open": return authority === undefined ? ok(null) : fail;
              case "list_invites": return ok([{ code: "same-code", role: "viewer", active: false, uses: name === "agnes" ? 1 : 2 }]);
              case "list_members": return ok([{ id: "same-member", name, role: "member", status: "active" }]);
              case "list_requests": return ok(approved.has(name) ? [] : [{ id: "same-request", name, message: "", status: "pending", createdAt: 42 }]);
              case "decide": approved.add(name); return ok(null);
            }
          }
        }
        return fail;
      });
      const channel = createLoopbackChannel(call);
      const peer = createRemotePeer(channel);
      const destination = (authority: string) => navigate({ kind: "admin-event", id: memberAppRowId(authority, appId) });
      const [route, setRoute] = createSignal(destination(desktop));
      const [open, setOpen] = createSignal(true);
      const host = document.body.appendChild(document.createElement("div"));
      const dispose = render(() => createComponent(SocialPanel, {
        peer, get open() { return open(); }, expandable: false, chat: "off", get route() { return route(); },
      }), host);
      const detail = () => host.querySelector(".hx-app-detail");
      const approval = () => detail()?.querySelector<HTMLButtonElement>(".hx-app-knock .hx-approve-as button");
      const show = (authority: string) => setRoute(destination(authority));
      const operations = (kind: string) => call.mock.calls.flatMap(([frame]) => frame.method === "admin"
        && (frame.params.request as { kind: string }).kind === kind ? [frame.params] : []);
      const inventoryReads = () => call.mock.calls.filter(([frame]) => frame.method === "linkedHostedApps").map(([frame]) => frame.params.device);
      try {
        await vi.waitFor(() => expect(inventoryReads().sort(), host.textContent ?? "").toEqual([desktop, laptop].sort()));
        await vi.waitFor(() => {
          expect(new Set(operations("list_invites").map(params => params.authority))).toEqual(new Set([desktop, laptop, joined, undefined]));
          expect(detail()?.textContent).toContain("desktop");
          expect(detail()?.textContent).toContain("rollo");
        });
        const reads = call.mock.calls.length;
        show(laptop);
        expect(detail()?.textContent).toContain("agnes");
        expect(detail()?.textContent).not.toContain("rollo");
        await settle();
        expect(call.mock.calls.slice(reads).filter(([frame]) => ["admin", "linkedHostedApps"].includes(frame.method))).toEqual([]);
        expect(inventoryReads().sort()).toEqual([desktop, laptop].sort());
        expect(operations("open").every(params => params.authority === undefined)).toBe(true);
        setRoute({ tab: "inbox" });
        const requests = Array.from(host.querySelectorAll(".hx-app-knock"));
        expect(requests.some(request => request.textContent?.includes("rollo"))).toBe(true);
        requests.find(request => request.textContent?.includes("agnes"))!.querySelector<HTMLButtonElement>(".hx-approve-as button")!.click();
        await vi.waitFor(() => expect(operations("decide")).toEqual([{
          authority: laptop, resource, request: { kind: "decide", id: "same-request", decision: { kind: "accept", role: "viewer" } },
        }]));
        show(laptop);
        await vi.waitFor(() => expect(approval()).toBeNull());
        show(joined);
        expect(detail()?.textContent).toContain("joined wall");
        expect(detail()?.textContent).toContain("butch");
        show(nonAdmin);
        expect(detail()?.textContent).toContain("viewer wall");
        expect(approval()).toBeNull();

        show(joined);
        refused.add(joined);
        approval()!.click();
        await vi.waitFor(() => expect(approval()).toBeNull());
        expect(operations("decide").map(params => params.authority)).toEqual([laptop, joined]);
        expect(approved).toEqual(new Set(["agnes"]));
        setRoute(navigate({ kind: "admin-event", id: appId }));
        expect(detail()?.textContent).toContain("local");
        expect(approval()).not.toBeNull();
        show(desktop);
        expect(approval()).not.toBeNull();

        const removedApproval = approval()!;
        devices = devices.map(row => row.key === desktop ? { ...row, status: "removed" } : row);
        channel.emit({ type: "changed" });
        await vi.waitFor(() => expect(detail()).toBeNull());
        removedApproval.click();
        expect(operations("decide")).toHaveLength(2);

        show(laptop);
        expect(detail()).not.toBeNull();
        failedHost = laptop;
        setOpen(false);
        setOpen(true);
        await vi.waitFor(() => expect(detail()).toBeNull());
        expect(inventoryReads().filter(key => key === laptop)).toHaveLength(2);
        expect(inventoryReads().filter(key => key === desktop)).toHaveLength(1);

        const readsBeforeFreeze = inventoryReads().length;
        rulesTooNew = true;
        show(joined);
        channel.emit({ type: "changed" });
        await vi.waitFor(() => expect(approval()).toBeNull());
        expect(inventoryReads()).toHaveLength(readsBeforeFreeze);
      } finally {
        dispose();
        host.remove();
      }
    });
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
