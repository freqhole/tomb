import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../devices/statement.js";
import { createMemoryKnockStore } from "../../knock/memory.js";
import { encodeRequesterKnockOutcomeV1 } from "../../protocol/client/requester-knock.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { buildAddressWorld, buildWorld } from "../../testing/peer/world.js";
import { createLoopbackChannel } from "../../testing/peer/bridge-channel.js";
import { cast, castAddressSigner, castSigner } from "../../testing/peer/cast.js";
import { createProbe } from "../../testing/peer/probe.js";
import { settleScenario } from "../../testing/peer/scenario.js";
import { joinedAppSchema } from "../joined-apps/schema.js";
import { createRemotePeer } from "../remote.js";
import { decodeWire, encodeWire } from "./relay/session.js";

const fixture = joinedAppSchema.array().parse(JSON.parse(readFileSync(
  new URL("../../../../rust/fixtures/access/joined-apps.json", import.meta.url), "utf8",
)));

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
  await ops.put(sluggo.key, [genesis, added]);
  const world = buildAddressWorld(["nancy"], undefined, { nancy: { reachability: "default" } }, () => ({
    devices: { identity: nancy.key, ops }, knockStore: createMemoryKnockStore(),
  }));
  const { peers: { nancy: member }, network, env } = world;
  const authorityTransport = network.transportFor(linked.key);
  const probe = createProbe(authorityTransport);
  let accepted = false;
  const outcome = (knockId: string, app = "wall") =>
    encodeWire(encodeRequesterKnockOutcomeV1({ knockId, app, status: "accepted" }));
  const stop = authorityTransport.onStream(async (_from, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const request = decodeWire(frame);
        if (request?.type === "hello") {
          await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: sluggo.key,
            capabilities: { browse: "knock", features: {} } }));
          continue;
        }
        if (request?.type !== "knock-request") continue;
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

it("projects joined apps from a bridge and sends the full membership key on removal", async () => {
  const call = vi.fn((request: { method: string }) => ({
    ok: true as const,
    value: request.method === "access_remove_joined_app" ? { ok: true } : {
      key: "33".repeat(32), name: "bob", edges: [], pendingRequests: [], outboundRequests: [], online: [],
      audience: "friends", reachability: "friends", findings: [],
      access: { knocksIn: [], knocksOut: [], consent: [], appGrants: [], joinedApps: fixture },
    },
  }));
  const bob = createRemotePeer(createLoopbackChannel(call));
  expect((await bob.snapshot()).access?.joinedApps).toEqual(fixture);
  const { authority, app } = fixture[0];
  await expect(bob.access.removeJoinedApp(authority, app)).resolves.toEqual({ ok: true });
  expect(call).toHaveBeenLastCalledWith({ method: "access_remove_joined_app", params: { authority, app } });
});
