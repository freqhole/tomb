import { describe, expect, it } from "vitest";

import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { scopeFor } from "./ids.js";
import { signed } from "./proof.js";
import { cast, castSigner } from "../../testing/peer/cast.js";
import type { CastName } from "../../testing/peer/types.js";
import { buildWorld, countingTransport } from "../../testing/peer/world.js";

const names: CastName[] = ["nancy", "sluggo", "phil"];

async function befriend(world: ReturnType<typeof buildWorld>) {
  await world.adapters.nancy.run("addFriend", { to: "sluggo" });
  await world.network.settle();
  await world.adapters.sluggo.run("acceptRequest", { from: "nancy" });
  await world.network.settle();
}

/** sends one frame signed as `from`, the way its own peer core would. */
async function sendFrame(world: ReturnType<typeof buildWorld>, from: CastName, to: CastName, body: object) {
  const dialed = await world.network.transportFor(cast[from].key).dial(cast[to].key);
  if (!dialed.ok) throw new Error("dial failed");
  const decoded = decodeFriendzMessage(body);
  if (decoded.kind !== "core") throw new Error("not a core message");
  const message = await signed(castSigner(from), cast[to].key, decoded.message, world.clock.now());
  await dialed.stream.send(encodeMessage({ kind: "core", message }));
  dialed.stream.close();
  await world.network.settle();
}

describe("peer core", () => {
  it("blocking declines a pending request without telling the requester, and lists the block", async () => {
    const dials: string[] = [];
    const world = buildWorld(names, (transport, name) =>
      name === "sluggo" ? countingTransport(transport, dials) : transport);
    await world.adapters.nancy.run("addFriend", { to: "sluggo" });
    await world.network.settle();
    dials.length = 0;
    expect(await world.adapters.sluggo.run("block", { peer: "nancy" })).toEqual({ ok: true });
    await world.network.settle();
    expect(dials).toEqual([]);
    expect((await world.adapters.sluggo.view()).requests.incoming).toMatchObject([{ status: "rejected" }]);
    expect((await world.adapters.nancy.view()).requests.outgoing).toMatchObject([{ status: "pending" }]);
    expect((await world.peers.sluggo.snapshot()).blocked).toMatchObject([{ id: cast.nancy.key }]);

    expect(await world.adapters.sluggo.run("unblock", { peer: "nancy" })).toEqual({ ok: true });
    expect((await world.peers.sluggo.snapshot()).blocked).toEqual([]);
    expect(await world.adapters.sluggo.run("unblock", { peer: "nancy" })).toEqual({ ok: true });
    expect(await world.adapters.sluggo.run("unblock", { peer: "phil" })).toEqual({ ok: true });
  });

  it("a blocked peer's request leaves no row and gets no reply", async () => {
    const dials: string[] = [];
    const world = buildWorld(names, (transport, name) =>
      name === "sluggo" ? countingTransport(transport, dials) : transport);
    await world.adapters.sluggo.run("block", { peer: "nancy" });
    await world.adapters.nancy.run("addFriend", { to: "sluggo" });
    await world.network.settle();
    expect(dials).toEqual([]);
    expect((await world.adapters.sluggo.view()).requests.incoming).toEqual([]);
    expect((await world.adapters.nancy.view()).requests.outgoing).toMatchObject([{ status: "pending" }]);
  });

  it("adding a peer twice keeps one request and one send", async () => {
    const dials: string[] = [];
    const world = buildWorld(names, (transport, name) =>
      name === "nancy" ? countingTransport(transport, dials) : transport);
    expect(await world.adapters.nancy.run("addFriend", { to: "sluggo" })).toEqual({ ok: true });
    expect(await world.adapters.nancy.run("addFriend", { to: "sluggo" })).toEqual({ ok: true });
    await world.network.settle();
    expect(dials).toHaveLength(1);
    expect((await world.adapters.nancy.view()).requests.outgoing).toHaveLength(1);
    expect((await world.adapters.sluggo.view()).requests.incoming).toHaveLength(1);
  });

  it("refuses to add yourself or a friend", async () => {
    const world = buildWorld(names);
    expect(await world.adapters.nancy.run("addFriend", { to: "nancy" })).toMatchObject({ ok: false });
    await befriend(world);
    expect(await world.adapters.nancy.run("addFriend", { to: "sluggo" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("already_friend"),
    });
  });

  it("a requester learns a missed outcome by resending, and the answer is the recorded outcome", async () => {
    const world = buildWorld(names);
    await world.adapters.nancy.run("addFriend", { to: "sluggo" });
    await world.network.settle();
    world.network.setOnline(cast.nancy.key, false);
    await world.adapters.sluggo.run("acceptRequest", { from: "nancy" });
    await world.network.settle();
    expect((await world.peers.sluggo.snapshot()).findings.map((item) => item.code)).toContain("outcome_unsent");
    expect((await world.adapters.nancy.view()).friends).toEqual([]);
    world.network.setOnline(cast.nancy.key, true);
    world.clock.advance(31_000);
    await world.network.settle();
    expect((await world.adapters.nancy.view()).friends).toMatchObject([{ peer: "sluggo", status: "accepted" }]);
  });

  it("keeps pending requests and their retries across a restart", async () => {
    const world = buildWorld(names);
    world.network.setOnline(cast.sluggo.key, false);
    await world.adapters.nancy.run("addFriend", { to: "sluggo" });
    await world.adapters.nancy.restart();
    expect((await world.adapters.nancy.view()).requests.outgoing).toMatchObject([{ to: "sluggo", status: "pending" }]);
    world.network.setOnline(cast.sluggo.key, true);
    world.clock.advance(31_000);
    await world.network.settle();
    expect((await world.adapters.sluggo.view()).requests.incoming).toMatchObject([{ from: "nancy" }]);
  });

  it("takes the sender from the transport, not the message body", async () => {
    const world = buildWorld(names);
    await sendFrame(world, "phil", "sluggo", {
      type: "friend-request",
      v: 1,
      fromNodeId: cast.nancy.key,
      fromUsername: "nancy",
      requestId: "spoofed",
    });
    expect((await world.adapters.sluggo.view()).requests.incoming).toMatchObject([{ from: "phil" }]);
  });

  it("drops an accept nobody asked for and a request without an id", async () => {
    const world = buildWorld(names);
    await sendFrame(world, "phil", "sluggo", {
      type: "friend-accept", v: 1, fromNodeId: cast.phil.key, fromUsername: "phil", requestId: "unasked",
    });
    await sendFrame(world, "phil", "sluggo", {
      type: "friend-request", v: 1, fromNodeId: cast.phil.key, fromUsername: "phil",
    });
    const view = await world.adapters.sluggo.view();
    expect(view.friends).toEqual([]);
    expect(view.requests.incoming).toEqual([]);
    expect((await world.peers.sluggo.snapshot()).findings.map((item) => item.code)).toContain("friend_request_without_id");
  });

  it("friendship grants no access", async () => {
    const world = buildWorld(names);
    await befriend(world);
    const tx = await world.stores.sluggo.begin();
    const snapshot = await tx.load(scopeFor(cast.sluggo.key, [cast.nancy.key]));
    await tx.rollback();
    expect(snapshot.appGrants).toHaveLength(1);
    expect(snapshot.appGrants[0]?.app).toBe("haruspex.peer-core");
  });

  it("removing a friend leaves no edge in the view", async () => {
    const world = buildWorld(names);
    await befriend(world);
    expect(await world.adapters.nancy.run("removeFriend", { peer: "sluggo" })).toEqual({ ok: true });
    expect((await world.adapters.nancy.view()).friends).toEqual([]);
  });

  it("projects transport status changes into the peer snapshot and notifies subscribers", async () => {
    const world = buildWorld(["nancy"]);
    const peer = world.peers.nancy;
    let changed = false;
    const unsubscribe = peer.subscribe(() => { changed = true; });

    expect((await peer.snapshot()).connection).toBe("online");
    world.network.setConnectionStatus(cast.nancy.key, "connecting");
    expect((await peer.snapshot()).connection).toBe("connecting");
    world.network.setConnectionStatus(cast.nancy.key, "offline");
    expect((await peer.snapshot()).connection).toBe("offline");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(changed).toBe(true);

    unsubscribe();
    await peer.close();
  });
});
