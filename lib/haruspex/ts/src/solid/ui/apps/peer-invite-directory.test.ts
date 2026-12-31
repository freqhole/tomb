import { createRoot, createSignal } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { AdminInvite, AdminRequest, PeerAdmin } from "../../../peer/admin.js";
import type { PeerShares } from "../../../peer/shares.js";
import { decodeShareToken, extractShareToken } from "../../../share/codec.js";
import { createRemotePeer, type BridgeRequest } from "../../../peer/remote.js";
import { RecordIdSchema, UnixMillisSchema } from "../../../social/core/primitives.js";
import { createLoopbackChannel } from "../../../testing/peer/bridge-channel.js";
import { makeAdminRequestTrust } from "../../../testing/fixtures/knock-fixtures.js";
import { cast } from "../../../testing/peer/cast.js";
import type { AppDirectory, AppView } from "./app-directory.js";
import { createPeerAppDirectory, createPeerInviteDirectory } from "./peer-invite-directory.js";
import { memberAppRowId } from "./member-app-directory.js";

describe("createPeerInviteDirectory", () => {
  it("keeps invite state and mutations on the same exact route after a host disappears", async () => {
    const app = "wall";
    const code = "ab".repeat(20);
    const recipient = cast.sluggo.key;
    const expiresAt = Date.now() + 86_400_000;
    const row = (authority: typeof cast.nancy.key): AppView => ({
      id: memberAppRowId(authority, app), name: app, access: "admin", adminRoute: { authority, app },
    });
    const first = row(cast.nancy.key);
    const second = row(cast.fritzi.key);
    const call = vi.fn(({ method, params }: BridgeRequest) => {
      if (method === "shares_send") {
        return { ok: true as const, value: {
          itemId: "share-1", recipientCount: 1, expiresAt,
          delivery: { delivered: [recipient], deferred: [], failed: [] },
        } };
      }
      const { kind } = params.request as { kind: string };
      return { ok: true as const, value: kind === "generate_invites" ? [code] : kind === "list_invites" ? [{
        code, role: "viewer", active: true, uses: 0, maxUses: 1, recipient, expiresAt, status: "available",
      }] : kind === "invite_payload" ? {
        kind: "invite", nodeId: params.authority, resourceId: app, code, title: app, relayHints: [],
        inviter: { name: "nancy", key: params.authority },
      } : null };
    });
    const peer = createRemotePeer(createLoopbackChannel(call));
    const root = createRoot(dispose => {
      const [source, setSource] = createSignal<AppDirectory>({ apps: [first, second] });
      const [current, setCurrent] = createSignal(true);
      const binding = createPeerInviteDirectory(source, peer, undefined, () => false, {
        current, invalidateRoute: vi.fn(), loadOnOpen: false,
      });
      return { binding, setSource, setCurrent, dispose };
    });
    try {
      await Promise.resolve();
      expect(call).not.toHaveBeenCalled();
      await expect(root.binding.directory()?.onCreateInvite?.(second.id, {
        role: "viewer", recipient, maxUses: 1,
      })).resolves.toMatchObject({ id: code });
      expect(call.mock.calls[0]?.[0]).toMatchObject({
        method: "admin", params: { authority: cast.fritzi.key, resource: { kind: "app", id: app },
          request: { kind: "generate_invites" } },
      });
      await root.binding.refresh(first.id);
      expect(root.binding.directory()?.apps.map(row => row.invites?.[0]?.id)).toEqual([code, code]);
      const stale = root.binding.directory()!;
      const send = stale.onSendInvite!;
      const sendCalls = () => call.mock.calls.flatMap(([frame]) => frame.method === "shares_send" ? [frame] : []);
      root.setCurrent(false);
      await expect(send(first.id, code, recipient)).resolves.toMatchObject({ ok: false });
      root.setCurrent(true);
      root.setSource({ apps: [{ ...first, adminRoute: { ...first.adminRoute! } }, second] });
      await expect(send(first.id, code, recipient)).resolves.toMatchObject({ ok: false });
      expect(sendCalls()).toEqual([]);
      await stale.onRevokeInvite?.(first.id, code);
      root.setSource({ apps: [second] });
      await stale.onChangeInviteRole?.(first.id, code, "member");
      await expect(send(first.id, code, recipient)).resolves.toMatchObject({ ok: false });
      await expect(send(app, code, recipient)).resolves.toMatchObject({ ok: false });
      expect(sendCalls()).toEqual([]);
      await expect(send(second.id, code, recipient)).resolves.toEqual({ ok: true });
      expect(sendCalls()).toEqual([{
        method: "shares_send", params: { draft: expect.objectContaining({
          appId: app, expiresAt, recipients: [{ kind: "friend", peer: recipient }],
          payloadRef: { target: "app", url: root.binding.directory()?.apps[0].invites?.[0].link },
        }) },
      }]);
      expect(decodeShareToken(extractShareToken(root.binding.directory()!.apps[0].invites![0].link)))
        .toMatchObject({ nodeId: cast.fritzi.key, resourceId: app, code });
      expect(call.mock.calls.filter(([frame]) => frame.method === "admin"
        && ["revoke_invite", "change_invite_role"].includes((frame.params.request as { kind: string }).kind))).toEqual([[
        { method: "admin", params: { authority: cast.nancy.key, resource: { kind: "app", id: app },
          request: { kind: "revoke_invite", code } } },
      ]]);
      expect(root.binding.directory()?.apps.map(row => row.id)).toEqual([second.id]);
    } finally {
      root.dispose();
    }
  });

  it("uses the selected app resource, not the panel host, for invite operations and friend shares", async () => {
    const nodeId = cast.nancy.key;
    const recipient = cast.sluggo.key;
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
          trust: makeAdminRequestTrust({
            requesterIdentity: "identity-key-from-authority",
            otherApps: [{ app: "archive", role: "member" }],
            newIdentity: true,
          }),
        }]),
      },
      members: {},
    } as unknown as PeerAdmin;
    const sendResult = {
      itemId: RecordIdSchema.parse("share-1"), recipientCount: 1, expiresAt: UnixMillisSchema.parse(Date.now() + 1_000),
      delivery: { delivered: [recipient], deferred: [], failed: [] },
    };
    const send = vi.fn<PeerShares["send"]>(async () => ({ ok: true, value: sendResult }));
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
    const sendInvite = root.binding.directory()!.onSendInvite!;
    await expect(sendInvite("music-app", code, recipient))
      .resolves.toMatchObject({ ok: false, reason: "invalid_share" });
    await expect(sendInvite("music-app", boundCode, nodeId))
      .resolves.toMatchObject({ ok: false, reason: "invalid_share" });
    expect(send).not.toHaveBeenCalled();
    await expect(sendInvite("music-app", boundCode, recipient)).resolves.toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      appId: "music-app",
      recipients: [{ kind: "friend", peer: recipient }],
      payloadRef: { target: "app", url: expect.stringMatching(/^https:\/\/music\.example\/app\/#share\//) },
    }));
    for (const reason of ["unreachable", "not_a_friend", "expired"] as const) {
      send.mockResolvedValueOnce({ ok: false, reason, detail: reason });
      await expect(sendInvite("music-app", boundCode, recipient)).resolves.toMatchObject({ ok: false, reason });
    }
    for (const [delivered, deferred] of [[[], [recipient]], [[nodeId], []], [[recipient], [recipient]]]) {
      send.mockResolvedValueOnce({ ok: true, value: { ...sendResult, delivery: { delivered, deferred, failed: [] } } });
      await expect(sendInvite("music-app", boundCode, recipient)).resolves.toMatchObject({ ok: false, reason: "unreachable" });
    }
    rows = rows.map(row => row.code === boundCode ? { ...row, maxUses: 5 } : row);
    await root.binding.refresh("music-app");
    send.mockClear();
    await expect(sendInvite("music-app", boundCode, recipient)).resolves.toMatchObject({ ok: false, reason: "invalid_share" });
    rows = rows.map(row => row.code === boundCode ? { ...row, maxUses: 1, expiresAt: Date.now() - 1 } : row);
    await root.binding.refresh("music-app");
    await expect(sendInvite("music-app", boundCode, recipient)).resolves.toMatchObject({ ok: false, reason: "expired" });
    expect(send).not.toHaveBeenCalled();
    expect(root.binding.directory()?.apps[0]?.invites?.find(row => row.id === code)?.link).toBe(invite?.link);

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
    await expect(root.binding.sendInvite("music", code, "friend"))
      .resolves.toMatchObject({ ok: false, reason: "invalid_share" });
    expect(peer.shares.send).not.toHaveBeenCalled();

    await root.binding.refresh("music");
    expect(root.binding.directory()?.apps[0]).toMatchObject({ inviteError: false, invites: [{ link: expect.any(String) }] });
    root.dispose();
  });
});

describe("createPeerAppDirectory request lifetime", () => {
  it("offers an end date only for the exact app that reports absolute expiry and sends it with the approval", async () => {
    let expiring = true;
    const ok = (value: unknown) => ({ ok: true as const, value });
    const call = vi.fn(({ method, params }: BridgeRequest) => {
      if (method === "administeredResources") return ok([{ kind: "app", id: "wall" }, { kind: "app", id: "board" }]);
      if (method === "listApps") return ok(ok([]));
      if (method !== "admin") return { ok: false as const, error: { code: "unknown_method", message: method } };
      const { resource, request } = params as { resource: { id: string }; request: { kind: string } };
      switch (request.kind) {
        case "list_requests": return ok([{ id: "k1", name: "nancy", message: "", status: "pending", createdAt: 1 }]);
        case "list_members": return ok([]);
        case "request_expiry":
          return expiring && resource.id === "wall" ? ok("absolute") : { ok: false as const, error: { code: "not_implemented", message: "no" } };
        default: return ok(null);
      }
    });
    const peer = createRemotePeer(createLoopbackChannel(call));
    const root = createRoot(dispose => {
      const [revision, setRevision] = createSignal(0);
      return { directory: createPeerAppDirectory(peer, revision), setRevision, dispose };
    });
    const lifetimes = () => ["wall", "board"].map(id => root.directory.requestActionsFor(id).canSetLifetime);
    const decisions = () => call.mock.calls.flatMap(([{ method, params }]) =>
      method === "admin" && (params.request as { kind: string }).kind === "decide" ? [params] : []);
    try {
      await vi.waitFor(() => expect(lifetimes()).toEqual([true, false]));
      const until = { kind: "until", at: "2999-01-31" } as const;
      root.directory.onKnockDecision("board", "k1", "approve", "viewer", until);
      root.directory.onKnockDecision("wall", "k1", "approve", "viewer", { kind: "inactive", days: 9 });
      root.directory.onKnockDecision("wall", "k1", "approve", "viewer", until);
      root.directory.onKnockDecision("board", "k1", "approve", "viewer");
      await vi.waitFor(() => expect(decisions()).toHaveLength(2));
      expect(decisions()).toEqual(expect.arrayContaining([
        expect.objectContaining({ resource: { kind: "app", id: "wall" }, request: expect.objectContaining({
          id: "k1", decision: { kind: "accept", role: "viewer", expiresAt: new Date(2999, 1, 1).getTime() },
        }) }),
        expect.objectContaining({ resource: { kind: "app", id: "board" }, request: expect.objectContaining({
          id: "k1", decision: { kind: "accept", role: "viewer" },
        }) }),
      ]));
      expiring = false;
      root.setRevision(1);
      await vi.waitFor(() => expect(lifetimes()).toEqual([false, false]));
    } finally {
      root.dispose();
    }
  });
});
