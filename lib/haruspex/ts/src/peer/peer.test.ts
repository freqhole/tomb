import { expect, it, vi } from "vitest";
import { cast, castSigner, createSeqIds } from "../testing/peer/cast.js";
import { buildWorld } from "../testing/peer/world.js";
import { createPeer, createPeerSocialSnapshot } from "./peer.js";
import { createPeerCoreStore } from "./core/ids.js";
import { createMemorySocialStore } from "../social/store/memory.js";

it("seeds an app-owned social store for the peer core", async () => {
  const { clock, peers, network } = buildWorld(["sluggo"]);
  const { key, card } = cast.nancy;
  const peer = createPeer({
    identity: { key, card },
    clock,
    ids: createSeqIds("app-owned-store"),
    store: createMemorySocialStore(createPeerSocialSnapshot(key)),
    transport: network.transportFor(key),
    signer: castSigner("nancy"),
  });

  expect(await peer.addFriend(peers.sluggo.key)).toEqual({ ok: true });
  await network.settle();
  expect((await peers.sluggo.snapshot()).requests.pendingCount).toBe(1);
  await peer.close();
});

it("projects real request details, resolves by id, and preserves person tone across views", async () => {
  const { peers, network } = buildWorld(["nancy", "sluggo"]);
  const { nancy, sluggo } = peers;
  expect(await nancy.addFriend(sluggo.key, "hello sluggo")).toEqual({ ok: true });
  await network.settle();
  const inbox = (await sluggo.snapshot()).requests;
  expect(inbox.pendingCount).toBe(1);
  const [request] = inbox.incoming;
  expect(request).toMatchObject({
    person: { id: nancy.key, name: "nancy", initials: "N", description: "" },
    introduction: "hello sluggo",
    relayed: false,
    status: "pending",
  });

  expect((await nancy.snapshot()).attempts[sluggo.key]).toMatchObject({
    state: "pending", introduction: "hello sluggo",
  });
  expect(await sluggo.respondToRequest(nancy.key, "accept")).toMatchObject({ ok: false, reason: "refused" });
  expect(await sluggo.respondToRequest(request.id, "accept")).toEqual({ ok: true });
  await network.settle();
  const snapshot = await sluggo.snapshot();
  expect(snapshot.friends.groups[0].friends[0]).toMatchObject({
    // the friend's own stored card now supplies the description
    person: { ...request.person, description: cast.nancy.card.bio }, presence: "online", addedAt: expect.any(Number),
  });
  expect(snapshot.requests).toMatchObject({ pendingCount: 0, incoming: [{ status: "accepted" }] });
  expect((await nancy.snapshot()).attempts[sluggo.key].state).toBe("accepted");
});

it("retries the saved introduction after restart and reads the sender card without a directory", async () => {
  const { clock, peers, network } = buildWorld(["phil"]);
  const { key, card } = cast.sluggo;
  const receiver = createPeer({
    identity: { key, card }, clock, store: createPeerCoreStore(key),
    ids: createSeqIds("receiver"), transport: network.transportFor(key), signer: castSigner("sluggo"),
  });
  network.setOnline(key, false);
  expect(await peers.phil.addFriend(key, "hello from phil")).toEqual({ ok: true });
  await peers.phil.restart();
  network.setOnline(key, true);
  clock.advance(31_000);
  await network.settle();
  expect((await receiver.snapshot()).requests.incoming).toMatchObject([{
    introduction: "hello from phil",
    person: { id: cast.phil.key, name: "phil fumble", initials: "PF" },
  }]);
});

it("notifies once in a tick for local, network and timer changes, and respects cancellation", async () => {
  const { peers, clock, network } = buildWorld(["nancy", "sluggo", "phil"]);
  const { nancy, sluggo, phil } = peers;
  await Promise.all([nancy.idle(), sluggo.idle(), phil.idle()]);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const local = vi.fn();
    const remote = vi.fn();
    nancy.subscribe(local);
    const off = sluggo.subscribe(remote);
    await nancy.addFriend(sluggo.key);
    await nancy.manageFriend(phil.key, "block");
    await network.settle();
    expect(local).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    await vi.runOnlyPendingTimersAsync();
    expect(local).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(1);
    off();
    clock.advance(61 * 24 * 60 * 60 * 1000);
    await network.settle();
    await nancy.idle();
    await vi.runOnlyPendingTimersAsync();
    expect(local).toHaveBeenCalledTimes(2);
    expect(remote).toHaveBeenCalledTimes(1);
    expect((await nancy.snapshot()).attempts[sluggo.key].state).toBe("expired");
  } finally {
    vi.useRealTimers();
  }
  // the 61-day advance replays about 1,440 hourly resends, each signed and verified.
}, 30_000);

it("keeps unsupported actions explicit and blocks a request without reporting a response to the sender", async () => {
  const { peers, network } = buildWorld(["nancy", "sluggo"]);
  const { nancy, sluggo } = peers;
  await nancy.addFriend(sluggo.key);
  await network.settle();
  const [request] = (await sluggo.snapshot()).requests.incoming;
  expect(await sluggo.respondToRequest(request.id, "ignore")).toEqual({
    ok: false, reason: "not_implemented", capability: "respondToRequest",
  });
  for (const action of ["tag", "untag"] as const) {
    expect(await sluggo.manageFriend(nancy.key, action, "family")).toEqual({
      ok: false, reason: "refused", detail: "no such friend",
    });
  }
  expect(await sluggo.respondToRequest(request.id, "block")).toEqual({ ok: true });
  await network.settle();
  expect((await sluggo.snapshot()).blocked).toEqual([request.person]);
  expect((await nancy.snapshot()).requests.outgoing[0].status).toBe("pending");
});

it("reports thrown store and transport failures without rejecting the command promise", async () => {
  const { clock, network } = buildWorld([]);
  const { key, card } = cast.nancy;
  const store = createPeerCoreStore(key);
  let unavailable = false;
  const peer = createPeer({
    identity: { key, card },
    clock,
    ids: createSeqIds("errors"),
    store: { begin: () => {
      if (unavailable) throw new Error("store unavailable");
      return store.begin();
    } },
    transport: { ...network.transportFor(key), dial: async () => { throw new Error("dial broke"); } },
    signer: castSigner("nancy"),
  });
  await peer.idle();
  expect(await peer.addFriend(cast.sluggo.key)).toEqual({ ok: false, reason: "failed", detail: "dial broke" });
  unavailable = true;
  expect(await peer.manageFriend(cast.phil.key, "block")).toMatchObject({ ok: false, reason: "failed" });
  await peer.close();
});
