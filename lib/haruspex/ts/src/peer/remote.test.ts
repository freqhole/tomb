import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import type { PeerKey } from "../identity/index.js";
import type { InboxEntry, Notification, NotificationPolicy } from "../inbox/read-model/contracts.js";
import type { ShareDraft } from "./shares.js";
import { createLoopbackChannel } from "../testing/peer/bridge-channel.js";
import {
  createRemotePeer, type BridgeReply, type BridgeRequest, type Channel, type RemotePeer,
} from "./remote.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/peer/${name}`, import.meta.url), "utf8"));

const snapshotChannel = (call: (request: BridgeRequest) => BridgeReply) =>
  createLoopbackChannel(request => request.method === "outboxList"
    ? { ok: true, value: { items: [], next: null } }
    : call(request));

const calls = fixture("calls.json") as { request: BridgeRequest; reply: BridgeReply }[];
const KEYS = {
  nancy: "ed25519-v1:f0826b2c31f5b67b0ee73fb040548cd34bce4ac660973063c8243d175e34940d",
  sluggo: "ed25519-v1:f2de2ad396bb585c87c1584ac40776668a9ef65f309df76b7046c89a0399915d",
  fritzi: "ed25519-v1:7d702d3e1b691ab66035be131af5811c6a58e09a2a7ec1f3a39cc109a013c4bf",
  butch: "ed25519-v1:8cfefff1774bbc0f17b7c8fa7c5b4babf023a5d8e943406e1f5b68b970d68f53",
  irma: "ed25519-v1:a17149aef5f28788e25a00d4ef892d4e44c5172fb3a9647abb78a08aa0c018d6",
};

it("projects seal state from bridge snapshots and rejects unknown states", async () => {
  const base = fixture("snapshot.json") as Record<string, unknown>;
  const sealed = [
    { peer: KEYS.sluggo, state: "ready", devices: ["phone"], suite: "suite", classicalOnly: false },
    { peer: KEYS.fritzi, state: "waiting_for_device", devices: [], suite: "suite", classicalOnly: false },
    { peer: KEYS.butch, state: "catching_up", devices: ["laptop"], suite: "older", classicalOnly: true },
    { peer: KEYS.irma, state: "removed", devices: [], suite: "older", classicalOnly: true },
    { peer: KEYS.nancy, state: "unsupported_suite", devices: ["retired"], suite: "retired-suite", classicalOnly: true },
  ];
  let wire = { ...base, sealStatus: "ready", sealed };
  const peer = createRemotePeer(snapshotChannel(() => ({ ok: true, value: wire })));
  expect((await peer.snapshot()).chat).toMatchObject({ sealStatus: "ready", sealed });
  wire = { ...wire, sealStatus: "unavailable", sealed: [] };
  expect((await peer.snapshot()).chat).toMatchObject({ sealStatus: "unavailable", sealed: [] });
  wire = { ...wire, sealStatus: "loading" };
  expect((await peer.snapshot()).chat.sealStatus).toBe("loading");
  wire = { ...wire, sealed: [{ ...sealed[0], state: "unknown" }] };
  await expect(peer.snapshot()).rejects.toThrow("invalid peer snapshot at sealed.0.state");
});

it("reports app relay use unavailable on an older bridge", async () => {
  const call = vi.fn((): BridgeReply => ({
    ok: false, error: { code: "unknown_method", message: "unknown method" },
  }));
  const peer = createRemotePeer(createLoopbackChannel(call));
  expect(await peer.apps.setRelayUse("garden", "off")).toMatchObject({ ok: false, reason: "failed" });
  expect(await peer.backup.exportFile("small")).toMatchObject({ ok: false, reason: "failed" });
});

it("binds remote admin calls to the opened resource without an actor argument", async () => {
  const resource = { kind: "app", id: "wall" } as const;
  const call = vi.fn(({ method, params }: BridgeRequest): BridgeReply => {
    if (method === "administeredResources") return { ok: true, value: [resource] };
    expect(params.resource).toEqual(resource);
    switch ((params.request as { kind: string }).kind) {
      case "open": return { ok: true, value: null };
      case "list_members": return { ok: true, value: [{ id: "member", name: "member", role: "blocked", status: "active" }] };
      case "remove": return { ok: false, error: { code: "last_admin", message: "cannot remove the last admin" } };
      case "restore": return { ok: true, value: { status: "unavailable" } };
      default: throw new Error("unexpected admin call");
    }
  });
  const peer = createRemotePeer(createLoopbackChannel(call));
  expect(await peer.administeredResources()).toEqual([resource]);
  const admin = await peer.admin(resource);
  expect(await admin.members.list()).toEqual([{ id: "member", name: "member", role: "blocked", status: "active" }]);
  await expect(admin.members.remove("member")).rejects.toMatchObject({ reason: "last_admin" });
  expect(call).toHaveBeenLastCalledWith({ method: "admin", params: { resource, request: { kind: "remove", id: "member" } } });
  await expect(admin.members.restore("member")).rejects.toThrow();
});

it("routes shell admin operations lazily to the exact app endpoint without fallback", async () => {
  const resource = { kind: "app", id: "necropolis" } as const;
  const call = vi.fn()
    .mockResolvedValueOnce({ ok: true, value: [] })
    .mockResolvedValueOnce({ ok: false, error: { code: "failed", message: "remote administration unavailable" } });
  const peer = createRemotePeer(createLoopbackChannel(call));
  const nancy = await peer.admin(resource, KEYS.nancy);
  const sluggo = await peer.admin(resource, KEYS.sluggo);
  await expect(peer.admin({ kind: "hub", id: "hub" }, KEYS.nancy)).rejects.toMatchObject({ reason: "failed" });
  await expect(peer.admin(resource, "not-a-key")).rejects.toMatchObject({ reason: "failed" });
  expect(call).not.toHaveBeenCalled();

  await expect(nancy.requests.list()).resolves.toEqual([]);
  await expect(sluggo.requests.decide("request", { kind: "deny" })).rejects.toMatchObject({ reason: "failed" });
  expect(call.mock.calls).toEqual([
    [{ method: "admin", params: { resource, authority: KEYS.nancy, request: { kind: "list_requests" } } }],
    [{ method: "admin", params: { resource, authority: KEYS.sluggo, request: { kind: "decide", id: "request", decision: { kind: "deny" } } } }],
  ]);
});

it("validates an inventory as a whole against the explicitly queried device", async () => {
  const row = { authority: KEYS.sluggo, app: "wall" };
  const call = vi.fn()
    .mockResolvedValueOnce({ ok: true, value: null })
    .mockResolvedValueOnce({ ok: true, value: [] })
    .mockResolvedValueOnce({ ok: true, value: [row] })
    .mockResolvedValueOnce({ ok: true, value: [row, { ...row, authority: KEYS.fritzi, app: "garden" }] })
    .mockResolvedValueOnce({ ok: true, value: [{ ...row, app: "" }] })
    .mockResolvedValueOnce({ ok: true, value: [row, row] })
    .mockResolvedValueOnce({ ok: false, error: { code: "unknown_method", message: "unknown method" } });
  const peer = createRemotePeer(createLoopbackChannel(call));
  const read = () => peer.linkedHostedApps(KEYS.sluggo as PeerKey);
  await expect(read()).resolves.toBeNull();
  await expect(read()).resolves.toEqual([]);
  await expect(read()).resolves.toEqual([row]);
  for (let i = 0; i < 4; i++) await expect(read()).rejects.toThrow();
  expect(call.mock.calls).toEqual(Array.from({ length: 7 }, () => [{
    method: "linkedHostedApps", params: { device: KEYS.sluggo },
  }]));
});

it("decodes a backup file and calls the advertised lifecycle bridge methods", async () => {
  const report = { notified: [], backup: [], wiped: true };
  const summary = { deviceOps: 1, friends: 2, apps: 0, groups: 0, threads: 0, messages: 0, avatar: "missing" };
  const exported = { file: "AID_", recoveryCode: "code", scope: "small", summary };
  const call = vi.fn(({ method, params }: BridgeRequest): BridgeReply => {
    expect(params).toEqual(method === "backup_export_file" ? { scope: "small" } : {});
    switch (method) {
      case "snapshot": return { ok: true, value: { ...fixture("device-snapshot.json") as object, wipe: true } };
      case "backup_export_file": return { ok: true, value: exported };
      case "destroyIdentity":
      case "wipeLocal": return { ok: true, value: report };
      default: throw new Error(`unexpected method: ${method}`);
    }
  });
  const peer = createRemotePeer(createLoopbackChannel(call));
  expect(peer.capabilities().has("wipe")).toBe(false);
  await peer.snapshot();
  expect(peer.capabilities().has("wipe")).toBe(true);
  expect(await peer.backup.exportFile("small")).toEqual({
    ok: true, value: { bytes: Uint8Array.of(0, 128, 255), recoveryCode: "code", scope: "small", summary },
  });
  expect(await peer.devices.destroyIdentity()).toEqual({ ok: true, value: report });
  expect(await peer.devices.wipeLocal()).toEqual({ ok: true, value: report });
  expect(call.mock.calls.map(([request]) => request.method)).toEqual(["snapshot", "backup_export_file", "destroyIdentity", "wipeLocal"]);
});

it("rejects backup file bytes that are noncanonical or over the scope cap", async () => {
  const summary = { deviceOps: 1, friends: 0, apps: 0, groups: 0, threads: 0, messages: 0, avatar: "none" };
  for (const file of ["AID=", "AID/", "A".repeat(Math.ceil(6 * 1_048_576 * 4 / 3) + 4)]) {
    const call = vi.fn((): BridgeReply => ({ ok: true, value: { file, recoveryCode: "code", scope: "small", summary } }));
    const peer = createRemotePeer(createLoopbackChannel(call));
    const result = await peer.backup.exportFile("small");
    expect(result).toMatchObject({ ok: false, reason: "failed" });
  }
});

it("advertises bridge relay support and projects settings results", async () => {
  const call = vi.fn(({ method, params }: BridgeRequest): BridgeReply => {
    switch (method) {
      case "snapshot": return { ok: true, value: fixture("snapshot.json") };
      case "apps_set_relay_use":
        expect(params).toEqual({ app: "garden", use: "off" });
        return { ok: true, value: null };
      default: throw new Error(`unexpected method: ${method}`);
    }
  });
  const peer = createRemotePeer(snapshotChannel(call));
  await peer.snapshot();
  expect(peer.capabilities().has("relayUse")).toBe(true);
  expect(peer.capabilities().has("backupExport")).toBe(false);
  expect(await peer.apps.setRelayUse("garden", "off")).toEqual({ ok: true });
});

it("projects bridge device state and exposes empty apps/access support", async () => {
  const wire = {
    ...(fixture("snapshot.json") as Record<string, unknown>),
    deviceKey: KEYS.sluggo,
    deviceOps: true,
    deviceLink: true,
    devices: {
      currentKey: KEYS.sluggo,
      now: 100,
      appearance: { [KEYS.nancy]: { label: "laptop" }, [KEYS.sluggo]: { label: "phone" } },
      history: {
        set: {
          identity: KEYS.nancy,
          rules: 2,
          retired: false,
          devices: [
            {
              key: KEYS.nancy, status: "active", addedBy: null, addedAt: 1,
              removedBy: null, removedAt: null, conflict: false,
            },
            {
              key: KEYS.sluggo, status: "active", addedBy: KEYS.nancy, addedAt: 2,
              removedBy: null, removedAt: null, conflict: false,
            },
          ],
          heads: ["add-phone"],
          rejected: [],
          degraded: [],
        },
        ops: [],
        frozen: false,
        rulesTooNew: false,
      },
    },
    access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [] },
    registeredApps: [],
  };
  const peer = createRemotePeer(snapshotChannel(({ method }) => {
    if (method === "snapshot") return { ok: true, value: wire };
    throw new Error(method);
  }));
  const snapshot = await peer.snapshot();

  expect(snapshot.devices.currentKey).toBe(KEYS.sluggo);
  expect(snapshot.devices.entries).toMatchObject([
    { key: KEYS.nancy, label: "laptop", isCurrent: false },
    { key: KEYS.sluggo, label: "phone", isCurrent: true },
  ]);
  expect(snapshot.access).toEqual({ knocksIn: [], knocksOut: [], consent: [], appGrants: [] });
  for (const capability of ["devices", "deviceOps", "deviceLink", "appConsent", "accessRequests"] as const) {
    expect(peer.capabilities().has(capability)).toBe(true);
  }
});

it("reports the failing snapshot path instead of a union error dump", async () => {
  const wire = {
    ...(fixture("snapshot.json") as Record<string, unknown>),
    devices: { currentKey: KEYS.nancy, now: 100, history: { set: null, ops: [], frozen: false } },
  };
  const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: wire })));
  await expect(peer.snapshot()).rejects.toThrow(
    "invalid peer snapshot at devices.history.rulesTooNew: Invalid input: expected boolean, received undefined",
  );
});

it("projects access state and preserves a privileged knock refusal over the bridge", async () => {
  const trust = {
    requesterIdentity: KEYS.sluggo, friend: false,
    otherApps: [{ app: "shared", role: "viewer" }], newIdentity: false,
    mutualFriends: ["irma"], otherApp: true, limited: false,
  };
  const profile = { name: "sluggo", bio: "draws comics", avatar: `blake3:${"a".repeat(64)}`, accent: 0 };
  const request = { id: "request", nodeId: KEYS.fritzi, name: "sluggo", message: "", status: "pending", createdAt: 1, trust };
  const call = vi.fn(({ method, params }: BridgeRequest): BridgeReply => {
    switch (method) {
      case "snapshot": return { ok: true, value: {
        key: KEYS.nancy, name: "nancy", edges: [], pendingRequests: [], outboundRequests: [],
        online: [], audience: "friends", reachability: "open", findings: [],
        settings: { presence: "friends", requests: "allowed", reachability: "open", knocks: "off", locks: {} },
        access: { knocksIn: [{
          id: "request", nodeId: KEYS.fritzi, direction: "inbound", message: "", profile,
          scope: { kind: "resource", resourceId: "notes", requestedRole: "admin" },
          status: "pending", createdAt: 1, processedAt: null, processedBy: null, decisions: [], trust,
        }], knocksOut: [], consent: [], appGrants: [] },
      } };
      case "admin":
        if ((params?.request as { kind: string }).kind === "open") return { ok: true, value: null };
        return { ok: true, value: [
          { ...request, profile },
          { ...request, id: "invalid-card", profile: { ...profile, from: KEYS.nancy } },
        ] };
      case "access_answer":
        expect(params).toEqual({ id: "request", decision: "accept" });
        return { ok: true, value: { ok: false, reason: "strong_required", detail: "strong authorization required" } };
      case "access_knock":
        expect(params).toEqual({
          app: "wall", to: KEYS.sluggo,
          scope: { kind: "resource", resourceId: "wall", requestedRole: "viewer" }, message: "painting",
        });
        return { ok: true, value: { ok: true, value: "knock" } };
      case "consent_grant":
        expect(params).toEqual({ id: "consent", access: "read-only", expiresAt: 100 });
        return { ok: true, value: { ok: true } };
      default: throw new Error(method);
    }
  });
  const remote = createRemotePeer(createLoopbackChannel(call));
  const snapshot = await remote.snapshot();
  expect(snapshot.settings.knocks).toBe("off");
  expect(snapshot.access?.knocksIn[0]).toMatchObject({
    id: "request", nodeId: KEYS.fritzi, scope: { requestedRole: "admin" }, trust, profile,
  });
  const admin = await remote.admin({ kind: "app", id: "notes" });
  expect(await admin.requests.list()).toEqual([{ ...request, profile }, { ...request, id: "invalid-card" }]);
  await expect(remote.access.respondToKnock("request", "accept")).resolves.toMatchObject({
    ok: false, reason: "strong_required",
  });
  const bare = ` ${KEYS.sluggo.split(":")[1].toUpperCase()} `;
  await expect(remote.access.knockForApp("wall", bare,
    { kind: "resource", resourceId: "wall", requestedRole: "viewer" }, "painting"))
    .resolves.toEqual({ ok: true, value: "knock" });
  await expect(remote.access.knockForApp("wall", KEYS.sluggo,
    { kind: "resource", resourceId: "other", requestedRole: "viewer" }))
    .resolves.toMatchObject({ ok: false, reason: "refused" });
  await expect(remote.apps.grant("consent", { access: "read-only", expiresAt: 100 })).resolves.toEqual({ ok: true });
});

it("maps app-qualified calls from the shared resource-admission fixture to the Rust authority", async () => {
  const scenario = JSON.parse(readFileSync(
    new URL("../../../rust/fixtures/scenarios/access/resource-admission.json", import.meta.url), "utf8",
  )) as {
    steps: Array<{
      peer?: string; do?: string; args?: Record<string, unknown>;
      expect?: { probe?: { replies: number } };
    }>;
  };
  const probeReplies = scenario.steps.flatMap((step, index) => {
    if (step.do !== "probeKnock" || typeof step.args?.app !== "string") return [];
    return [scenario.steps[index + 1]?.expect?.probe?.replies ?? 0];
  });
  let knockIndex = 0;
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply => {
    if (method === "access_knock") {
      const permitted = knockIndex >= probeReplies.length || probeReplies[knockIndex] > 0;
      knockIndex++;
      return { ok: true, value: permitted
        ? { ok: true, value: "fixture-knock" }
        : { ok: false, reason: "refused", detail: "resource authority refused the knock" } };
    }
    return method === "access_answer" ? { ok: true, value: { ok: true } }
      : { ok: false, error: { code: "unknown_method", message: method } };
  });
  const remote = createRemotePeer(createLoopbackChannel(call));
  const appKnocks = scenario.steps.filter(({ do: action, args }) =>
    (action === "probeKnock" || action === "knock") && typeof args?.app === "string");

  for (const step of appKnocks) {
    const args = step.args!;
    const result = await remote.access.knockForApp(
      args.app as string, KEYS.nancy, args.scope as Parameters<typeof remote.access.knockForApp>[2],
    );
    const expected = step.do === "probeKnock"
      ? (scenario.steps[scenario.steps.indexOf(step) + 1]?.expect?.probe?.replies ?? 0) > 0 : true;
    expect(result.ok).toBe(expected);
  }
  await remote.access.respondToKnock("fixture-knock", "accept", { role: "member", expiresAt: 1_700_000_500 });

  expect(call).toHaveBeenCalledTimes(appKnocks.length + 1);
  expect(call.mock.calls.slice(0, appKnocks.length).map(([request]) => request)).toEqual(
    appKnocks.map(({ args }) => ({
      method: "access_knock",
      params: {
        app: args!.app, to: KEYS.nancy, scope: args!.scope,
      },
    })),
  );
  expect(call).toHaveBeenLastCalledWith({
    method: "access_answer",
    params: { id: "fixture-knock", decision: "accept", options: { role: "member", expiresAt: 1_700_000_500 } },
  });
});

it("lists and mutates shares on the bridge without treating a send as delivered", async () => {
  const { draft, receive, send } = fixture("shares.json") as {
    draft: Omit<ShareDraft, "recipients">;
    receive: { sourceItemId: string; states: InboxEntry["state"][] };
    send: { noWire: string; tooMany: string; shareLimit: number };
  };
  const id = `item:${receive.sourceItemId}`;
  const [unread, read, dismissed, restored] = receive.states;
  let state = unread;
  let sendReply: BridgeReply = { ok: false, error: { code: send.noWire, message: "no negotiated direct share delivery" } };
  const call = vi.fn(({ method, params }: BridgeRequest): BridgeReply => {
    switch (method) {
      case "shares_list": {
        const visible = params.dismissed ? state === dismissed : state !== dismissed;
        const items = visible ? [{
          id, kind: "share", app: draft.appId, state, createdAt: 1, actions: [],
          summary: { key: "inbox-summary-share", values: { title: draft.summary.title } },
          target: { kind: "share", id: receive.sourceItemId },
        }] : [];
        return { ok: true, value: { items, total: items.length, next: null } };
      }
      case "shares_mark_read": state = read; break;
      case "shares_dismiss": state = dismissed; break;
      case "shares_restore": state = restored; break;
      case "shares_send": return sendReply;
      default: throw new Error(method);
    }
    expect(params).toEqual({ id });
    return { ok: true, value: {} };
  });
  const { shares } = createRemotePeer(createLoopbackChannel(call));
  const expectRows = async (filter: Parameters<typeof shares.list>[0], ...states: InboxEntry["state"][]) => {
    const source = shares.list(filter);
    await vi.waitFor(() => expect(source.status()).toBe("idle"));
    expect(source.items().map((row) => row.state)).toEqual(states);
  };
  await expectRows({ app: draft.appId, unread: true, limit: 1 }, unread);
  expect(call.mock.lastCall?.[0]).toEqual({ method: "shares_list", params: { app: draft.appId, unread: true, limit: 1 } });
  await expect(shares.markRead(id)).resolves.toEqual({ ok: true });
  await expectRows(undefined, read);
  await expect(shares.dismiss(id)).resolves.toEqual({ ok: true });
  await expectRows(undefined);
  await expectRows({ dismissed: true }, dismissed);
  await expect(shares.restore(id)).resolves.toEqual({ ok: true });
  await expectRows(undefined, restored);
  const request: ShareDraft = { ...draft, recipients: [{ kind: "friend", peer: KEYS.sluggo as PeerKey }] };
  await expect(shares.send(request)).resolves.toMatchObject({ ok: false, reason: send.noWire });
  expect(call.mock.lastCall?.[0]).toEqual({ method: "shares_send", params: { draft: request } });
  sendReply = { ok: false, error: { code: send.tooMany, message: "too many", limit: "shares", max: send.shareLimit, current: 2 } };
  await expect(shares.send(request)).resolves.toMatchObject({ ok: false, reason: send.tooMany, limit: "shares", max: send.shareLimit, current: 2 });
  sendReply = { ok: true, value: null };
  await expect(shares.send(request)).resolves.toMatchObject({ ok: false, reason: "failed" });
});

type Params = Record<string, never>;
const invoke: Record<string, (peer: RemotePeer, params: Params) => Promise<unknown>> = {
  addFriend: (peer, { to, introduction }) => peer.addFriend(to, introduction),
  respondToRequest: (peer, { requestId, action }) => peer.respondToRequest(requestId, action),
  manageFriend: (peer, { personId, action, value }) => peer.manageFriend(personId, action, value),
  unblock: (peer, { personId }) => peer.unblock(personId),
  setReachability: (peer, { reachability }) => peer.setReachability(reachability),
  setPresenceAudience: (peer, { audience }) => peer.setPresenceAudience(audience),
  profileGet: (peer) => peer.profile.get(),
  profileUpdate: (peer, { patch }) => peer.profile.update(patch),
  groupCreate: (peer, { name, options }) => peer.groups.create(name, options),
  groupRename: (peer, { groupId, name }) => peer.groups.rename(groupId, name),
  groupInvite: (peer, { groupId, friend }) => peer.groups.invite(groupId, friend),
  groupRemoveMember: (peer, { groupId, friend }) => peer.groups.removeMember(groupId, friend),
  groupDelete: (peer, { groupId }) => peer.groups.delete(groupId),
  groupRespondToInvite: (peer, { inviteId, answer }) => peer.groups.respondToInvite(inviteId, answer),
  groupLeave: (peer, { groupId }) => peer.groups.leave(groupId),
  registerApp: (peer, { app }) => peer.apps.register(app),
  listApps: (peer) => peer.apps.list(),
  updateApp: (peer, { id, patch }) => peer.apps.update(id, patch),
  removeApp: (peer, { id }) => peer.apps.remove(id),
};
const appMethods = new Set(["registerApp", "listApps", "updateApp", "removeApp"]);

it("does not silently make a private app public over a legacy bridge", async () => {
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply =>
    ({ ok: true, value: method === "snapshot" ? {} : { ok: true } }));
  const { apps } = createRemotePeer(createLoopbackChannel(call));
  await expect(apps.register({ id: "garden", name: "garden", visibility: "invite_only" })).resolves.toMatchObject({ ok: false });
  await expect(apps.update("garden", { visibility: "invite_only" })).resolves.toMatchObject({ ok: false });
  expect(call.mock.calls.map(([request]) => request.method)).toEqual(["snapshot"]);
  await expect(apps.register({ id: "garden", name: "garden" })).resolves.toEqual({ ok: true });
  expect(call.mock.lastCall?.[0].method).toBe("registerApp");
});

it("carries app visibility through supported bridge writes, lists and request snapshots", async () => {
  const app = { id: "pond", name: "nancy's pond", description: "a place to share", visibility: "invite_only" } as const;
  const wire = { ...(fixture("snapshot.json") as Record<string, unknown>),
    registeredApps: [{ app: app.id, name: app.name, visibility: app.visibility }],
  };
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply => {
    if (method === "snapshot") return { ok: true, value: wire };
    if (method === "listApps") return { ok: true, value: { ok: true, value: [app] } };
    return { ok: true, value: { ok: true } };
  });
  const peer = createRemotePeer(snapshotChannel(call));
  const patch = { visibility: "invite_only" } as const;
  await expect(peer.apps.register(app)).resolves.toEqual({ ok: true });
  await expect(peer.apps.update(app.id, patch)).resolves.toEqual({ ok: true });
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "snapshot", params: {} },
    { method: "registerApp", params: { app } },
    { method: "updateApp", params: { id: app.id, patch } },
  ]);
  await expect(peer.apps.list()).resolves.toEqual({ ok: true, value: [{ ...app, relayUse: "use" }] });
  const { requests } = await peer.snapshot();
  expect(requests.incoming.find(({ person }) => person.name === "rollo")?.sharedApps).toBeUndefined();
});

it("carries and validates relay state through the app bridge", async () => {
  const key = KEYS.sluggo as PeerKey;
  const app = { id: "garden", name: "garden", relay: { key } };
  let relay: unknown = { key, provides: true, checkedAt: 100 };
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply => method === "listApps"
    ? { ok: true, value: { ok: true, value: [{ ...app, relay }] } }
    : { ok: true, value: { ok: true } });
  const { apps } = createRemotePeer(createLoopbackChannel(call));
  await expect(apps.register(app)).resolves.toEqual({ ok: true });
  expect(call.mock.lastCall?.[0]).toEqual({ method: "registerApp", params: { app } });
  await expect(apps.list()).resolves.toEqual({
    ok: true, value: [{ ...app, relayUse: "use", relay: { key, provides: true, checkedAt: 100 } }],
  });
  relay = { key, provides: true, checkedAt: -1 };
  await expect(apps.list()).resolves.toMatchObject({ ok: false, reason: "failed" });
});

it("sends a consent relay key only as request input", async () => {
  const key = KEYS.sluggo as PeerKey;
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply => method === "consent_request"
    ? { ok: true, value: { ok: true, value: { id: "consent", status: "pending" } } }
    : { ok: true, value: { ok: true } });
  const { apps } = createRemotePeer(createLoopbackChannel(call));
  const scopes = { read: [{ kind: "dataset", name: "profile" }] as const, write: [] as const };
  await expect(apps.request("garden", scopes, "offline messages", key))
    .resolves.toEqual({ ok: true, value: { id: "consent", status: "pending" } });
  expect(call.mock.lastCall?.[0]).toEqual({
    method: "consent_request", params: { app: "garden", scopes, reason: "offline messages", relay: key },
  });
  await expect(apps.request("garden", scopes, "offline messages", "invalid" as PeerKey))
    .resolves.toMatchObject({ ok: false, reason: "failed" });
  expect(call).toHaveBeenCalledTimes(1);
});

it("mirrors outbox pages, typed errors, events and queued group invites", async () => {
  const target = KEYS.sluggo as PeerKey;
  const item = {
    id: "note", kind: "note", target, payloadRef: "payload", firstSentAt: 1, expiresAt: 60001,
    attempts: 1, maxAttempts: 2, nextAttemptAt: 1000, status: "waiting",
  };
  const draft = { id: item.id, kind: item.kind, target, payloadRef: item.payloadRef };
  const page = { items: [item], next: "note" };
  const filter = { status: "waiting", after: "earlier", limit: 1 } as const;
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply => {
    switch (method) {
      case "outboxList": return { ok: true, value: page };
      case "outboxEnqueue": return { ok: true, value: item };
      case "outboxRetry": return { ok: false, error: { code: "expired", message: "outbox item expired" } };
      case "outboxCancel": return { ok: true, value: { ...item, status: "cancelled", nextAttemptAt: null } };
      case "groupInvite": return { ok: true, value: { value: "invite", queued: true } };
      default: return { ok: false, error: { code: "unknown_method", message: method } };
    }
  });
  const channel = createLoopbackChannel(call);
  const remote = createRemotePeer(channel);
  await expect(remote.outbox.list(filter)).resolves.toEqual(page);
  await expect(remote.outbox.enqueue(draft)).resolves.toEqual({ ok: true, value: item });
  await expect(remote.outbox.retry("note")).resolves.toMatchObject({ ok: false, reason: "expired" });
  await expect(remote.outbox.cancel("note")).resolves.toMatchObject({ ok: true, value: { status: "cancelled" } });
  await expect(remote.groups.invite("group", target)).resolves.toEqual({ ok: true, value: "invite", queued: true });
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "outboxList", params: filter }, { method: "outboxEnqueue", params: draft },
    { method: "outboxRetry", params: { id: "note" } }, { method: "outboxCancel", params: { id: "note" } },
    { method: "groupInvite", params: { groupId: "group", friend: target } },
  ]);
  const changed = vi.fn();
  const stop = remote.outbox.subscribe(changed);
  channel.emit({ type: "outbox.changed", item: { ...item, target: "malformed" } });
  channel.emit({ type: "changed", item });
  channel.emit({ type: "outbox.changed", item });
  stop();
  channel.emit({ type: "outbox.changed", item });
  expect(changed.mock.calls).toEqual([[{ type: "outbox.changed", item }]]);
});

it("sends app data over the bridge and shares one bridge subscription per app", async () => {
  const to = KEYS.sluggo as PeerKey;
  const call = vi.fn(({ method, params }: BridgeRequest): BridgeReply => {
    switch (method) {
      case "app_send": return { ok: true, value: params?.body === "big" ? "refused" : "delivered" };
      case "app_set_status": return { ok: true, value: { ok: false, decision: "needs_prompt" } };
      case "app_set_activity": return { ok: true, value: { ok: true } };
      case "app_get_activity": return { ok: true, value: { ok: true, value: false } };
      case "app_subscribe": return params?.app === "haruspex"
        ? { ok: false, error: { code: "refused", message: "app operation invalid_app" } } : { ok: true, value: null };
      case "app_unsubscribe": return { ok: true, value: null };
      default: return { ok: false, error: { code: "unknown_method", message: method } };
    }
  });
  const channel = createLoopbackChannel(call);
  const wall = createRemotePeer(channel).as("wall");
  await expect(wall.send(to, { x: 1 })).resolves.toBe("delivered");
  await expect(wall.send(to, "big")).resolves.toBe("refused");
  await expect(wall.setStatus({ text: "painting" })).resolves.toEqual({ ok: false, decision: "needs_prompt" });
  await expect(createRemotePeer(channel).apps.setActivity("wall", true)).resolves.toEqual({ ok: true });
  await expect(createRemotePeer(channel).apps.getActivity("wall")).resolves.toEqual({ ok: true, value: false });
  await expect(createRemotePeer(channel).as("haruspex").subscribe(() => undefined))
    .resolves.toEqual({ ok: false, reason: "invalid_app" });

  const first = vi.fn();
  const second = vi.fn();
  const one = await wall.subscribe(first);
  const two = await wall.subscribe(second);
  if (!one.ok || !two.ok) throw new Error("expected both subscriptions");
  const item = { app: "wall", from: KEYS.nancy, body: { paint: "red" } };
  channel.emit({ type: "app.data", item: { ...item, from: "forged" } });
  channel.emit({ type: "app.data", item: { ...item, app: "chess" } });
  channel.emit({ type: "app.data", item });
  one.value();
  channel.emit({ type: "app.data", item });
  two.value();
  two.value();
  channel.emit({ type: "app.data", item });
  expect(first.mock.calls).toEqual([[item]]);
  expect(second.mock.calls).toEqual([[item], [item]]);
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "app_send", params: { app: "wall", to, body: { x: 1 } } },
    { method: "app_send", params: { app: "wall", to, body: "big" } },
    { method: "app_set_status", params: { app: "wall", status: { text: "painting" } } },
    { method: "app_set_activity", params: { app: "wall", enabled: true } },
    { method: "app_get_activity", params: { app: "wall" } },
    { method: "app_subscribe", params: { app: "haruspex" } },
    { method: "app_subscribe", params: { app: "wall" } },
    { method: "app_unsubscribe", params: { app: "wall" } },
  ]);
});

const notificationFixture = fixture("notifications.json") as {
  bridge: { entry: InboxEntry; notification: Notification; undoMs: number; open: unknown };
  sync: { policyWrite: { record: { notification_policy: NotificationPolicy } } };
};

it("normalizes bare peer keys in remote notification projections", async () => {
  const { notification } = notificationFixture.bridge;
  const actor = { id: ` ${"AB".repeat(32)} `, name: "person", initials: "P", description: "", tone: "pink" as const };
  const wire = { ...notification, actor };
  const channel = createLoopbackChannel(() => ({ ok: true, value: [wire] }));
  const remote = createRemotePeer(channel);
  const listener = vi.fn();
  const stop = remote.notifications.subscribe(listener);
  channel.emit({ type: "notification", notification: wire });
  const expected = `ed25519-v1:${"ab".repeat(32)}`;
  expect(listener.mock.calls[0][0].actor.id).toBe(expected);
  expect((await remote.notifications.list())[0].actor?.id).toBe(expected);
  stop();
});

it("projects a private join receipt contact card through inbox paging and notification events", async () => {
  const { entry, notification } = notificationFixture.bridge;
  const profile = { name: "", bio: "paints comics", avatar: `blake3:${"ab".repeat(32)}`, accent: 0 };
  const from = { id: KEYS.sluggo, name: "sluggo", initials: "S", description: "", tone: "pink", profile };
  const kind = "admin-event";
  const target = { id: "receipt", kind };
  const summary = { key: "inbox-notification-member-joined", values: { name: "sluggo", app: "wall", role: "viewer" } };
  const receipt = { ...entry, id: "admin-event:receipt", kind, target, from, summary };
  const wire = { ...notification, kind, target, actor: from, title: summary, body: summary };
  const channel = createLoopbackChannel(({ method }) => ({
    ok: true, value: method === "inbox_list" ? { items: [receipt], next: null, total: 1 } : [wire],
  }));
  const remote = createRemotePeer(channel);
  const list = remote.inbox.list({ kind });
  await list.loadMore("end");
  const person = { ...from, bio: profile.bio, picture: profile.avatar, accent: 0 };
  expect(list.items()[0]?.from).toMatchObject(person);
  const listener = vi.fn();
  const stop = remote.notifications.subscribe(listener);
  try {
    channel.emit({ type: "notification", notification: wire });
    expect(listener).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: expect.objectContaining(person) }));
    expect((await remote.notifications.list())[0]?.actor).toMatchObject(person);
  } finally {
    stop();
  }
});

it("mirrors shared notification entries, caller-side filtering, and one-shot undo replies", async () => {
  const { entry, notification, open, undoMs } = notificationFixture.bridge;
  const policy = notificationFixture.sync.policyWrite.record.notification_policy;
  let undoUsed = false;
  const call = vi.fn(({ method }: BridgeRequest): BridgeReply => {
    switch (method) {
      case "inbox_act": return { ok: true, value: { open } };
      case "inbox_set_state": return { ok: false, error: { code: "not_found", message: "inbox entry not found" } };
      case "inbox_dismiss_all": return { ok: true, value: { token: "undo-token", undoMs } };
      case "inbox_undo": {
        if (undoUsed) return { ok: false, error: { code: "undo_expired", message: "inbox undo expired" } };
        undoUsed = true;
        return { ok: true, value: {} };
      }
      case "notifications_list": return { ok: true, value: [notification] };
      case "notifications_mark_read": return { ok: true, value: {} };
      case "notifications_mark_all_read": return { ok: true, value: {} };
      case "notifications_policy": return { ok: true, value: policy };
      case "notifications_set_policy": return { ok: true, value: {} };
      case "notifications_set_context": return { ok: true, value: {} };
      case "chat_mute": return { ok: true, value: null };
      case "chat_threads": return { ok: true, value: [
        { id: "thread", members: [], createdAt: 0, lastActivityAt: 0, unread: 2, muted: true },
      ] };
      default: throw new Error(method);
    }
  });
  const channel = createLoopbackChannel(call);
  const remote = createRemotePeer(channel);
  await expect(remote.inbox.act(entry.id, "open")).resolves.toEqual({ ok: true, open });
  await expect(remote.inbox.setState("missing", "read")).resolves.toMatchObject({ ok: false, reason: "not_found" });
  const dismissed = await remote.inbox.dismissAll({ kind: "share" });
  expect(dismissed.undoMs).toBe(undoMs);
  await expect(dismissed.undo()).resolves.toEqual({ ok: true });
  await expect(dismissed.undo()).resolves.toMatchObject({ ok: false, reason: "undo_expired" });
  await expect(remote.notifications.list((item) => item.app === "radio")).resolves.toEqual([notification]);
  await expect(remote.notifications.list((item) => item.urgency === "alert")).resolves.toEqual([]);
  await expect(remote.notifications.markRead(entry.id)).resolves.toEqual({ ok: true });
  await expect(remote.notifications.markAllRead({ kind: "group-invite" })).resolves.toEqual({ ok: true });
  await expect(remote.notifications.policy()).resolves.toEqual(policy);
  await expect(remote.notifications.setPolicy(policy)).resolves.toEqual({ ok: true });
  await expect(remote.notifications.setContext({ focused: true, thread: "thread" })).resolves.toEqual({ ok: true });
  await expect(remote.chat.mute("thread", true)).resolves.toEqual({ ok: true });
  await expect(remote.chat.threads()).resolves.toMatchObject([{ id: "thread", muted: true, unread: 2 }]);
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "inbox_act", params: { id: entry.id, action: "open" } },
    { method: "inbox_set_state", params: { id: "missing", state: "read" } },
    { method: "inbox_dismiss_all", params: { filter: { kind: "share" } } },
    { method: "inbox_undo", params: { token: "undo-token" } },
    { method: "inbox_undo", params: { token: "undo-token" } },
    { method: "notifications_list", params: {} },
    { method: "notifications_list", params: {} },
    { method: "notifications_mark_read", params: { entryId: entry.id } },
    { method: "notifications_mark_all_read", params: { filter: { kind: "group-invite" } } },
    { method: "notifications_policy", params: {} },
    { method: "notifications_set_policy", params: { policy } },
    { method: "notifications_set_context", params: { context: { focused: true, thread: "thread" } } },
    { method: "chat_mute", params: { thread: "thread", on: true } },
    { method: "chat_threads", params: {} },
  ]);
  const raw = vi.fn(), notifications = vi.fn(), changed = vi.fn();
  const cancelEvents = remote.subscribeEvents(raw);
  const cancelNotifications = remote.notifications.subscribe(notifications, (item) => item.app === "radio");
  const cancelChanged = remote.subscribe(changed);
  channel.emit({ type: "changed" });
  channel.emit({ type: "inbox.entry", entry });
  channel.emit({ type: "notification", notification: { ...notification, urgency: "malformed" } });
  channel.emit({ type: "notification", notification });
  channel.emit({ type: "chat.sound", notification: { ...notification, kind: "chat-message" } });
  channel.emit({ type: "notification", notification: { ...notification, app: "other" } });
  cancelEvents();
  cancelNotifications();
  cancelChanged();
  channel.emit({ type: "notification", notification });
  expect(raw.mock.calls).toEqual([
    [{ type: "inbox.entry", entry }],
    [{ type: "notification", notification }],
    [{ type: "chat.sound", notification: { ...notification, kind: "chat-message" } }],
    [{ type: "notification", notification: { ...notification, app: "other" } }],
  ]);
  expect(notifications.mock.calls).toEqual([[notification]]);
  expect(changed).toHaveBeenCalledTimes(1);
});

it("pages an inbox by cursor and refreshes the loaded range on changed", async () => {
  const { entry } = notificationFixture.bridge;
  const second = { ...entry, id: "item:share-b", target: { ...entry.target, id: "share-b" } };
  const after = { at: entry.createdAt, id: entry.id };
  let head = entry;
  const call = vi.fn(({ params }: BridgeRequest): BridgeReply => ({
    ok: true, value: { items: [params.after ? second : head], next: params.after ? null : after, total: 2 },
  }));
  const channel = createLoopbackChannel(call);
  const filter = { kind: ["share"] as const, app: "radio", limit: 1 };
  const list = createRemotePeer(channel).inbox.list(filter);
  await list.loadMore("end"); // wait for the initial page
  expect(list.items()).toEqual([entry]);
  expect(list.total()).toBe(2);
  expect(list.hasMore("start")).toBe(false);
  expect(list.hasMore("end")).toBe(true);
  await list.loadMore("end");
  expect(call.mock.calls.map(([request]) => request)).toEqual([
    { method: "inbox_list", params: filter },
    { method: "inbox_list", params: { ...filter, after } },
  ]);
  expect(list.items()).toEqual([entry, second]);
  expect(list.hasMore("end")).toBe(false);
  const stop = list.subscribe(() => undefined);
  head = { ...entry, state: "read" };
  channel.emit({ type: "changed" });
  await vi.waitFor(() => {
    expect(list.status()).toBe("idle");
    expect(list.items()).toEqual([head, second]);
  });
  stop();
  const callsBefore = call.mock.calls.length;
  channel.emit({ type: "changed" });
  expect(call).toHaveBeenCalledTimes(callsBefore);
});

describe("createRemotePeer over the shared bridge fixtures", () => {
  it("parses configured and unconfigured Rust bridge snapshots", async () => {
    for (const [file, configured] of [["device-snapshot.json", true], ["snapshot.json", false]] as const) {
      const peer = createRemotePeer(snapshotChannel(() => ({ ok: true, value: fixture(file) })));
      const snapshot = await peer.snapshot();
      expect(peer.capabilities().has("devices")).toBe(configured);
      expect(snapshot.devices.rulesTooNew).toBe(false);
      expect(snapshot.devices.entries).toHaveLength(configured ? 2 : 0);
    }
  });

  it("erases over the bridge: fixture refusals map to results and the report replays as progress", async () => {
    const devices = fixture("device-calls.json") as Record<"unconfiguredCalls" | "calls", { request: BridgeRequest; reply: BridgeReply }[]>;
    const erases = [...devices.unconfiguredCalls, ...devices.calls].filter(({ request }) => request.method === "eraseDevice");
    expect(erases.map(({ reply }) => reply.ok || reply.error.code)).toEqual(["not_implemented", "not_active"]);
    const report = {
      notified: [{ peer: KEYS.sluggo, to: "friend", outcome: "sent" }, { peer: KEYS.fritzi, to: "friend", outcome: "unreachable" }],
      backup: [{ hub: KEYS.irma, outcome: "hub_unreachable" }],
      wiped: true,
    };
    const replies: BridgeReply[] = [...erases.map(({ reply }) => reply), { ok: true, value: report }];
    const call = vi.fn((request: BridgeRequest): BridgeReply => {
      expect(request).toEqual({ method: "eraseDevice", params: {} });
      return replies.shift()!;
    });
    const peer = createRemotePeer(createLoopbackChannel(call));
    expect(await peer.devices.eraseDevice()).toEqual({ ok: false, reason: "not_implemented", capability: "deviceOps" });
    expect(await peer.devices.eraseDevice()).toEqual({ ok: false, reason: "not_active", detail: "this device or the target is not active" });
    const progress = vi.fn();
    expect(await peer.devices.eraseDevice(progress)).toEqual({ ok: true, value: report });
    expect(progress.mock.calls).toEqual(report.notified.map((notice) => [notice]));
  });

  it("renames over the bridge with the shared fixture requests and replies", async () => {
    const devices = fixture("device-calls.json") as Record<"unconfiguredCalls" | "calls", { request: BridgeRequest; reply: BridgeReply }[]>;
    const renames = [...devices.unconfiguredCalls, ...devices.calls].filter(({ request }) => request.method === "renameDevice");
    const replies = renames.map(({ reply }) => reply);
    const call = vi.fn((_: BridgeRequest): BridgeReply => replies.shift()!);
    const peer = createRemotePeer(createLoopbackChannel(call));
    const results = [];
    for (const { request } of renames) {
      const { key, label } = request.params as { key: string; label: string };
      results.push(await peer.devices.renameDevice(key, label));
    }
    expect(call.mock.calls.map(([request]) => request)).toEqual(renames.map(({ request }) => request));
    expect(results.map((result) => result.ok || result.reason)).toEqual(["not_implemented", true, "refused", "not_active"]);
  });

  it("edits and projects private device appearance separately from signed history", async () => {
    const fixtureCalls = fixture("device-calls.json") as { calls: { request: BridgeRequest; reply: BridgeReply }[] };
    const edit = fixtureCalls.calls.find(({ request }) => request.method === "editDeviceAppearance")!;
    const { key, appearance } = edit.request.params as { key: string; appearance: { icon: "tablet" } };
    const wire = fixture("device-snapshot.json") as { devices: { appearance?: unknown } };
    wire.devices.appearance = { [key]: { label: "private-studio", ...appearance } };
    const call = vi.fn((request: BridgeRequest): BridgeReply => request.method === "snapshot" ? { ok: true, value: wire } : edit.reply);
    const peer = createRemotePeer(createLoopbackChannel(call));
    expect(await peer.devices.editDeviceAppearance(key, appearance)).toEqual({ ok: true });
    expect(call).toHaveBeenCalledWith(edit.request);
    expect((await peer.snapshot()).devices.entries).toContainEqual(expect.objectContaining({ key, label: "private-studio", icon: "tablet" }));
  });

  it("projects a frozen history when device rules are too new", async () => {
    const wire = fixture("device-snapshot.json") as {
      devices: { history: unknown };
    };
    wire.devices.history = { set: null, ops: [], frozen: true, rulesTooNew: true };
    const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: wire })));
    expect((await peer.snapshot()).devices).toMatchObject({ frozen: true, rulesTooNew: true, entries: [] });
  });

  it("projects a retired Rust history without hiding its device entries", async () => {
    const wire = fixture("device-snapshot.json") as {
      devices: { history: { frozen: boolean; set: { retired: boolean } } };
    };
    wire.devices.history.frozen = true;
    wire.devices.history.set.retired = true;
    const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: wire })));
    const { devices } = await peer.snapshot();
    expect(devices).toMatchObject({ retired: true, frozen: true, rulesTooNew: false });
    expect(devices.entries).toHaveLength(2);
  });

  it("sends each fixture request and maps its reply to a peer result", async () => {
    let expected: { request: BridgeRequest; reply: BridgeReply } | undefined;
    const peer = createRemotePeer(createLoopbackChannel((request) => {
      expect(request).toEqual(expected?.request);
      return expected!.reply;
    }));
    const skipped: string[] = [];
    for (const call of calls) {
      const run = invoke[call.request.method];
      if (run === undefined) {
        skipped.push(call.request.method);
        continue;
      }
      expected = call;
      const result = await run(peer, call.request.params as Params);
      if (appMethods.has(call.request.method) && call.reply.ok) {
        let expectedValue = call.reply.value;
        if (call.request.method === "listApps") {
          const addChoice = (apps: unknown) => Array.isArray(apps)
            ? apps.map((app: unknown) => typeof app === "object" && app !== null
              ? { relayUse: "use", ...(app as object) } : app)
            : apps;
          expectedValue = Array.isArray(expectedValue)
            ? addChoice(expectedValue)
            : typeof expectedValue === "object" && expectedValue !== null && "value" in expectedValue
              ? { ...expectedValue, value: addChoice((expectedValue as { value: unknown }).value) }
              : expectedValue;
        }
        expect(result).toEqual(expectedValue);
      } else if (call.request.method.startsWith("group")) {
        expect(result).toEqual(call.reply.ok
          ? { ok: true, ...(call.reply.value === undefined ? {} : { value: call.reply.value }) }
          : { ok: false, reason: call.reply.error.code, detail: call.reply.error.message });
      } else if (call.reply.ok) {
        // a bridge from before the status sends none, which reads as no status.
        expect(result).toEqual(call.request.method === "profileGet"
          ? { status: null, ...call.reply.value as object } : { ok: true });
      } else {
        const { code, message, capability, profileError } = call.reply.error;
        expect(result).toEqual(code === "not_implemented"
          ? { ok: false, reason: "not_implemented", capability }
          : code === "invalid_profile"
          ? { ok: false, reason: "invalid_profile", error: profileError, detail: message }
          : { ok: false, reason: code === "refused" ? "refused" : "failed", detail: message });
      }
    }
    expect(skipped).toEqual(["wave"]);
  });

  it("projects the fixture snapshot into the panel view-models", async () => {
    const queued = { id: "butch-request", kind: "friend-request", target: KEYS.butch, payloadRef: '["nancy","request","13"]', status: "pending",
      attempts: 1, maxAttempts: 5, nextAttemptAt: 1, expiresAt: 2, createdAt: 0, firstSentAt: 0, updatedAt: 1, lastError: "unreachable" };
    const peer = createRemotePeer(createLoopbackChannel(({ method }) => {
      if (method === "outboxList") return { ok: true, value: { items: [queued], next: null } };
      expect(method).toBe("snapshot");
      return { ok: true, value: fixture("snapshot.json") };
    }));
    const snapshot = await peer.snapshot();

    expect(snapshot.self).toMatchObject({
      id: KEYS.nancy, name: "nancy", bio: "draws comics", accent: 42,
      avatar: "data:image/png;base64,AA==", ext: { game: 2 },
    });
    expect(snapshot.friends.groups.flatMap((group) => group.friends)
      .find(({ person }) => person.id === KEYS.sluggo)?.person.ext).toEqual({ game: 3 });
    expect(snapshot.versionNotices).toEqual({ [KEYS.sluggo]: { kind: "deprecated" } });
    expect(peer.capabilities().has("setProfile")).toBe(true);
    expect(snapshot.friends.groups.flatMap((group) => group.friends).map((friend) => ({
      id: friend.person.id, name: friend.person.name, presence: friend.presence, alias: friend.alias, tags: friend.tags,
    }))).toEqual([
      { id: KEYS.fritzi, name: "fritzi", presence: "unknown", alias: undefined, tags: [] },
      { id: KEYS.sluggo, name: "sluggo", presence: "online", alias: "slug", tags: ["pond"] },
    ]);
    expect(snapshot.requests.incoming.map(({ person, status, introduction }) => [person.name, status, introduction]))
      .toEqual([
        ["oona goosepimple", "accepted", undefined],
        ["phil fumble", "declined", undefined],
        ["rollo", "ignored", "we met at the pond"],
      ]);
    expect(snapshot.requests.pendingCount).toBe(0);
    expect(snapshot.requests.incoming.find(({ person }) => person.name === "rollo")?.sharedApps)
      .toEqual({ claim: "unverified", moreCount: 0, apps: [{ app: "pond", name: "nancy's pond" }] });
    expect(snapshot.requests.outgoing.map(({ person, status }) => [person.id, status])).toEqual([
      [KEYS.sluggo, "accepted"],
      [KEYS.butch, "pending"],
      [KEYS.fritzi, "accepted"],
    ]);
    expect(snapshot.requests.outgoing.find(({ person }) => person.id === KEYS.butch))
      .toMatchObject({ delivery: "queued", outboxId: "butch-request" });
    expect(snapshot.attempts[KEYS.butch]).toMatchObject({ state: "pending", introduction: "hi butch, it is nancy" });
    expect(snapshot.blocked.map((person) => person.id)).toEqual([KEYS.irma]);
    expect(snapshot.presence).toEqual({ audience: "everyone" });
    expect(snapshot.reachability).toBe("friends");
    expect(snapshot.connection).toBe("online");
    expect(snapshot.findings).toEqual([]);
    expect(snapshot.outbox).toEqual({ pending: 1, failed: 0 });
    expect(snapshot.inbox).toEqual({
      unread: 2, actionable: 0,
      byKind: { "friend-request": { unread: 0, actionable: 0 }, "request-outcome": { unread: 2, actionable: 0 } },
    });
    expect(snapshot.shares).toEqual({ total: 0, unread: 0 });
    expect(peer.capabilities().has("retry")).toBe(true);
    expect(snapshot.groups).toEqual({ owned: [], memberOf: [], invites: [] });
    expect(peer.capabilities().has("groups")).toBe(true);
  });

  it("ignores an apps hint on a relayed request", async () => {
    const wire = fixture("snapshot.json") as { pendingRequests: { relayed_by: string | null; extra: Record<string, unknown> }[] };
    const request = wire.pendingRequests.find(({ extra }) => "haruspex.request_apps" in extra)!;
    request.relayed_by = KEYS.sluggo;
    const peer = createRemotePeer(snapshotChannel(() => ({ ok: true, value: wire })));
    const snapshot = await peer.snapshot();
    const view = snapshot.requests.incoming.find(({ person }) => person.name === "rollo");
    expect(view?.relayed).toBe(true);
    expect(view?.sharedApps).toBeUndefined();
  });

  it("names the friends who know a request's sender", async () => {
    const slug = "ed25519-v1:f2de2ad396bb585c87c1584ac40776668a9ef65f309df76b7046c89a0399915d";
    const wire = { ...(fixture("snapshot.json") as Record<string, unknown>), mutualFriends: { '["rollo","request","1"]': [slug] } };
    const peer = createRemotePeer(snapshotChannel(() => ({ ok: true, value: wire })));
    const { incoming } = (await peer.snapshot()).requests;
    expect(incoming.find(({ person }) => person.name === "rollo")?.mutualFriends).toEqual(["slug"]);
    expect(incoming.filter(({ mutualFriends }) => mutualFriends !== undefined)).toHaveLength(1);
  });

  it("advertises ignore and preserves the suppression finding", async () => {
    const finding = { code: "requests_suppressed", count: 2, detail: "2 requests suppressed" };
    const wire = { ...(fixture("snapshot.json") as Record<string, unknown>), findings: [finding] };
    const peer = createRemotePeer(snapshotChannel(() => ({ ok: true, value: wire })));
    expect(peer.capabilities().has("ignoreRequest")).toBe(true);
    expect((await peer.snapshot()).findings).toEqual([finding]);
  });

  it("projects groups from bridge records for the owner view", async () => {
    const wire = fixture("snapshot.json") as Record<string, unknown>;
    wire.groups = {
      owned: [{
        row: {
          recordKind: "peer_group", id: "group-1", revision: 0, updatedAt: 1, deletedAt: null,
          version: 1, value: {},
        },
        body: { groupId: "group-1", card: { name: "garden", avatar: `blake3:${"AB".repeat(32)}`, created_at: 7 }, members: [], pending: [] },
      }],
      memberOf: [],
      invites: [],
    };
    wire.groupAvatars = { [`blake3:${"ab".repeat(32)}`]: { avatar: "data:image/png;base64,AA==" } };
    const peer = createRemotePeer(snapshotChannel(() => ({ ok: true, value: wire })));

    expect((await peer.snapshot()).groups.owned).toMatchObject([{
      id: "group-1", name: "garden", owner: { id: KEYS.nancy, name: "nancy" },
      members: [], pendingInvites: [], avatar: "data:image/png;base64,AA==", createdAt: 7,
    }]);
  });
});

describe("createRemotePeer", () => {
  it("returns a failed app result when the bridge is not ready", async () => {
    const peer = createRemotePeer(createLoopbackChannel(() => ({
      ok: false, error: { code: "not_ready", message: "no peer is ready" },
    })));
    expect(await peer.apps.list()).toEqual({ ok: false, reason: "failed", detail: "no peer is ready" });
  });

  it("keeps an older bridge read-only without accepting a malformed profile", async () => {
    const {
      profile: own, avatars: _avatars, friendProfileExt: _friendExt, friendStatus: _friendStatus,
      versionNotices: _notices, registeredApps: _apps, access: _access,
      deviceOps: _deviceOps, deviceLink: _deviceLink, ...base
    } = fixture("snapshot.json") as Record<string, unknown>;
    let snapshot: unknown = base;
    const call = vi.fn((_request: BridgeRequest): BridgeReply => ({ ok: true, value: snapshot }));
    const peer = createRemotePeer(snapshotChannel(call));

    const view = await peer.snapshot();
    expect(view.self.name).toBe("nancy");
    expect(view.requests.incoming.every(({ sharedApps }) => sharedApps === undefined)).toBe(true);
    expect(peer.capabilities().has("setProfile")).toBe(false);
    expect(await peer.profile.update({ bio: "new bio" })).toEqual({
      ok: false, reason: "not_implemented", capability: "setProfile",
    });
    expect(call.mock.calls.map(([request]) => request.method)).not.toContain("setProfile");

    snapshot = { ...base, profile: own };
    await expect(peer.snapshot()).rejects.toThrow();
  });

  it("calls subscribers on a changed event until cancelled", () => {
    const channel = createLoopbackChannel(() => ({ ok: true, value: null }));
    const listener = vi.fn();
    const cancel = createRemotePeer(channel).subscribe(listener);
    channel.emit({ type: "changed" });
    channel.emit({ type: "other" });
    cancel();
    channel.emit({ type: "changed" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("re-reads the snapshot for the panel when the remote channel reports a change", async () => {
    let wire = fixture("snapshot.json") as Record<string, unknown>;
    const listeners = new Set<(event: { type: string }) => void>();
    let snapshotReads = 0;
    const channel: Channel = {
      async call({ method, params }) {
        if (method === "outboxList") return { ok: true, value: { items: [], next: null } };
        if (method === "snapshot") {
          snapshotReads++;
          return { ok: true, value: wire };
        }
        if (method === "profileUpdate") {
          wire = {
            ...wire,
            profile: { ...(wire.profile as Record<string, unknown>), ...(params.patch as object) },
          };
          for (const listener of listeners) listener({ type: "changed" });
          return { ok: true, value: null };
        }
        return { ok: false, error: { code: "unknown_method", message: method } };
      },
      onEvent(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const peer = createRemotePeer(channel);
    let displayedName = (await peer.snapshot()).self.name;
    const refresh = async () => { displayedName = (await peer.snapshot()).self.name; };
    peer.subscribe(() => { void refresh(); });

    await peer.profile.update({ name: "nancy ritz" });
    await vi.waitFor(() => expect(displayedName).toBe("nancy ritz"));

    expect(snapshotReads).toBe(2);
  });

  it("reads settings and maps typed setting locks through the bridge", async () => {
    const settings = {
      presence: "everyone",
      requests: "not_allowed",
      reachability: "friends",
      relay_use: {},
      locks: { requests: { value: "not_allowed", reason: "a school account" } },
    };
    const snapshot = { ...(fixture("snapshot.json") as Record<string, unknown>), settings };
    const peer = createRemotePeer(snapshotChannel(({ method, params }) => {
      if (method === "settings_get") return { ok: true, value: settings };
      if (method === "snapshot") return { ok: true, value: snapshot };
      if (method === "settings_update") {
        expect(params).toEqual({ patch: { requests: "allowed" } });
        return {
          ok: false,
          error: {
            code: "locked",
            setting: "requests",
            message: "requests is set by the app: a school account",
          },
        };
      }
      return { ok: false, error: { code: "unknown_method", message: method } };
    }));

    expect(await peer.settings.get()).toEqual(settings);
    expect((await peer.snapshot()).settings).toEqual(settings);
    expect(await peer.settings.update({ requests: "allowed" })).toEqual({
      ok: false, reason: "locked", setting: "requests",
      detail: "requests is set by the app: a school account",
    });
  });

  it("maps typed limit_reached replies and the bridge limits, clamped, into the snapshot", async () => {
    const snapshot = { ...(fixture("snapshot.json") as Record<string, unknown>), limits: { friends: 2, groups: 0 } };
    const limited = { code: "limit_reached", message: "friends limit reached (2 of 2)", limit: "friends", max: 2, current: 2 };
    const peer = createRemotePeer(snapshotChannel(({ method }) => {
      if (method === "snapshot") return { ok: true, value: snapshot };
      if (method === "groupCreate") return { ok: false, error: { ...limited, limit: "groups", max: 1, current: 1 } };
      if (method === "unblock") return { ok: false, error: { code: "limit_reached", message: "no fields" } };
      return { ok: false, error: limited };
    }));

    expect(await peer.respondToRequest("request-1", "accept")).toEqual({
      ok: false, reason: "limit_reached", limit: "friends", max: 2, current: 2, detail: limited.message,
    });
    expect(await peer.groups.create("garden")).toMatchObject({ ok: false, reason: "limit_reached", limit: "groups", max: 1 });
    expect(await peer.unblock(KEYS.irma)).toEqual({ ok: false, reason: "failed", detail: "no fields" });
    expect((await peer.snapshot()).limits).toMatchObject({
      effective: { friends: 2, groups: 1, notificationDisplay: 99 }, current: { friends: 2, pendingRequests: 0 },
    });
  });

  it("reports a broken channel as failed and a failed snapshot as an error", async () => {
    const peer = createRemotePeer(createLoopbackChannel(({ method }) => {
      if (method === "unblock") throw new Error("channel closed");
      return { ok: false, error: { code: "failed", message: "store unavailable" } };
    }));
    expect(await peer.unblock(KEYS.irma)).toEqual({ ok: false, reason: "failed", detail: "channel closed" });
    await expect(peer.snapshot()).rejects.toThrow("store unavailable");
  });
});
