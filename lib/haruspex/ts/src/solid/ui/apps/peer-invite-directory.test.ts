import { createRoot, createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { AdminInvite, AdminRequest, PeerAdmin } from "../../../peer/admin.js";
import type { PeerShares } from "../../../peer/shares.js";
import { decodeShareToken, extractShareToken } from "../../../share/codec.js";
import type { AppDirectory, AppView } from "./app-directory.js";
import { createPeerInviteDirectory } from "./peer-invite-directory.js";

describe("createPeerInviteDirectory", () => {
  it("uses the selected app resource, not the panel host, for invite operations and friend shares", async () => {
    const nodeId = `ed25519-v1:${"ab".repeat(32)}`;
    const recipient = `ed25519-v1:${"cd".repeat(32)}`;
    const code = "ab".repeat(20);
    const boundCode = "cd".repeat(20);
    let rows: AdminInvite[] = [
      { code: "used-code", role: "viewer", active: false, uses: 1, maxUses: 1, status: "used_up" },
      { code: "expired-code", role: "viewer", active: false, status: "expired" },
      { code: "revoked-code", role: "viewer", active: false, status: "revoked" },
    ];
    const calls: { kind: string; id: string }[] = [];
    const admin = {
      invites: {
        list: vi.fn(async () => rows),
        generate: vi.fn(async (options: { role: string; uses?: number; recipient?: string }) => {
          const created: AdminInvite = {
            code: options.recipient ? boundCode : code,
            role: options.role as AdminInvite["role"],
            active: true,
            uses: 0,
            maxUses: options.uses,
            recipient: options.recipient,
            resource: "music-app",
            status: "available",
          };
          rows = options.recipient ? [...rows, created] : [created];
          return [created.code];
        }),
        payload: vi.fn(async (code: string) => ({
          kind: "invite" as const,
          nodeId,
          resourceId: "music-app",
          code,
          title: "music app",
          relayHints: [],
          inviter: { name: "nancy", key: nodeId },
        })),
        revoke: vi.fn(async () => {
          rows = rows.map(row => ({ ...row, active: false, status: "revoked" }));
        }),
        changeRole: vi.fn(async (_code: string, role: string) => {
          rows = rows.map(row => ({ ...row, role: role as AdminInvite["role"] }));
        }),
        shareText: vi.fn(),
      },
      requests: {
        list: vi.fn(async (): Promise<AdminRequest[]> => [{
          id: "request-1",
          nodeId: "node-key-is-not-the-identity",
          name: "sluggo",
          message: "please let me in",
          status: "pending",
          createdAt: 1,
          trust: {
            requesterIdentity: "identity-key-from-authority",
            friend: false,
            otherApps: [{ app: "archive", role: "member" }],
            newIdentity: true,
          },
        }]),
      },
      members: {},
    } as unknown as PeerAdmin;
    const send = vi.fn<PeerShares["send"]>(async () => ({
      ok: true, value: { delivery: { delivered: [recipient], deferred: [], failed: [] } } as never,
    }));
    const peer = {
      hostingAppId: "panel-host",
      admin: vi.fn(async (target: { kind: "app"; id: string }) => {
        calls.push(target);
        return admin;
      }),
      shares: { send },
    } as unknown as Parameters<typeof createPeerInviteDirectory>[1];
    const root = createRoot(dispose => {
      const [source] = createSignal<AppDirectory>({
        apps: [{
          id: "music-app",
          name: "music",
          access: "admin",
          shareUrls: ["https://music.example/app"],
          deepLinks: ["music"],
          knocks: [{
            id: "request-1",
            person: {
              id: "node-key-is-not-the-identity",
              name: "sluggo",
              initials: "S",
              tone: "pink",
              description: "",
            },
          }],
        }],
      });
      return { binding: createPeerInviteDirectory(source, peer), dispose };
    });

    await root.binding.refresh("music-app");
    expect(root.binding.directory()?.apps[0]?.invites?.map(({ id, status }) => [id, status])).toEqual([
      ["used-code", "used"],
      ["expired-code", "expired"],
      ["revoked-code", "revoked"],
    ]);
    expect(root.binding.directory()?.apps[0]?.knocks?.[0]?.trust).toEqual({
      apps: ["archive"],
      newIdentity: true,
    });
    const invite = await root.binding.directory()?.onCreateInvite?.("music-app", {
      role: "member", expiresInDays: 7, maxUses: 5,
    });

    expect(peer.admin).toHaveBeenCalledWith({ kind: "app", id: "music-app" });
    expect(calls.every(target => target.id === "music-app")).toBe(true);
    expect(admin.invites.generate).toHaveBeenCalledWith({ role: "member", uses: 5, expiresHours: 168 });
    expect(invite).toMatchObject({
      id: code, role: "member", status: "open", maxUses: 5,
      link: expect.stringMatching(/^https:\/\/music\.example\/app\/#share\//),
    });
    expect(invite?.link.split("#")[0]).not.toContain(code);

    await root.binding.directory()?.onChangeInviteRole?.("music-app", code, "viewer");
    expect(admin.invites.changeRole).toHaveBeenCalledWith(code, "viewer");
    const bound = await root.binding.directory()?.onCreateInvite?.("music-app", {
      role: "viewer", maxUses: 1, recipient,
    });
    expect(admin.invites.generate).toHaveBeenLastCalledWith({ role: "viewer", uses: 1, recipient });
    expect(bound).toMatchObject({ id: boundCode, maxUses: 1, recipient });
    await expect(root.binding.directory()?.onSendInvite?.("music-app", code, recipient))
      .resolves.toMatchObject({ ok: false, reason: "invalid_share" });
    await expect(root.binding.directory()?.onSendInvite?.("music-app", boundCode, recipient)).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      appId: "music-app",
      recipients: [{ kind: "friend", peer: recipient }],
      payloadRef: { target: "app", url: expect.stringMatching(/^https:\/\/music\.example\/app\/#share\//) },
    }));
    send.mockResolvedValueOnce({ ok: false, reason: "unreachable", detail: "offline" });
    await expect(root.binding.directory()?.onSendInvite?.("music-app", boundCode, recipient))
      .resolves.toEqual({ ok: false, reason: "unreachable", detail: "offline" });
    send.mockResolvedValueOnce({ ok: true, value: { delivery: { delivered: [], deferred: [recipient], failed: [] } } as never });
    await expect(root.binding.directory()?.onSendInvite?.("music-app", boundCode, recipient))
      .resolves.toMatchObject({ ok: false, reason: "unreachable" });

    await root.binding.directory()?.onRevokeInvite?.("music-app", code);
    expect(admin.invites.revoke).toHaveBeenCalledWith(code);
    expect(root.binding.directory()?.apps[0]?.invites?.find(invite => invite.id === code)?.status).toBe("revoked");
    root.dispose();
  });

  it("forwards a recipient-bound invite with one use by default", async () => {
    const nodeId = `ed25519-v1:${"ab".repeat(32)}`;
    const recipient = `ed25519-v1:${"cd".repeat(32)}`;
    const code = "ab".repeat(20);
    const generate = vi.fn(async (options: { uses?: number; recipient?: string }) => {
      if (options.recipient && options.uses !== 1) throw new Error("invalid options");
      return [code];
    });
    const admin = {
      invites: {
        generate,
        list: async () => [],
        payload: async () => ({
          kind: "invite" as const, nodeId, resourceId: "music", code, title: "music", relayHints: [],
          inviter: { name: "nancy", key: nodeId },
        }),
      },
      requests: { list: async () => [] },
    } as unknown as PeerAdmin;
    const peer = { admin: vi.fn(async () => admin), shares: { send: vi.fn() } } as unknown as Parameters<typeof createPeerInviteDirectory>[1];
    const root = createRoot(dispose => ({
      binding: createPeerInviteDirectory(() => ({ apps: [{ id: "music", name: "music", access: "admin" }] }), peer),
      dispose,
    }));

    const invite = await root.binding.directory()?.onCreateInvite?.("music", { role: "viewer", recipient });
    expect(generate).toHaveBeenLastCalledWith({ role: "viewer", uses: 1, recipient });
    expect(invite?.maxUses).toBe(1);
    await expect(root.binding.directory()?.onCreateInvite?.("music", { role: "viewer", recipient, maxUses: 5 }))
      .rejects.toThrow("invalid options");
    expect(generate).toHaveBeenLastCalledWith({ role: "viewer", uses: 5, recipient });
    root.dispose();
  });

  it.each([
    ["invited app HTTPS", { shareUrls: ["https://app.example"], deepLinks: ["music"] }, { shareUrls: ["https://host.example"] }, "https://app.example/#share/"],
    ["invited app scheme before host HTTPS", { deepLinks: ["music"] }, { shareUrls: ["https://host.example"] }, "music://open#share/"],
    ["host HTTPS", {}, { shareUrls: ["https://host.example"], deepLinks: ["host"] }, "https://host.example/#share/"],
    ["host scheme", {}, { deepLinks: ["host"] }, "host://open#share/"],
    ["invalid app settings fall back to host", { shareUrls: ["http://invalid.example"], deepLinks: ["javascript"] }, { deepLinks: ["host"] }, "host://open#share/"],
    ["plain token", {}, {}, ""],
  ])("selects %s for listed and newly generated invites", async (_label, appConfig, hostConfig, prefix) => {
    const nodeId = `ed25519-v1:${"ab".repeat(32)}`;
    const code = "ab".repeat(20);
    const payload = {
      kind: "invite" as const, nodeId, resourceId: "music", code, title: "music", relayHints: [],
      inviter: { name: "nancy", key: nodeId },
    };
    const admin = {
      invites: {
        list: vi.fn(async () => [{ code, role: "viewer", active: true, status: "available" }]),
        payload: vi.fn(async () => payload),
        generate: vi.fn(async () => [code]),
      },
      requests: { list: vi.fn(async () => []) },
    } as unknown as PeerAdmin;
    const peer = { admin: vi.fn(async () => admin), shares: { send: vi.fn() } } as unknown as Parameters<typeof createPeerInviteDirectory>[1];
    const root = createRoot(dispose => {
      const source = () => ({ apps: [{ id: "music", name: "music", access: "admin" as const, ...appConfig }] });
      return { binding: createPeerInviteDirectory(source, peer, () => hostConfig), dispose };
    });

    await root.binding.refresh("music");
    const listed = root.binding.directory()?.apps[0]?.invites?.[0]?.link;
    const created = await root.binding.directory()?.onCreateInvite?.("music", { role: "viewer" });
    for (const link of [listed, created?.link]) {
      expect(link).toBeDefined();
      expect(link!.startsWith(prefix)).toBe(true);
      if (!prefix) expect(link).not.toContain("#");
      expect(decodeShareToken(extractShareToken(link!))).toMatchObject(payload);
    }
    root.dispose();
  });

  it("reports load, request, and individual payload failures and clears the error after recovery", async () => {
    const code = "ab".repeat(20);
    const nodeId = `ed25519-v1:${"ab".repeat(32)}`;
    const payload = {
      kind: "invite" as const, nodeId, resourceId: "music", code, title: "music", relayHints: [],
      inviter: { name: "nancy", key: nodeId },
    };
    const list = vi.fn(async (): Promise<AdminInvite[]> => [{ code, role: "viewer", active: true, status: "available" }]);
    const requestList = vi.fn(async (): Promise<AdminRequest[]> => []);
    const getPayload = vi.fn(async () => payload);
    const admin = { invites: { list, payload: getPayload }, requests: { list: requestList } } as unknown as PeerAdmin;
    const peer = { admin: vi.fn(async () => admin), shares: { send: vi.fn() } } as unknown as Parameters<typeof createPeerInviteDirectory>[1];
    const app: AppView = { id: "music", name: "music", access: "admin" };
    const root = createRoot(dispose => ({
      binding: createPeerInviteDirectory(() => ({ apps: [app] }), peer),
      dispose,
    }));

    await root.binding.refresh("music");
    list.mockRejectedValueOnce(new Error("load failed"));
    await root.binding.refresh("music");
    expect(root.binding.directory()?.apps[0]).toMatchObject({ inviteError: true, invites: [] });

    requestList.mockRejectedValueOnce(new Error("requests failed"));
    await root.binding.refresh("music");
    expect(root.binding.directory()?.apps[0]).toMatchObject({ inviteError: true, invites: [{ link: expect.any(String) }] });

    getPayload.mockRejectedValueOnce(new Error("payload failed"));
    await root.binding.refresh("music");
    expect(root.binding.directory()?.apps[0]).toMatchObject({ inviteError: true, invites: [{ link: "" }] });
    await expect(root.binding.directory()?.onSendInvite?.("music", code, "friend"))
      .resolves.toMatchObject({ ok: false, reason: "invalid_share" });
    expect(peer.shares.send).not.toHaveBeenCalled();

    await root.binding.refresh("music");
    expect(root.binding.directory()?.apps[0]).toMatchObject({ inviteError: false, invites: [{ link: expect.any(String) }] });
    root.dispose();
  });
});
