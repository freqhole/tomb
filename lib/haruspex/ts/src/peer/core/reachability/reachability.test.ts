import { expect, it, vi } from "vitest";

import { parsePeerKey } from "../../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { signedOriginVerifier } from "../../../social/request/origin.js";
import { cast, castSigner, createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { buildWorld } from "../../../testing/peer/world.js";
import { createPeerCore } from "../core.js";
import { createPeerCoreStore } from "../ids.js";
import { decodeWire, encodeWire, RELAY_APP_INFO_FEATURE, RELAY_PULL_FEATURE } from "../relay/session.js";
import { createInboundBudget } from "./budget.js";
import { frameClass } from "./frame.js";

const { nancy, sluggo, rollo } = cast;

it.each([
  ['{"items":[{"type":"heartbeat","text":"} ]"}],"type":"haruspex:relay-items"}', "relay_items"],
  ['{"type":"friend-request","ty\\u0070e":"hel\\u006co"}', "hello"],
  ['{"type":"friend-request","type":{"value":"hello"}}', "other"],
  ['[{"type":"hello"}]', "other"],
])("classifies only the effective top-level type: %s", (raw, expected) => {
  expect(frameClass(new TextEncoder().encode(raw))).toBe(expected);
});

it("blocks before any signature verification, write, per-frame finding or trace event", async () => {
  const w = buildWorld(["nancy", "sluggo"]);
  const from = w.peers.nancy;
  const to = w.peers.sluggo;
  await to.manageFriend(from.key, "block");
  await w.network.settle();
  const store = w.stores.sluggo;
  const begin = store.begin.bind(store);
  const writes = vi.fn();
  vi.spyOn(store, "begin").mockImplementation(async () => {
    const tx = await begin();
    for (const method of ["commit", "apply", "applyAndFinalize", "claimFirstWins", "compareExchangeOpaque"] as const) {
      vi.spyOn(tx, method).mockImplementation(() => {
        writes(method);
        throw new Error("a blocked frame must not write");
      });
    }
    return tx;
  });
  const verify = vi.spyOn(signedOriginVerifier, "verify");
  try {
    expect(await from.addFriend(to.key)).toEqual({ ok: true });
    await w.network.settle();
    expect(verify).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(w.trace.sluggo).toEqual([]);
    expect((await to.snapshot()).findings).toEqual([
      { code: "reachability_dropped", detail: '{"counts":{"hello":1,"friend_request":1}}' },
    ]);
  } finally {
    vi.restoreAllMocks();
    await Promise.all([from.close(), to.close()]);
  }
});

it("shares the 200-frame quota across senders and bounds the optional sample", () => {
  const clock = createManualClock();
  const budget = createInboundBudget(clock, { sampleSize: 2 });
  for (let index = 0; index < 201; index++) {
    const key = parsePeerKey(`ed25519-v1:${index.toString(16).padStart(64, "0")}`);
    if (!key.ok) throw new Error("invalid test peer key");
    expect(budget.allow(key.peer_key)).toBe(index < 200);
  }
  for (let ignored = 0; ignored < 3; ignored++) budget.drop(nancy.key, "unclassified");
  expect(budget.summary()).toEqual([{
    code: "reachability_dropped",
    detail: JSON.stringify({
      counts: { unclassified: 3 },
      samples: [
        { peer: nancy.key, message: "unclassified" },
        { peer: nancy.key, message: "unclassified" },
      ],
    }),
  }]);
  clock.advance(59_999);
  expect(budget.allow(sluggo.key)).toBe(false);
  clock.advance(1);
  expect(budget.allow(sluggo.key)).toBe(true);
});

it("keeps the two settings independent and fails closed on an unknown persisted reachability", async () => {
  const w = buildWorld(["nancy"]);
  const peer = w.peers.nancy;
  expect(await peer.setPresenceAudience("everyone")).toEqual({ ok: true });
  expect(await peer.setReachability("friends")).toEqual({ ok: true });
  expect(await peer.setPresenceAudience("friends")).toEqual({ ok: true });
  await peer.restart();
  expect(await peer.snapshot()).toMatchObject({ reachability: "friends", presence: { audience: "friends" } });
  await peer.close();
  const tx = await w.stores.nancy.begin();
  const id = RecordIdSchema.parse("presence_audience");
  const stored = await tx.loadOpaque("peer_core_setting", id, DEFAULT_RECORD_LIMITS);
  if (!stored) throw new Error("expected saved settings");
  await tx.compareExchangeOpaque(stored.recordKind, id, stored.revision, {
    ...stored, revision: stored.revision + 1, value: { audience: "everyone", reachability: "network" },
  }, DEFAULT_RECORD_LIMITS);
  await tx.commit();
  await peer.restart();
  expect(await peer.snapshot()).toMatchObject({ reachability: "nobody", presence: { audience: "everyone" } });
  await peer.close();
});

it("refreshes only configured relays and closes a session whose relay ignores the pull hint", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  let answered!: () => void;
  const first = new Promise<void>((resolve) => { answered = resolve; });
  const hints: number[] = [];
  let infoHellos = 0;
  network.transportFor(rollo.key).onStream(async (_from, stream) => {
    for await (const frame of stream.frames()) {
      const hello = decodeWire(frame);
      if (hello?.type !== "hello") throw new Error("expected a pull hello");
      const features = hello.capabilities.features;
      const hint = features?.[RELAY_PULL_FEATURE];
      await stream.send(encodeWire({
        type: "hello-ok", v: 1, nodeId: rollo.key, capabilities: { browse: "knock", features: { "relay-items": 1 } },
      }));
      if (features?.[RELAY_APP_INFO_FEATURE] === 1) {
        infoHellos++;
        continue;
      }
      if (hint === undefined) throw new Error("expected a pull hint");
      hints.push(hint);
      answered();
      if (hints.length > 1) stream.close();
    }
  });
  const transport = network.transportFor(nancy.key);
  const dial = vi.spyOn(transport, "dial");
  const peer = createPeerCore({
    identity: nancy, transport, clock, ids: createSeqIds("nancy"), signer: castSigner("nancy"),
    store: createPeerCoreStore(nancy.key), reachability: "nobody",
    relay: { store: createMemoryRelayStore() },
  });
  try {
    await peer.idle();
    expect(await peer.apps.register({ id: "garden", name: "garden", relay: { key: rollo.key, provides: true } }))
      .toEqual({ ok: true });
    const refresh = peer.refresh();
    await first;
    clock.advance(10_000);
    await refresh;
    await peer.idle();
    await network.settle();
    expect(hints).toEqual([1]);
    await peer.refresh();
    await peer.idle();
    expect(hints).toEqual([1, 1]);
    expect(dial.mock.calls).toEqual(Array.from({ length: 2 + infoHellos }, () => [rollo.key]));
  } finally {
    await peer.close();
  }
});

it("reports but never stores a put sent on an empty pull session", async () => {
  const w = buildWorld(["nancy", "rollo"]);
  await w.peers.rollo.idle();
  const dial = await w.network.transportFor(nancy.key).dial(rollo.key);
  if (!dial.ok) throw new Error("relay dial failed");
  try {
    await dial.stream.send(encodeWire({
      type: "hello", v: 1, nodeId: nancy.key,
      capabilities: { browse: "knock", features: { "relay-items": 1, [RELAY_PULL_FEATURE]: 1 } },
    }));
    await dial.stream.send(encodeWire({
      type: "haruspex:relay-put", v: 1, kind: "app:probe", target: rollo.key, payload: "YQ",
    }));
    const replies: (string | undefined)[] = [];
    for await (const frame of dial.stream.frames()) replies.push(decodeWire(frame)?.type);
    expect(replies).toEqual(["hello-ok"]);
    expect((await w.peers.rollo.snapshot()).findings.map(({ code }) => code)).toEqual(["relay_unexpected_put"]);
    expect(await w.held.rollo.forTarget(rollo.key, 20)).toEqual([]);
    expect(w.trace.rollo).toEqual([]);
  } finally {
    dial.stream.close();
    await Promise.all(Object.values(w.peers).map((peer) => peer.close()));
  }
});
