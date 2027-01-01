import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../../devices/statement.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import { ADMISSION_KIND } from "../../../relay/admission/seal.js";
import { relayItemId } from "../../../relay/id.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import { DEFAULT_RELAY_POLICY } from "../../../relay/ports.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { CoreContext, type RelayExchange } from "../context.js";
import { createPeerCoreStore } from "../ids.js";
import { handleStream } from "../inbound.js";
import { createOutbox } from "../outbox.js";
import { createTrace } from "../trace.js";
import { createRelay } from "./relay.js";
import { decodeWire, encodeWire, RELAY_ADMISSION_FEATURE, RELAY_PULL_FEATURE } from "./session.js";

const cases = JSON.parse(readFileSync(new URL("../../../../../rust/fixtures/relay/pull-proof.json", import.meta.url), "utf8")) as {
  name: string; history: string; carried?: "active" | "removed-phone";
  peer: "main" | "phone" | "other"; device: "main" | "phone" | "other"; allowed: boolean;
}[];

it.each(cases)("$name", async ({ history, carried: carriedHistory, peer: peerName, device: deviceName, allowed }) => {
  const main = ed25519Signer(new Uint8Array(32).fill(81));
  const phone = ed25519Signer(new Uint8Array(32).fill(82));
  const other = ed25519Signer(new Uint8Array(32).fill(83));
  const hub = ed25519Signer(new Uint8Array(32).fill(84));
  const clock = createManualClock();
  const ops = createMemoryDeviceOpStore();
  const genesis = await createGenesis(main);
  const add = await createAddKey(main.key, main, phone, [genesis.id], clock.now());
  const removePhone = await createRemoveKey(main.key, main, phone.key, [add.id], clock.now());
  if (history !== "none") {
    const held = [genesis, add];
    if (history === "removed-main" || history === "suspended") {
      held.push(await createRemoveKey(main.key, phone, main.key, [add.id], clock.now()));
    }
    if (history === "removed-phone" || history === "suspended") {
      held.push(removePhone);
    }
    await ops.put(main.key, held);
  }
  const carried = carriedHistory === undefined ? undefined
    : carriedHistory === "active" ? [genesis, add] : [genesis, add, removePhone];
  const store = createMemoryRelayStore();
  const network = createLoopbackNetwork({ clock });
  const ctx = new CoreContext({
    identity: { key: hub.key, card: { displayName: "hub", bio: "" } },
    store: createPeerCoreStore(hub.key), transport: network.transportFor(hub.key),
    signer: hub, clock, ids: createSeqIds("pull-proof"),
    devices: { identity: hub.key, ops }, relay: { store, hostedApps: ["garden"] },
  }, createTrace(clock));
  ctx.reachability = "open";
  ctx.outbox = createOutbox({
    store: ctx.store, clock, limits: ctx.limits, track: work => ctx.track(work), friend: async () => false,
    changed() {}, failed() {}, attempted() {},
  });
  const relay = createRelay(ctx);
  const peer = { main, phone, other }[peerName].key;
  const device = { main, phone, other }[deviceName].key;
  const targets = [...new Set([peer, device])];
  const put = async (kind: string, target: typeof peer, byte: number) => {
    const payload = new Uint8Array([byte]);
    const id = relayItemId(kind, payload);
    await store.put({
      id, kind, target, from: other.key, handedBy: other.key, payload, receivedAt: clock.now(),
      expiresAt: UnixMillisSchema.parse(clock.now() + 60_000), suite: "none",
    }, DEFAULT_RELAY_POLICY);
    return id;
  };
  await put("haruspex:friend-request", peer, 1);
  // a copy sealed to the identity key is another device's; no other device is given it.
  const sibling = device === peer ? undefined : await put("haruspex:app", peer, 3);
  if (device !== peer) await put("haruspex:app", device, 2);
  let sent = 0;
  let ids: string[] = [];
  const session: RelayExchange = {
    async send(message) {
      if (message.type !== "haruspex:relay-items") throw new Error("expected held items");
      sent += message.items.length;
      ids = message.items.map(item => item.id);
    },
    async reply() { return { type: "haruspex:relay-taken", v: 1, ids }; },
  };
  try {
    await relay.servePull(peer, device, session, carried);
    expect(sent).toBe(allowed ? targets.length : 0);
    const left = (await store.forTarget(peer, 10)).map(({ id }) => id);
    expect(left.filter(id => id !== sibling)).toHaveLength(allowed ? 0 : 1);
    if (sibling !== undefined) expect(left).toContain(sibling);
    if (device !== peer) expect(await store.forTarget(device, 10)).toHaveLength(allowed ? 0 : 1);
  } finally {
    relay.close();
  }
});

it.each(["idle", "taken"] as const)("bounds the inbound %s read without dropping held items", async (kind) => {
  const hub = ed25519Signer(new Uint8Array(32).fill(84));
  const peer = ed25519Signer(new Uint8Array(32).fill(85)).key;
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const transport = network.transportFor(hub.key);
  const store = createMemoryRelayStore();
  const ctx = new CoreContext({
    identity: { key: hub.key, card: { displayName: "hub", bio: "" } },
    store: createPeerCoreStore(hub.key), transport, signer: hub, clock, ids: createSeqIds("read-deadline"),
    relay: { store },
  }, createTrace(clock));
  ctx.reachability = "open";
  ctx.outbox = createOutbox({
    store: ctx.store, clock, limits: ctx.limits, track: work => ctx.track(work), friend: async () => false,
    changed() {}, failed() {}, attempted() {},
  });
  ctx.relay = createRelay(ctx);
  ctx.avatars = { advertisement: async () => ({}) } as unknown as typeof ctx.avatars;
  const ended = vi.fn();
  let reads = 0;
  const stop = transport.onStream(async (device, stream) => {
    const frames = stream.frames()[Symbol.asyncIterator]();
    await handleStream(ctx, device, {
      ...stream,
      async *frames() {
        for (;;) {
          reads++;
          const result = await frames.next();
          if (result.done) return;
          yield result.value;
        }
      },
    });
    ended();
  });
  const opened = await network.transportFor(peer).dial(hub.key);
  if (!opened.ok) throw new Error("could not open test stream");
  const { stream } = opened;
  try {
    await vi.waitFor(() => expect(reads).toBe(1));
    if (kind === "idle") {
      clock.advance(179_999);
      expect(ended).not.toHaveBeenCalled();
      await stream.send(new TextEncoder().encode("{"));
      await vi.waitFor(() => expect(reads).toBe(2));
      clock.advance(179_999);
    } else {
      const payload = new Uint8Array([1]);
      await store.put({
        id: relayItemId(ADMISSION_KIND, payload), kind: ADMISSION_KIND, target: peer, from: peer,
        handedBy: peer, payload, receivedAt: clock.now(),
        expiresAt: UnixMillisSchema.parse(clock.now() + 60_000), suite: "none",
      }, DEFAULT_RELAY_POLICY);
      const frames = stream.frames()[Symbol.asyncIterator]();
      await stream.send(encodeWire({
        type: "hello", v: 1, nodeId: peer, capabilities: { browse: "knock", features: {
          "relay-items": 2, [RELAY_ADMISSION_FEATURE]: 1, [RELAY_PULL_FEATURE]: 1,
        } },
      }));
      expect(decodeWire((await frames.next()).value)).toMatchObject({ type: "hello-ok" });
      expect(decodeWire((await frames.next()).value)).toMatchObject({ type: "haruspex:relay-items" });
      await vi.waitFor(() => expect(clock.pendingCount()).toBe(1));
      clock.advance(29_999);
    }
    expect(ended).not.toHaveBeenCalled();
    clock.advance(1);
    await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
    if (kind === "taken") expect(await store.forTarget(peer, 10)).toHaveLength(1);
    expect(clock.pendingCount()).toBe(0);
  } finally {
    stream.close();
    stop();
    ctx.relay.close();
  }
});
