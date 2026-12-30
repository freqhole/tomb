import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../devices/statement.js";
import { createMemoryKnockStore } from "../../knock/memory.js";
import { encodeRequesterKnockOutcomeV1 } from "../../protocol/client/requester-knock.js";
import { AppLeaveRequestSchema, type AppLeaveReply } from "../../protocol/codegen/schema.js";
import { claimlessDecision } from "../../social/core/decide-shared.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { REQUEST_PROFILE_KEY } from "../../social/profile/contact-profile.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { cast, castAddressSigner, castSigner } from "../../testing/peer/cast.js";
import { createProbe } from "../../testing/peer/probe.js";
import { settleScenario } from "../../testing/peer/scenario.js";
import { joinedAppSchema } from "../joined-apps/schema.js";
import { createRemotePeer } from "../remote.js";
import { scopeFor } from "./ids.js";
import { writeJoinedApp } from "./joined-apps.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const fixture = joinedAppSchema.array().parse(JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/access/joined-apps.json", import.meta.url), "utf8",
)));

it("only persists the first allowed profile from an authenticated app knock", async () => {
  const ops = createMemoryDeviceOpStore();
  for (const name of ["nancy", "sluggo", "rollo"] as const) {
    await ops.put(cast[name].key, [await createGenesis(castSigner(name))]);
  }
  const knocks = createMemoryKnockStore();
  const world = buildAddressWorld(["nancy", "sluggo"], undefined, {
    sluggo: { resourcePolicies: { wall: { v: 1, knock: "anyone", memberInvites: false } } },
  }, name => ({ devices: { identity: cast[name].key, ops }, ...(name === "sluggo" && { knockStore: knocks }) }));
  const { peers: { nancy, sluggo }, network, env } = world;
  const scope = { kind: "resource", resourceId: "wall" } as const;
  const bio = `${"𝄞\n".repeat(999)}𝄞𝄞`;
  const message = `${"𝄞\"\\\n".repeat(249)}𝄞"\\𝄞`;
  try {
    const tx = await world.stores.nancy.begin();
    const { policy } = await tx.load(scopeFor(nancy.key, []));
    await tx.apply(claimlessDecision([{
      op: "upsert", record: { kind: "social_policy", record: {
        ...policy, rev: policy.rev + 1,
        profile: { disclosure: [{ audience: "stranger", fields: ["name", "bio", "apps"] }] },
        appBounds: { ...policy.appBounds, allowedProfileFields: ["bio", "apps"] },
      } },
    }]).delta);
    await tx.commit();
    expect(await nancy.profile.update({
      name: "private name", bio, status: { text: "not on the card" },
      ext: { game: { v: 1 } },
    })).toEqual({ ok: true });

    expect(await nancy.access.knockForApp("wall", sluggo.key, scope, `${message}𝄞`))
      .toMatchObject({ ok: false, reason: "refused" });
    const sent = await nancy.access.knockForApp("wall", sluggo.key, scope, message);
    expect(sent.ok).toBe(true);
    if (!sent.ok) throw new Error(sent.detail);
    const retry = (knockId: string) => encodeWire({
      type: "knock-request", v: 1, nodeId: nancy.key, app: "wall", scope, knockId,
      message, ext: { [REQUEST_PROFILE_KEY]: { name: "replacement" } },
    });
    await expect(createProbe(network.transportFor(cast.rollo.key)).raw(sluggo.key, retry("forged")))
      .resolves.toEqual({ ok: true });
    await expect(createProbe(network.transportFor(nancy.key)).raw(sluggo.key, retry(sent.value)))
      .resolves.toEqual({ ok: true });
    await settleScenario(env);
    expect(await knocks.getKnock("forged")).toBeNull();
    expect(await knocks.getKnock(sent.value)).toMatchObject({ nodeId: nancy.key, status: "pending", message });
    expect((await knocks.getKnock(sent.value))?.metadata?.[REQUEST_PROFILE_KEY])
      .toEqual({ name: "", bio, avatar: null, accent: null });
    expect((await nancy.snapshot()).access.joinedApps).toEqual([]);
    const hostSnapshot = await sluggo.snapshot();
    expect(hostSnapshot.access.knocksIn[0]).toMatchObject({ message, profile: { name: "", bio, avatar: null, accent: null } });
    expect(hostSnapshot.friends.groups.flatMap(({ friends }) => friends)).toEqual([]);
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("lists two authority-qualified joins after restart and removes only one", async () => {
  const { clock, network, peers: { nancy: bob } } = buildWorld(["nancy"]);
  const stops = fixture.map(({ authority }) => network.transportFor(authority).onStream(async (_, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = decodeWire(frame);
        if (request?.type === "hello") {
          await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: authority,
            capabilities: { browse: "knock", features: {} } }));
          continue;
        }
        if (request?.type !== "invite-request") continue;
        await stream.send(encodeWire({
          type: "invite-reply", v: 1, requestId: request.requestId, resourceId: request.resourceId,
          status: request.op === "inspect" ? "available" : "joined", role: "member", bound: false,
        }));
      }
    } finally {
      stream.close();
    }
  }));
  try {
    await bob.apps.register({ id: "wall", name: "registry metadata" });
    expect((await bob.snapshot()).access.joinedApps).toEqual([]);
    for (const { authority, app, joined_at } of fixture) {
      clock.advance(joined_at - clock.now());
      const input = { authority, resource: app, code: "secret_invite_0123456789" };
      expect(await bob.invites.inspect(input)).toMatchObject({ status: "available" });
      expect((await bob.snapshot()).access.joinedApps).not.toContainEqual(expect.objectContaining({ authority }));
      expect(await bob.invites.redeem(input)).toMatchObject({ status: "joined" });
    }
    await bob.restart();
    expect((await bob.snapshot()).access.joinedApps).toEqual(fixture);
    const [alice] = fixture;
    expect(await bob.access.removeJoinedApp(alice.authority, alice.app)).toEqual({ ok: true });
    await bob.restart();
    expect((await bob.snapshot()).access.joinedApps).toEqual(fixture.slice(1));
    expect(await bob.apps.list()).toMatchObject({ ok: true, value: [{ id: "wall", name: "registry metadata" }] });
  } finally {
    stops.forEach(stop => stop());
    await bob.close();
  }
});

it.each(["pushed", "polled"])("joins only from a pending app knock's verified authority (%s)", async (mode) => {
  const { nancy, sluggo, rollo } = cast;
  const linked = castAddressSigner("sluggo.phone");
  const ops = createMemoryDeviceOpStore();
  const root = castSigner("sluggo");
  const genesis = await createGenesis(root);
  const added = await createAddKey(sluggo.key, root, linked, [genesis.id], UnixMillisSchema.parse(0));
  const nancyGenesis = await createGenesis(castSigner("nancy"));
  await ops.put(sluggo.key, [genesis, added]);
  await ops.put(nancy.key, [nancyGenesis]);
  const world = buildAddressWorld(["nancy"], undefined, { nancy: { reachability: "default" } }, () => ({
    devices: { identity: nancy.key, ops }, knockStore: createMemoryKnockStore(),
  }));
  const { peers: { nancy: member }, network, env } = world;
  const authorityTransport = network.transportFor(linked.key);
  const probe = createProbe(authorityTransport);
  let accepted = false;
  const outcome = (knockId: string, app = "wall") =>
    encodeWire(encodeRequesterKnockOutcomeV1({ knockId, app, status: "accepted" }));
  const stop = authorityTransport.onStream(async (from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = decodeWire(frame);
        if (request?.type === "hello") {
          await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: sluggo.key,
            capabilities: { browse: "knock", features: {} } }));
          continue;
        }
        if (request?.type !== "knock-request") continue;
        expect([from, request.nodeId, request.authority]).toEqual([nancy.key, nancy.key, [nancyGenesis]]);
        expect(request.ext?.[REQUEST_PROFILE_KEY]).toBeUndefined();
        await stream.send(accepted ? outcome(request.knockId) : encodeWire({
          type: "knock-ack", v: 1, knockId: request.knockId, ackerNodeId: sluggo.key,
        }));
        return;
      }
    } finally {
      stream.close();
    }
  });
  try {
    const knocked = await member.access.knockForApp("wall", sluggo.key, { kind: "resource", resourceId: "wall" });
    expect(knocked.ok).toBe(true);
    if (!knocked.ok) throw new Error(knocked.detail);
    const id = knocked.value;

    await probe.raw(nancy.key, outcome(id, "other"));
    await probe.raw(nancy.key, outcome("unrelated"));
    await createProbe(network.transportFor(rollo.key)).raw(nancy.key, outcome(id));
    await settleScenario(env);
    expect((await member.snapshot()).access).toMatchObject({ joinedApps: [], knocksOut: [{ status: "pending" }] });

    if (mode === "polled") {
      accepted = true;
      network.setOnline(nancy.key, false);
      network.setOnline(nancy.key, true);
    } else {
      await probe.raw(nancy.key, outcome(id));
    }
    await settleScenario(env);
    const snapshot = await member.snapshot();
    expect(snapshot.access).toMatchObject({
      joinedApps: [{ authority: sluggo.key, app: "wall" }], knocksOut: [{ status: "accepted" }],
    });
    expect(snapshot.friends.groups.flatMap(({ friends }) => friends)).toEqual([]);

    const received = vi.fn();
    await member.as("wall").subscribe(received);
    const data = new TextEncoder().encode('{"type":"wall:data","v":1,"body":"from linked host"}');
    await probe.raw(nancy.key, data);
    await probe.send(nancy.key, "hello", undefined);
    await settleScenario(env);
    expect(received).toHaveBeenCalledExactlyOnceWith({ app: "wall", from: sluggo.key, body: "from linked host" });
    expect(probe.read()?.replies).toBe(0);

    await ops.put(sluggo.key, [await createRemoveKey(sluggo.key, root, linked.key, [added.id], world.clock.now())]);
    await probe.raw(nancy.key, data);
    await settleScenario(env);
    expect(received).toHaveBeenCalledTimes(1);

    expect(await member.access.removeJoinedApp(sluggo.key, "wall")).toEqual({ ok: true });
    const rootProbe = createProbe(network.transportFor(sluggo.key));
    await rootProbe.raw(nancy.key, outcome(id));
    await rootProbe.raw(nancy.key, data);
    await settleScenario(env);
    expect((await member.snapshot()).access.joinedApps).toEqual([]);
    expect(received).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    await member.close();
  }
});

it("leaves only the exact joined app after one authenticated confirmation", async () => {
  const { clock, network, stores, peers: { nancy } } = buildWorld(["nancy"]);
  const [home, away] = fixture;
  const route = [home.authority, home.app] as const;
  const seen = vi.fn();
  let reply: (confirmation: AppLeaveReply) => Uint8Array | undefined;
  const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
  const stop = network.transportFor(home.authority).onStream(async (from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = AppLeaveRequestSchema.parse(JSON.parse(new TextDecoder().decode(frame)));
        seen(from, request.app);
        const response = reply({
          type: "haruspex:app-leave-reply", v: 1, requestId: request.requestId, app: request.app, left: true,
        });
        if (response) await stream.send(response);
      }
    } finally {
      stream.close();
    }
  });
  try {
    for (const { authority, app, joined_at } of fixture) {
      clock.advance(joined_at - clock.now());
      await writeJoinedApp({ clock, store: stores.nancy }, authority, app, true);
    }
    network.setOnline(home.authority, false);
    expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app authority is unreachable" });
    expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);
    expect(seen).not.toHaveBeenCalled();
    network.setOnline(home.authority, true);

    for (const corrupt of [
      (confirmation: AppLeaveReply) => encode({ ...confirmation, requestId: "wrong" }),
      (confirmation: AppLeaveReply) => encode({ ...confirmation, app: "other" }),
      (confirmation: AppLeaveReply) => encode({ ...confirmation, v: 2 }),
      () => Uint8Array.of(0xff, 0x7b),
    ]) {
      reply = corrupt;
      expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app leave was not confirmed" });
      expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);
    }
    reply = confirmation => encode({ ...confirmation, left: false });
    expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app leave refused" });
    expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);

    const stalled = new Promise<void>(resolve => { reply = () => { resolve(); return undefined; }; });
    const pending = nancy.access.leaveApp(...route);
    await stalled;
    clock.advance(5_000);
    expect(await pending).toMatchObject({ ok: false, detail: "app authority is unreachable" });
    expect((await nancy.snapshot()).access.joinedApps).toEqual(fixture);

    reply = encode;
    expect(await nancy.access.leaveApp(...route)).toEqual({ ok: true });
    expect(await nancy.access.leaveApp(...route)).toMatchObject({ ok: false, detail: "app is not joined at this authority" });
    await nancy.restart();
    expect((await nancy.snapshot()).access.joinedApps).toEqual([away]);
    expect(seen.mock.calls).toEqual(Array.from({ length: 7 }, () => [nancy.key, home.app]));
    await network.settle();
  } finally {
    stop();
    await nancy.close();
  }
});

it("does not dial to leave from an unbound local device", async () => {
  const ops = createMemoryDeviceOpStore();
  await ops.put(cast.nancy.key, [await createGenesis(castSigner("nancy"))]);
  const phone = "nancy.phone";
  const authority = cast.sluggo.key;
  const dial = vi.fn();
  const { peers, stores, clock } = buildAddressWorld([phone], transport => ({
    ...transport, dial: to => { dial(to); return transport.dial(to); },
  }), undefined, () => ({ devices: { identity: cast.nancy.key, ops } }));
  try {
    await writeJoinedApp({ clock, store: stores[phone] }, authority, "wall", true);
    expect(await peers[phone].access.leaveApp(authority, "wall")).toMatchObject({ ok: false });
    expect(dial).not.toHaveBeenCalledWith(authority);
    expect((await peers[phone].snapshot()).access.joinedApps).toMatchObject([{ authority, app: "wall" }]);
  } finally {
    await peers[phone].close();
  }
});

it("projects joined apps from a bridge and distinguishes leave from local removal", async () => {
  const { authority, app } = fixture[0];
  const call = vi.fn((request: { method: string }) => ({
    ok: true as const,
    value: request.method.startsWith("access_") ? { ok: true } : {
      key: "33".repeat(32), name: "bob", edges: [], pendingRequests: [], outboundRequests: [], online: [],
      audience: "friends", reachability: "friends", findings: [],
      access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [], joinedApps: fixture },
    },
  }));
  const bob = createRemotePeer(createLoopbackChannel(call));
  expect((await bob.snapshot()).access?.joinedApps).toEqual(fixture);
  await expect(bob.access.leaveApp(authority, app)).resolves.toEqual({ ok: true });
  expect(call).toHaveBeenLastCalledWith({ method: "access_leave_app", params: { authority, app } });
  const offline = createRemotePeer(createLoopbackChannel(() => ({
    ok: false, error: { code: "refused", message: "app authority is unreachable" },
  })));
  await expect(offline.access.leaveApp(authority, app)).resolves
    .toMatchObject({ ok: false, detail: "app authority is unreachable" });
  await expect(bob.access.removeJoinedApp(authority, app)).resolves.toEqual({ ok: true });
  expect(call).toHaveBeenLastCalledWith({ method: "access_remove_joined_app", params: { authority, app } });
});

it("passes the full app access introduction through the bridge only if within the scalar limit", async () => {
  const call = vi.fn(() => ({ ok: true as const, value: { ok: true, value: "knock-id" } }));
  const peer = createRemotePeer(createLoopbackChannel(call));
  const to = cast.sluggo.key;
  const scope = { kind: "resource", resourceId: "wall" } as const;
  const message = `${"𝄞\n".repeat(499)}𝄞𝄞`;
  await expect(peer.access.knockForApp("wall", to, scope, `${message}𝄞`))
    .resolves.toMatchObject({ ok: false, reason: "refused" });
  await expect(peer.access.knockForApp("wall", to, scope, message)).resolves.toEqual({ ok: true, value: "knock-id" });
  expect(call).toHaveBeenCalledExactlyOnceWith({ method: "access_knock", params: { app: "wall", to, scope, message } });
});
