import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import { createLoopbackChannel } from "../testing/peer/bridge-channel.js";
import {
  createRemotePeer, type BridgeReply, type BridgeRequest, type Channel, type RemotePeer,
} from "./remote.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/peer/${name}`, import.meta.url), "utf8"));

const calls = fixture("calls.json") as { request: BridgeRequest; reply: BridgeReply }[];
const KEYS = {
  nancy: "ed25519-v1:f0826b2c31f5b67b0ee73fb040548cd34bce4ac660973063c8243d175e34940d",
  sluggo: "ed25519-v1:f2de2ad396bb585c87c1584ac40776668a9ef65f309df76b7046c89a0399915d",
  fritzi: "ed25519-v1:7d702d3e1b691ab66035be131af5811c6a58e09a2a7ec1f3a39cc109a013c4bf",
  butch: "ed25519-v1:8cfefff1774bbc0f17b7c8fa7c5b4babf023a5d8e943406e1f5b68b970d68f53",
  irma: "ed25519-v1:a17149aef5f28788e25a00d4ef892d4e44c5172fb3a9647abb78a08aa0c018d6",
};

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
};

describe("createRemotePeer over the shared bridge fixtures", () => {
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
      if (call.request.method.startsWith("group")) {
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
    const peer = createRemotePeer(createLoopbackChannel(({ method }) => {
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
        ["rollo", "pending", "we met at the pond"],
      ]);
    expect(snapshot.requests.pendingCount).toBe(1);
    expect(snapshot.requests.outgoing.map(({ person, status }) => [person.id, status])).toEqual([
      [KEYS.sluggo, "accepted"],
      [KEYS.butch, "pending"],
      [KEYS.fritzi, "accepted"],
    ]);
    expect(snapshot.attempts[KEYS.butch]).toMatchObject({ state: "pending", introduction: "hi butch, it is nancy" });
    expect(snapshot.blocked.map((person) => person.id)).toEqual([KEYS.irma]);
    expect(snapshot.presence).toEqual({ audience: "everyone" });
    expect(snapshot.reachability).toBe("friends");
    expect(snapshot.connection).toBe("online");
    expect(snapshot.findings).toEqual([]);
    expect(snapshot.groups).toEqual({ owned: [], memberOf: [], invites: [] });
    expect(peer.capabilities().has("groups")).toBe(true);
  });

  it("projects groups from bridge records for the owner view", async () => {
    const wire = fixture("snapshot.json") as Record<string, unknown>;
    wire.groups = {
      owned: [{
        row: {
          recordKind: "peer_group", id: "group-1", revision: 0, updatedAt: 1, deletedAt: null,
          version: 1, value: {},
        },
        body: { groupId: "group-1", card: { name: "garden" }, members: [], pending: [] },
      }],
      memberOf: [],
      invites: [],
    };
    const peer = createRemotePeer(createLoopbackChannel(() => ({ ok: true, value: wire })));

    expect((await peer.snapshot()).groups.owned).toMatchObject([{
      id: "group-1", name: "garden", owner: { id: KEYS.nancy, name: "nancy" },
      members: [], pendingInvites: [],
    }]);
  });
});

describe("createRemotePeer", () => {
  it("keeps an older bridge read-only without accepting a malformed profile", async () => {
    const {
      profile: own, avatars: _avatars, friendProfileExt: _friendExt, friendStatus: _friendStatus,
      versionNotices: _notices, ...base
    } = fixture("snapshot.json") as Record<string, unknown>;
    let snapshot: unknown = base;
    const call = vi.fn(() => ({ ok: true as const, value: snapshot }));
    const peer = createRemotePeer(createLoopbackChannel(call));

    expect((await peer.snapshot()).self.name).toBe("nancy");
    expect(peer.capabilities().has("setProfile")).toBe(false);
    expect(await peer.profile.update({ bio: "new bio" })).toEqual({
      ok: false, reason: "not_implemented", capability: "setProfile",
    });
    expect(call).toHaveBeenCalledTimes(1);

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
      locks: { requests: { value: "not_allowed", reason: "a school account" } },
    };
    const snapshot = { ...(fixture("snapshot.json") as Record<string, unknown>), settings };
    const peer = createRemotePeer(createLoopbackChannel(({ method, params }) => {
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
    const peer = createRemotePeer(createLoopbackChannel(({ method }) => {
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
      effective: { friends: 2, groups: 1, notificationDisplay: 99 }, current: { friends: 2, pendingRequests: 1 },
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
