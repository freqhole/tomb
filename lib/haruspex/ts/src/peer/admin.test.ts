import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AdminInviteInfo, AdminUserSummary } from "../admin/users.js";
import type { KnockRow } from "../admin/knocks.js";
import { createMemoryDeviceOpStore } from "../devices/memory.js";
import { createAddKey, createGenesis, createRemoveKey } from "../devices/statement.js";
import type { FreqholeRole } from "../permissions/index.js";
import type { StrongAuthorizer } from "../knock/types.js";
import { RemoteAdminRequestSchema } from "../protocol/codegen/schema.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { castAddressSigner, castKey, castSigner } from "../testing/peer/cast.js";
import { buildAddressWorld, countingTransport } from "../testing/peer/world.js";
import { PeerAdminError, type AdminRequest, type AdminRequestDecision, type AdminRequestExpiry, type AdminResource, type LocalAdminAuthority } from "./admin.js";
import { writeJoinedApp } from "./core/joined-apps.js";

interface Fixture {
  resource: AdminResource;
  appResource?: AdminResource;
  app?: { resource: AdminResource; now: number; expiresAt: number; requests: NonNullable<Fixture["requests"]> };
  members: { id: string; role: FreqholeRole }[];
  requests?: Pick<AdminRequest, "id" | "status" | "createdAt">[];
  invites?: { code: string; type: string; role?: FreqholeRole; expiresAt?: number }[];
}

function fixture<T>(name: string): Fixture & { expected: T } {
  return JSON.parse(readFileSync(new URL(`../../../rust/fixtures/scenarios/admin/${name}.json`, import.meta.url), "utf8"));
}

const names = ["agnes", "nancy", "sluggo", "fritzi", "butch"] as const;
function setup(seed: Fixture, strongAuthorizer?: StrongAuthorizer, requestExpiry?: () => Promise<AdminRequestExpiry>) {
  const accounts = new Map<string, AdminUserSummary>(seed.members.map(({ id, role }) =>
    [id, { id, username: id, role, created_at: 0, updated_at: 0, haruspex_user_id: "not-in-public-projection" }]));
  const knocks = new Map<string, KnockRow>(seed.requests?.map(({ id, status, createdAt }) =>
    [id, { id, username: id, status, created_at: createdAt / 1000, node_id: "private-device", message: "hello" }]));
  const invites = new Map<string, AdminInviteInfo>(seed.invites?.map(({ code, type, role, expiresAt }) =>
    [code, { code, code_type: type, grants_role: role ?? "member", created_at: 0, is_active: true,
      expires_at: expiresAt === undefined ? undefined : expiresAt / 1000 }]));
  const dispatchOrThrow = vi.fn(async (command: string, args?: unknown) => {
    const { user_id, role, include_deleted, limit, offset, knock_id, code } = (args ?? {}) as Record<string, string>;
    switch (command) {
      case "resource_members_list":
      case "users_list":
        return [...accounts.values()].filter((row) => (include_deleted || row.deleted_at == null) && (!role || row.role === role))
          .slice(Number(offset) || 0, limit ? (Number(offset) || 0) + Number(limit) : undefined);
      case "resource_members_get": case "users_get": return accounts.get(user_id);
      case "resource_members_update_role": case "users_update_role": accounts.get(user_id)!.role = role; return;
      case "resource_members_delete": case "users_delete": accounts.get(user_id)!.deleted_at = 1; return;
      case "resource_members_restore": case "users_restore": accounts.get(user_id)!.deleted_at = null; return;
      case "knocks_list": return [...knocks.values()].filter((row) => row.status === "pending");
      case "knocks_list_all": return [...knocks.values()];
      case "knocks_accept": knocks.get(knock_id)!.status = "accepted"; return;
      case "knocks_reject": knocks.get(knock_id)!.status = "rejected"; return;
      case "knocks_ignore": throw new PeerAdminError("not_implemented", "no persistent suppression in this hub adapter");
      case "resource_knocks_list":
        return [...knocks.values()].map((row) => ({
          id: row.id, name: row.username, message: row.message, status: row.status, createdAt: row.created_at * 1000,
        }));
      case "resource_knocks_decide": {
        const { decision } = args as { decision: AdminRequestDecision };
        if (decision.kind === "ignore") knocks.delete(knock_id);
        else knocks.get(knock_id)!.status = decision.kind === "accept" ? "accepted" : "rejected";
        return;
      }
      case "invites_list": return [...invites.values()];
      case "invites_generate": return { codes: [{ code: "cobweb-key" }] };
      case "invites_update_role": invites.get(code)!.grants_role = role; return;
      case "invites_revoke": invites.get(code)!.is_active = false; return;
      default: throw new Error(`unexpected dispatch: ${command}`);
    }
  });
  let tail: Promise<unknown> = Promise.resolve();
  const dials: string[] = [];
  const world = buildAddressWorld(names, (transport) => countingTransport(transport, dials), undefined, (name) => {
    if (name === "butch") return {};
    const adminAuthority: LocalAdminAuthority = {
      resources: () => [seed.resource, { ...seed.resource, id: "other" }, seed.resource],
      async withResource(resource, run) {
        if (resource.id !== seed.resource.id || resource.kind !== seed.resource.kind) return undefined;
        const next = tail.then(() => run({
          // sluggo's facade is intentionally bound to a different authenticated session.
          identity: castKey(name === "sluggo" ? "agnes" : name),
          async roleOf(identity) {
            // the mis-bound session answers for its own admin identity; only the facade's identity check refuses it.
            const member = name === "sluggo" ? "agnes" : names.find((candidate) => castKey(candidate) === identity);
            const row = member && accounts.get(member);
            return row && row.deleted_at == null ? row.role as FreqholeRole : null;
          },
          dispatch: { dispatchOrThrow },
          strongAuthorizer,
          requestExpiry,
        }));
        tail = next.catch(() => undefined);
        return next;
      },
    };
    return { adminAuthority };
  });
  return { ...world, dispatchOrThrow, dials, accounts };
}

const replyFrame = (result: unknown, v = 1) =>
  new TextEncoder().encode(JSON.stringify({ type: "haruspex:admin-reply", v, result }));
const refused = { reason: "failed", message: "remote administration unavailable" };

describe("exact routed app administration", () => {
  it("uses the explicitly held app and endpoint without an open, discovery, or local fallback", async () => {
    const phone = castAddressSigner("nancy.phone");
    const desktop = castAddressSigner("nancy.desktop");
    const identity = castSigner("nancy");
    const ops = createMemoryDeviceOpStore();
    const genesis = await createGenesis(identity);
    const phoneAdded = await createAddKey(identity.key, identity, phone, [genesis.id], UnixMillisSchema.parse(0));
    const desktopAdded = await createAddKey(identity.key, identity, desktop, [phoneAdded.id], UnixMillisSchema.parse(0));
    await ops.put(identity.key, [genesis, phoneAdded, desktopAdded]);
    const dials: string[] = [];
    const { peers: { "nancy.phone": peer }, stores, network, clock } = buildAddressWorld(["nancy.phone"],
      transport => countingTransport(transport, dials), undefined, () => ({ devices: { identity: identity.key, ops } }));
    const app = { kind: "app", id: "wall" } as const;
    const authorities = [castKey("agnes"), desktop.key];
    const received = vi.fn();
    const stopped = authorities.map((authority) => network.transportFor(authority).onStream(async (from, stream) => {
      for await (const frame of stream.frames()) {
        const envelope = RemoteAdminRequestSchema.parse(JSON.parse(new TextDecoder().decode(frame)));
        received(authority, from, envelope.params);
        await stream.send(replyFrame({ status: "ok", value: [{ id: authority, name: "member", role: "member", status: "active" }] }));
      }
    }));
    try {
      // let startup's joined-app access pass finish first, so the joined apps written next are only reached through admin.
      await peer.idle();
      for (const authority of authorities) await writeJoinedApp({ store: stores["nancy.phone"], clock }, authority, app.id, true);
      const joined = (await peer.snapshot()).access.joinedApps ?? [];
      expect(joined).toHaveLength(2);
      const admins = await Promise.all(joined.map(({ app, authority }) => peer.admin({ kind: "app", id: app }, authority)));
      await expect(peer.admin(app)).rejects.toMatchObject({ reason: "not_admin" });
      await expect(peer.administeredResources()).resolves.toEqual([]);
      await expect(peer.admin({ ...app, kind: "hub" }, authorities[0])).rejects.toMatchObject(refused);
      await expect(peer.admin(app, "")).rejects.toMatchObject(refused);
      expect(dials).toEqual([]);
      expect(received).not.toHaveBeenCalled();

      for (const [index, admin] of admins.entries()) {
        const { authority } = joined[index];
        await expect(admin.members.list()).resolves.toMatchObject([{ id: authority }]);
        expect(received).toHaveBeenLastCalledWith(authority, phone.key, { resource: app, request: { kind: "list_members" } });
      }
      expect(dials).toEqual(joined.map(({ authority }) => authority));
      expect(received).toHaveBeenCalledTimes(2);
      await ops.put(identity.key, [await createRemoveKey(identity.key, identity, desktop.key, [desktopAdded.id], clock.now())]);
      const desktopAdmin = admins[joined.findIndex(({ authority }) => authority === desktop.key)];
      await expect(desktopAdmin.requests.decide("request", { kind: "accept", role: "viewer" })).rejects.toMatchObject(refused);
      expect(dials).toHaveLength(2);
      expect(received).toHaveBeenCalledTimes(2);
    } finally {
      stopped.forEach(stop => stop());
      await peer.close();
      await network.settle();
    }
  });

  it("checks the first same-stream reply and never resends a refused, malformed, or unanswered write", async () => {
    const dials: string[] = [];
    const { peers: { nancy: peer }, network, clock } = buildAddressWorld(["nancy"], transport => countingTransport(transport, dials));
    const authority = castKey("agnes");
    const app = { kind: "app", id: "wall" } as const;
    const frames = [
      replyFrame({ status: "ok", value: null }),
      replyFrame({ status: "unavailable" }),
      replyFrame({ status: "ok", value: { not: "a null write result" } }),
      replyFrame({ status: "ok", value: null }, 2),
      new TextEncoder().encode("{broken"),
      null, // close without a reply
      undefined, // keep the stream open until timeout
    ];
    let streams = 0;
    let closed = 0;
    const seen = vi.fn();
    const stop = network.transportFor(authority).onStream(async (_, stream) => {
      const response = frames[streams++];
      for await (const frame of stream.frames()) {
        seen(RemoteAdminRequestSchema.parse(JSON.parse(new TextDecoder().decode(frame))).params);
        if (response === null) stream.close();
        else if (response !== undefined) {
          const sending = [stream.send(response)];
          if (response === frames[3]) sending.push(stream.send(frames[0]!));
          await Promise.all(sending);
        }
      }
      closed++;
    });
    try {
      const admin = await peer.admin(app, authority);
      await expect(admin.members.remove("member")).resolves.toBeUndefined();
      for (let index = 1; index < frames.length - 1; index++) {
        await expect(admin.members.remove("member")).rejects.toMatchObject(refused);
      }
      const attempt = expect(admin.members.remove("member")).rejects.toMatchObject(refused);
      await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(frames.length));
      clock.advance(10_000);
      await attempt;
      await network.settle();
      expect(closed).toBe(frames.length);
      expect(dials).toEqual(frames.map(() => authority));
      expect(seen.mock.calls).toEqual(frames.map(() => [{ resource: app, request: { kind: "remove", id: "member" } }]));
    } finally {
      stop();
      await peer.close();
    }
  });

  it("reads request expiry only from the exact route and refuses a reply that is not absolute", async () => {
    const { peers: { nancy: peer }, network } = buildAddressWorld(["nancy"]);
    const authority = castKey("agnes");
    const app = { kind: "app", id: "wall" } as const;
    const replies = ["absolute", null, false, "inactive"];
    const seen = vi.fn();
    const stop = network.transportFor(authority).onStream(async (_, stream) => {
      for await (const frame of stream.frames()) {
        seen(RemoteAdminRequestSchema.parse(JSON.parse(new TextDecoder().decode(frame))).params);
        await stream.send(replyFrame({ status: "ok", value: replies[seen.mock.calls.length - 1] }));
      }
    });
    try {
      const admin = await peer.admin(app, authority);
      await expect(admin.requests.expiry()).resolves.toBe("absolute");
      for (let index = 1; index < replies.length; index++) await expect(admin.requests.expiry()).rejects.toMatchObject(refused);
      expect(seen.mock.calls).toEqual(replies.map(() => [{ resource: app, request: { kind: "request_expiry" } }]));
    } finally {
      stop();
      await peer.close();
    }
  });
});

describe("shared local administration fixtures", () => {
  it("rechecks the authenticated identity and protects root and the last admin", async () => {
    const seed = fixture<Record<"outsider" | "forgedProof" | "replayedProof" | "memberOnlyRole" | "rootChange" | "rootRemoval" | "retainedHandle" | "finalAdminRemoval", string>>(
      "member-authority",
    );
    const { peers, dispatchOrThrow, dials } = setup(seed, {
      async requireStrong(actor, operation, assertion) {
        const signed = JSON.stringify(["peer.admin", "hub", "host", "member", "remove", "nancy", null]);
        return { ok: true, value: { operation: actor.nodeId === castKey("agnes") && assertion?.proof === signed ? signed : "wrong", proof: "test" } };
      },
    });
    try {
      const { resource, expected } = seed;
      await expect(peers.sluggo.admin(resource)).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.fritzi.admin(resource)).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.butch.admin(resource)).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.agnes.admin({ ...resource, id: "other" })).rejects.toMatchObject({ reason: expected.outsider });
      await expect(peers.agnes.administeredResources()).resolves.toEqual([resource]);
      await expect(peers.sluggo.administeredResources()).resolves.toEqual([]);
      expect(dispatchOrThrow).not.toHaveBeenCalled();
      const agnes = await peers.agnes.admin(resource);
      const nancy = await peers.nancy.admin(resource);
      await expect(agnes.members.remove("nancy", { proof: "forged" })).rejects.toMatchObject({ reason: expected.forgedProof });
      await expect(agnes.members.changeRole("nancy", "viewer", {
        proof: '["peer.admin","hub","host","member","remove","nancy",null]',
      })).rejects.toMatchObject({ reason: expected.replayedProof });
      await agnes.members.changeRole("sluggo", "blocked");
      expect(await agnes.members.list()).toContainEqual({
        id: "sluggo", name: "sluggo", role: expected.memberOnlyRole, status: "active",
      });

      await expect(agnes.invites.generate({ role: "blocked" as never }))
        .rejects.toMatchObject({ reason: "invalid_role" });
      // malformed JavaScript callers cannot offer root either.
      await expect(agnes.members.changeRole("sluggo", "root" as never)).rejects.toMatchObject({ reason: expected.rootChange });
      await expect(agnes.members.remove("root")).rejects.toMatchObject({ reason: expected.rootRemoval });
      await agnes.members.changeRole("sluggo", "viewer");
      await agnes.members.remove("sluggo");
      await agnes.members.restore("sluggo");
      await Promise.all([
        agnes.members.remove("nancy", { proof: '["peer.admin","hub","host","member","remove","nancy",null]' }),
        expect(agnes.members.changeRole("agnes", "member")).rejects.toMatchObject({ reason: expected.finalAdminRemoval }),
      ]);
      await expect(nancy.members.list()).rejects.toMatchObject({ reason: expected.retainedHandle });
      await expect(agnes.members.remove("agnes")).rejects.toMatchObject({ reason: expected.finalAdminRemoval });
      expect(await agnes.members.list({ includeRemoved: true, limit: 1, offset: 1 }))
        .toEqual([{ id: "nancy", name: "nancy", role: "admin", status: "removed" }]);
      expect(await agnes.members.list()).toContainEqual({ id: "sluggo", name: "sluggo", role: "viewer", status: "active" });
      expect(dials).toEqual([]);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("keeps only one admin when two step down on the same app", async () => {
    const seed = fixture<{ finalAdminRemoval: string }>("member-authority");
    const resource = seed.appResource!;
    const { peers, dispatchOrThrow } = setup({ ...seed, resource }, {
      async requireStrong(actor, operation, assertion) {
        const who = actor.nodeId === castKey("agnes") ? "agnes" : "nancy";
        const signed = JSON.stringify(["peer.admin", resource.kind, resource.id, "member", "change-role", who, "member"]);
        return operation === signed && assertion?.proof === who
          ? { ok: true, value: { operation, proof: who } }
          : { ok: false, error: { kind: "invalid-proof" } };
      },
    });
    try {
      const [a, b] = await Promise.all([peers.agnes.admin(resource), peers.nancy.admin(resource)]);
      const results = await Promise.allSettled([
        a.members.changeRole("agnes", "member", { proof: "agnes" }),
        b.members.changeRole("nancy", "member", { proof: "nancy" }),
      ]);
      expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
      expect(results[1]).toMatchObject({ reason: { reason: seed.expected.finalAdminRemoval } });
      await expect(a.members.list()).rejects.toMatchObject({ reason: "not_admin" });
      expect((await b.members.list()).filter(({ role }) => role === "admin").map(({ id }) => id)).toEqual(["nancy"]);
      expect(dispatchOrThrow.mock.calls.every(([method]) => method.startsWith("resource_members_"))).toBe(true);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("keeps app acceptance and ignore out of hub registration", async () => {
    const seed = fixture<unknown>("requests-and-invites");
    const { resource, now, expiresAt, requests } = seed.app!;
    const { peers, clock, dispatchOrThrow } = setup({ ...seed, resource, requests });
    try {
      const admin = await peers.agnes.admin(resource);
      for (const call of [
        () => admin.invites.list(), () => admin.invites.generate({ role: "viewer", uses: 3 }),
        () => admin.invites.changeRole("code", "viewer"), () => admin.invites.revoke("code"),
        () => admin.invites.shareText("code"), () => admin.invites.payload("code"),
      ]) {
        await expect(call()).rejects.toMatchObject({ reason: "not_implemented" });
      }
      await expect(admin.requests.decide("candidate", { kind: "accept", role: "viewer", expiresAt: 0 }))
        .rejects.toMatchObject({ reason: "invalid_options" });
      const decision = { kind: "accept", role: "viewer", expiresAt: clock.now() + expiresAt - now } as const;
      await admin.requests.decide("candidate", decision);
      await admin.requests.decide("ignore", { kind: "ignore" });
      expect(dispatchOrThrow).toHaveBeenCalledWith("resource_knocks_decide", { knock_id: "candidate", decision });
      expect(dispatchOrThrow.mock.calls.every(([method]) => method.startsWith("resource_knocks_"))).toBe(true);
      expect(await admin.requests.list(true)).toEqual([
        { id: "candidate", name: "candidate", message: "hello", status: "accepted", createdAt: 1000 },
      ]);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("reports enforced expiry only for an opted-in app session, never a hub or a stale admin", async () => {
    const seed = fixture<unknown>("requests-and-invites");
    const { resource, requests } = seed.app!;
    const answer = vi.fn(async (): Promise<AdminRequestExpiry> => "absolute");
    const app = setup({ ...seed, resource, requests }, undefined, answer);
    const hub = setup(seed, undefined, answer);
    const plain = setup({ ...seed, resource, requests });
    try {
      const admin = await app.peers.agnes.admin(resource);
      await expect(admin.requests.expiry()).resolves.toBe("absolute");
      await expect((await plain.peers.agnes.admin(resource)).requests.expiry()).rejects.toMatchObject({ reason: "not_implemented" });
      await expect((await hub.peers.agnes.admin(seed.resource)).requests.expiry()).rejects.toMatchObject({ reason: "not_implemented" });
      answer.mockResolvedValueOnce("inactive" as never);
      await expect(admin.requests.expiry()).rejects.toMatchObject({ reason: "failed" });
      app.accounts.get("agnes")!.role = "viewer";
      await expect(admin.requests.expiry()).rejects.toMatchObject({ reason: "not_admin" });
      expect(answer).toHaveBeenCalledTimes(2);
      expect([app, hub, plain].flatMap(({ dispatchOrThrow }) => dispatchOrThrow.mock.calls)).toEqual([]);
    } finally {
      await Promise.all([app, hub, plain].flatMap(({ peers }) => Object.values(peers).map((peer) => peer.close())));
    }
  });

  it("rechecks authority between filtered app decisions", async () => {
    const seed = fixture<unknown>("requests-and-invites");
    const { resource, requests } = seed.app!;
    const { peers, dispatchOrThrow, accounts } = setup({
      ...seed, resource, requests, members: [...seed.members, { id: "nancy", role: "admin" }],
    });
    try {
      const admin = await peers.agnes.admin(resource);
      const dispatch = dispatchOrThrow.getMockImplementation()!;
      await dispatchOrThrow.withImplementation(async (method, args) => {
        const result = await dispatch(method, args);
        if (method === "resource_knocks_decide") accounts.get("agnes")!.role = "viewer";
        return result;
      }, async () => {
        expect(await admin.requests.decideAll({}, { kind: "deny" })).toEqual([
          { id: "candidate", ok: true },
          { id: "ignore", ok: false, reason: "not_admin" },
        ]);
      });
      expect((await (await peers.nancy.admin(resource)).requests.list()).map(({ id }) => id)).toEqual(["ignore"]);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });

  it("uses scoped account requests and ordinary invites, not devices or unimplemented grants", async () => {
    const seed = fixture<{
      bulkBefore: number; bulkRequests: string[]; visibleInvites: string[]; activeInvites: string[];
      persistentIgnore: string; grantExpiry: string; adminInvite: string;
    }>("requests-and-invites");
    const { peers, dispatchOrThrow } = setup(seed);
    try {
      const { resource, expected } = seed;
      const admin = await peers.agnes.admin(resource);
      expect(await admin.requests.list()).toContainEqual({
        id: "candidate", name: "candidate", message: "hello", status: "pending", createdAt: 1000,
      });
      await expect(admin.requests.decide("candidate", { kind: "ignore" })).rejects.toMatchObject({ reason: expected.persistentIgnore });
      await expect(admin.requests.decide("candidate", { kind: "accept", role: "member", expiresAt: 5000 }))
        .rejects.toMatchObject({ reason: expected.grantExpiry });
      expect(await admin.requests.decideAll({ createdBefore: expected.bulkBefore }, { kind: "deny" }))
        .toEqual(expected.bulkRequests.map((id) => ({ id, ok: true })));
      expect((await admin.requests.list()).map(({ id }) => id)).toEqual(["later"]);
      await admin.requests.decide("later", { kind: "accept", role: "viewer" });
      expect(dispatchOrThrow).toHaveBeenCalledWith("knocks_accept", { knock_id: "later", role: "viewer" });

      expect((await admin.invites.list()).map(({ code }) => code)).toEqual(expected.visibleInvites);
      expect((await admin.invites.list(true)).map(({ code }) => code)).toEqual(expected.activeInvites);
      for (const code of ["private-account-link", "already-expired"]) {
        await expect(admin.invites.shareText(code)).rejects.toMatchObject({ reason: "not_found" });
      }
      await expect(admin.invites.revoke("private-account-link")).rejects.toMatchObject({ reason: "not_found" });
      await expect(admin.invites.revoke("privileged-invite")).rejects.toMatchObject({ reason: expected.adminInvite });
      await expect(admin.invites.changeRole("privileged-invite", "viewer")).rejects.toMatchObject({ reason: expected.adminInvite });
      await expect(admin.invites.generate({ role: "admin" }, { proof: "unchecked" }))
        .rejects.toMatchObject({ reason: expected.adminInvite });
      await expect(admin.invites.generate({ role: "viewer", count: 0xffffffff }))
        .rejects.toMatchObject({ reason: "invalid_options" });
      await expect(admin.invites.generate({ role: "member", expiresHours: 4, count: 1, wordCount: 2 })).resolves.toEqual(["cobweb-key"]);
      expect(dispatchOrThrow).toHaveBeenCalledWith("invites_generate", { role: "member", expires_hours: 4, count: 1, word_count: 2 });
      const code = expected.activeInvites[0]!;
      await expect(admin.invites.shareText(code)).resolves.toBe(code);
      await admin.invites.changeRole(code, "viewer");
      await admin.invites.revoke(code);
      await expect(admin.invites.shareText(code)).rejects.toMatchObject({ reason: "not_found" });
      expect(dispatchOrThrow.mock.calls.filter(([name]) => name === "knocks_accept" || name === "knocks_reject")).toHaveLength(2);
    } finally {
      await Promise.all(Object.values(peers).map((peer) => peer.close()));
    }
  });
});
