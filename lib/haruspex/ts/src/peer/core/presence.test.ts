import { describe, expect, it } from "vitest";

import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { cast, castSigner, createSeqIds } from "../../testing/peer/cast.js";
import { createManualClock } from "../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../testing/peer/loopback.js";
import type { CastName } from "../../testing/peer/types.js";
import { buildWorld, castDirectory, countingTransport } from "../../testing/peer/world.js";
import { createPeer } from "../peer.js";
import { createPeerCoreStore } from "./ids.js";

async function befriend(world: ReturnType<typeof buildWorld>, from: CastName = "nancy", to: CastName = "sluggo") {
  await world.adapters[from].run("addFriend", { to });
  await world.network.settle();
  await world.adapters[to].run("acceptRequest", { from });
  await world.network.settle();
  await Promise.all(Object.values(world.peers).map((peer) => peer.idle()));
  await world.network.settle();
}

async function sendHeartbeat(world: ReturnType<typeof buildWorld>, from: CastName, to: CastName, nodeId: string) {
  const dialed = await world.network.transportFor(cast[from].key).dial(cast[to].key);
  if (!dialed.ok) throw new Error("dial failed");
  await dialed.stream.send(encodeMessage(decodeFriendzMessage({ type: "heartbeat", v: 1, nodeId, username: "x" })));
  dialed.stream.close();
  await world.network.settle();
}

const friendOf = async (world: ReturnType<typeof buildWorld>, name: CastName, other: CastName) =>
  (await world.peers[name].snapshot()).friends.groups[0].friends.find((friend) => friend.person.id === cast[other].key);

describe("presence", () => {
  it("sends nothing to a stranger or a pending requester", async () => {
    const dials: string[] = [];
    const world = buildWorld(["nancy", "sluggo", "butch"], (transport, name) =>
      name === "nancy" ? countingTransport(transport, dials) : transport);
    await befriend(world);
    await world.adapters.butch.run("addFriend", { to: "nancy" });
    await world.network.settle();
    dials.length = 0;
    world.clock.advance(120_000);
    await world.network.settle();
    await Promise.all(Object.values(world.peers).map((peer) => peer.idle()));
    expect(dials).toContain(cast.sluggo.key);
    expect(dials).not.toContain(cast.butch.key);
  });

  it("a peer whose audience is nobody sends no heartbeat at all", async () => {
    const dials: string[] = [];
    const world = buildWorld(["nancy", "sluggo"], (transport, name) =>
      name === "nancy" ? countingTransport(transport, dials) : transport);
    await befriend(world);
    await world.peers.nancy.setPresenceAudience("nobody");
    dials.length = 0;
    world.clock.advance(300_000);
    await world.network.settle();
    await Promise.all(Object.values(world.peers).map((peer) => peer.idle()));
    expect(dials).toEqual([]);
    await world.peers.nancy.setPresenceAudience("friends");
    world.clock.advance(30_000);
    await world.network.settle();
    await Promise.all(Object.values(world.peers).map((peer) => peer.idle()));
    expect(dials).toEqual([cast.sluggo.key]);
  });

  it("trusts the transport's peer, never the node id in the message", async () => {
    const world = buildWorld(["nancy", "sluggo", "butch"]);
    await befriend(world);
    const presence = async () => (await friendOf(world, "nancy", "sluggo"))?.presence;
    world.network.setOnline(cast.sluggo.key, false);
    world.clock.advance(100_000);
    await world.network.settle();
    await world.peers.nancy.idle();
    expect(await presence()).toBe("offline");
    // a stranger claiming to be the friend does not make the friend look online
    await sendHeartbeat(world, "butch", "nancy", cast.sluggo.key);
    await world.peers.nancy.idle();
    expect(await presence()).toBe("offline");
    // the friend's own heartbeat counts whatever node id it carries
    world.network.setOnline(cast.sluggo.key, true);
    await sendHeartbeat(world, "sluggo", "nancy", cast.butch.key);
    await world.peers.nancy.idle();
    expect(await presence()).toBe("online");
    expect((await world.peers.nancy.snapshot()).friends.groups[0].friends).toHaveLength(1);
  });

  it("ignores a heartbeat from a blocked friend and from someone who is not a friend", async () => {
    const world = buildWorld(["nancy", "sluggo", "butch"]);
    await befriend(world);
    await world.adapters.nancy.run("block", { peer: "sluggo" });
    world.clock.advance(100_000);
    await sendHeartbeat(world, "sluggo", "nancy", cast.sluggo.key);
    await sendHeartbeat(world, "butch", "nancy", cast.butch.key);
    await world.peers.nancy.idle();
    const snapshot = await world.peers.nancy.snapshot();
    expect(snapshot.friends.groups[0].friends).toEqual([]);
    expect(snapshot.blocked.map((person) => person.id)).toEqual([cast.sluggo.key]);
  });

  it("records last seen at most once a minute and keeps it across a restart", async () => {
    const world = buildWorld(["nancy", "sluggo"]);
    await befriend(world);
    const seen = async () => (await friendOf(world, "nancy", "sluggo"))?.lastSeenAt;
    const first = await seen();
    expect(first).toEqual(expect.any(Number));
    world.clock.advance(30_000);
    await world.network.settle();
    await world.peers.nancy.idle();
    expect(await seen()).toBe(first);
    world.clock.advance(30_000);
    await world.network.settle();
    await world.peers.nancy.idle();
    const later = await seen();
    expect(later).toBe((first as number) + 60_000);

    await world.peers.nancy.restart();
    const restarted = await friendOf(world, "nancy", "sluggo");
    expect(restarted).toMatchObject({ presence: "offline", lastSeenAt: later });
  });

  it("uses the configured interval and stale timeout", async () => {
    const clock = createManualClock();
    const network = createLoopbackNetwork({ clock });
    const make = (name: CastName) => createPeer({
      identity: { key: cast[name].key, card: cast[name].card },
      store: createPeerCoreStore(cast[name].key),
      transport: network.transportFor(cast[name].key),
      signer: castSigner(name),
      clock,
      ids: createSeqIds(name),
      directory: castDirectory,
      presence: { intervalMs: 10_000, staleAfterMs: 25_000 },
    });
    const nancy = make("nancy");
    const sluggo = make("sluggo");
    await nancy.addFriend(sluggo.key);
    await network.settle();
    const [request] = (await sluggo.snapshot()).requests.incoming;
    await sluggo.respondToRequest(request.id, "accept");
    await network.settle();
    await Promise.all([nancy.idle(), sluggo.idle()]);
    const presence = async () => (await nancy.snapshot()).friends.groups[0].friends[0].presence;
    expect(await presence()).toBe("online");
    network.setOnline(sluggo.key, false);
    clock.advance(20_000);
    await network.settle();
    expect(await presence()).toBe("online");
    clock.advance(10_000);
    await network.settle();
    expect(await presence()).toBe("offline");
    await nancy.close();
    await sluggo.close();
  });
});
