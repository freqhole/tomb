import { expect, it, vi } from "vitest";

import { ed25519Signer } from "../../../identity/ed25519.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import { parseRelayTarget } from "../../../relay/id.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { CoreContext } from "../context.js";
import { createPeerCoreStore } from "../ids.js";
import { createOutbox } from "../outbox.js";
import { createTrace } from "../trace.js";
import { chooseFriendHubs } from "../profile/relay-hubs.js";
import { readRelayHubs } from "../profile/schema.js";
import { createRelay } from "./relay.js";
import { decodeWire, encodeWire, openSession, RELAY_PULL_FEATURE } from "./session.js";

function attachOutbox(ctx: CoreContext) {
  ctx.outbox = createOutbox({
    store: ctx.store, clock: ctx.clock, limits: ctx.limits, track: work => ctx.track(work), friend: async () => false,
    changed() {}, failed() {}, attempted() {},
  });
}

it("overlaps pulls without running more than three at once or dropping configured hubs", async () => {
  const signer = ed25519Signer(new Uint8Array(32).fill(21));
  const hubs = [22, 23, 24, 25].map(n => ed25519Signer(new Uint8Array(32).fill(n)).key);
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const ctx = new CoreContext({
    identity: { key: signer.key, card: { displayName: "sender", bio: "" } },
    store: createPeerCoreStore(signer.key), transport: network.transportFor(signer.key),
    signer, clock, ids: createSeqIds("pull-overlap"), relay: { store: createMemoryRelayStore() },
  }, createTrace(clock));
  attachOutbox(ctx);
  ctx.relay = createRelay(ctx);
  ctx.avatars = { advertisement: async () => ({}) } as unknown as typeof ctx.avatars;
  ctx.reachability = "nobody";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const arrived: string[] = [];
  const handlers = hubs.map(hub => network.transportFor(hub).onStream(async (_peer, stream) => {
    try {
      for await (const frame of stream.frames()) {
        const hello = decodeWire(frame);
        if (hello?.type === "hello" && hello.capabilities.features?.[RELAY_PULL_FEATURE] === 1) {
          arrived.push(hub);
          await gate;
        }
        return;
      }
    } finally {
      stream.close();
    }
  }));
  try {
    for (const [index, key] of hubs.entries()) {
      const app = `app-${index}`;
      expect(await ctx.inbox.registerApp({
        app, name: app, kinds: [], version: 1, relay: { key, provides: true },
      })).toMatchObject({ ok: true });
    }
    const refresh = ctx.relay.refresh();
    try {
      await vi.waitFor(() => expect(arrived).toHaveLength(3));
      expect(new Set(arrived)).toEqual(new Set(hubs.slice(0, 3)));
    } finally {
      release();
      await refresh;
    }
    expect(new Set(arrived)).toEqual(new Set(hubs));
  } finally {
    for (const stop of handlers) stop();
    ctx.relay.close();
  }
});

it("filters shared apps before key deduplication and caps failed attempts at three", async () => {
  const signer = ed25519Signer(new Uint8Array(32).fill(21));
  const key = (n: number) => ed25519Signer(new Uint8Array(32).fill(n)).key;
  const target = key(22);
  const first = key(23);
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const transport = network.transportFor(signer.key);
  const dial = vi.spyOn(transport, "dial");
  const ctx = new CoreContext({
    identity: { key: signer.key, card: { displayName: "sender", bio: "" } },
    store: createPeerCoreStore(signer.key), transport, signer, clock, ids: createSeqIds("selection"),
    relay: { store: createMemoryRelayStore() },
  }, createTrace(clock));
  attachOutbox(ctx);
  const relay = createRelay(ctx);
  ctx.relay = relay;
  ctx.reachability = "open";
  const apps = ["a-unshared", "b-shared", "c-duplicate", "d-off", "e-stopped", "f", "g", "h"];
  try {
    for (const [index, app] of apps.entries()) {
      expect(await ctx.inbox.registerApp({
        app, name: app, kinds: [], version: 1,
        relay: { key: index < 3 ? first : key(30 + index), provides: app !== "e-stopped" },
      })).toEqual({ ok: true, value: undefined });
    }
    ctx.relayUse = { "d-off": "off" };
    const tx = await ctx.store.begin();
    const id = RecordIdSchema.parse(target);
    await tx.compareExchangeOpaque("peer_core_friend_ext", id, null, {
      recordKind: "peer_core_friend_ext", id, revision: 0, updatedAt: clock.now(), deletedAt: null, version: 1,
      value: Object.fromEntries(apps.slice(1).map(app => [app, { v: 1 }])),
    }, DEFAULT_RECORD_LIMITS);
    await tx.commit();
    const item = { kind: "haruspex:mls", suite: "none", target, ttlMs: 60_000, payload: new Uint8Array() };
    expect(await relay.handOffItem(item)).toEqual([]);
    expect(dial.mock.calls.map(([to]) => to)).toEqual([first, key(35), key(36)]);
    dial.mockClear();
    await relay.handOffItem({ ...item, app: "c-duplicate" });
    expect(dial.mock.calls.map(([to]) => to)).toEqual([first]);
    dial.mockClear();
    expect(await relay.handOffItem({ ...item, target: key(24) })).toEqual([]);
    expect(dial).not.toHaveBeenCalled();
    // a friend statement goes to every own hub, whatever the target is known to use.
    await relay.handOffItem({ ...item, kind: "haruspex:friend-request", target: key(24) });
    expect(dial.mock.calls.map(([to]) => to)).toEqual([first, key(35), key(36)]);
    dial.mockClear();
    await relay.handOffItem({ ...item, target: signer.key });
    expect(dial.mock.calls.map(([to]) => to)).toEqual([first, key(35), key(36)]);
    dial.mockClear();
    const locator = parseRelayTarget(`locator:${"01".repeat(32)}`);
    if (locator === undefined) throw new Error("invalid fixture locator");
    await relay.handOffItem({ ...item, target: locator });
    expect(dial.mock.calls.map(([to]) => to)).toEqual([first, key(35), key(36)]);
    dial.mockClear();
    await relay.refresh();
    expect(dial.mock.calls.map(([to]) => to)).not.toContain(key(33));
    expect(dial.mock.calls.map(([to]) => to)).not.toContain(key(34));
  } finally {
    relay.close();
  }
});

it("collects only other friends' hubs for apps in use, within the cap", () => {
  const key = (n: number) => ed25519Signer(new Uint8Array(32).fill(n)).key;
  const [me, mine] = [key(1), key(2)];
  const hubs = (apps: Record<string, string>) => ({ v: 1, apps });
  const inUse = [{ app: "garden", key: mine }];
  const disclosed = [
    hubs({ garden: key(3), chess: key(4) }), hubs({ garden: mine }), hubs({ garden: me }), hubs({ garden: key(3) }),
    { v: 2, apps: { garden: key(5) } }, hubs({ garden: "not a key" }),
  ];
  expect(chooseFriendHubs(me, inUse, disclosed)).toEqual([key(3)]);
  expect(chooseFriendHubs(me, [], disclosed)).toEqual([]);
  const many = [10, 11, 12, 13].map(n => hubs({ garden: key(n) }));
  expect(chooseFriendHubs(me, inUse, many)).toEqual([key(10), key(11), key(12)]);
  expect(readRelayHubs({
    v: 1, apps: { ["x".repeat(DEFAULT_RECORD_LIMITS.maxBytes)]: key(14) },
  })).toEqual({});
});

it("skips malformed hub frames before both the handshake and pull reply", async () => {
  const signer = ed25519Signer(new Uint8Array(32).fill(41));
  const hub = ed25519Signer(new Uint8Array(32).fill(42)).key;
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const ctx = new CoreContext({
    identity: { key: signer.key, card: { displayName: "sender", bio: "" } },
    store: createPeerCoreStore(signer.key), transport: network.transportFor(signer.key),
    signer, clock, ids: createSeqIds("malformed"),
    relay: { store: createMemoryRelayStore() },
  }, createTrace(clock));
  attachOutbox(ctx);
  ctx.relay = createRelay(ctx);
  ctx.avatars = {
    advertisement: async () => ({}), observe: async () => {},
  } as unknown as typeof ctx.avatars;
  const stop = network.transportFor(hub).onStream(async (_peer, stream) => {
    for await (const _frame of stream.frames()) {
      await stream.send(new TextEncoder().encode("{"));
      await stream.send(encodeWire({ type: "hello-ok", v: 1, nodeId: hub,
        capabilities: { browse: "knock", features: { "relay-items": 1 } } }));
      await stream.send(new TextEncoder().encode("{"));
      await stream.send(encodeWire({ type: "haruspex:relay-taken", v: 1, ids: ["one"] }));
      break;
    }
    stream.close();
  });
  try {
    const session = await openSession(ctx, hub, { refreshApps: false });
    if (typeof session === "string") throw new Error(session);
    try {
      expect(await session.reply()).toMatchObject({ type: "haruspex:relay-taken", ids: ["one"] });
    } finally { session.close(); }
  } finally {
    stop();
    ctx.relay.close();
  }
});
