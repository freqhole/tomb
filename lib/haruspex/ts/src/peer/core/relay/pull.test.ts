import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createAddKey, createGenesis, createRemoveKey } from "../../../devices/statement.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import { relayItemId } from "../../../relay/id.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import { DEFAULT_RELAY_POLICY } from "../../../relay/ports.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { CoreContext, type RelayExchange } from "../context.js";
import { createPeerCoreStore } from "../ids.js";
import { createOutbox } from "../outbox.js";
import { createTrace } from "../trace.js";
import { createRelay } from "./relay.js";

const cases = JSON.parse(readFileSync(new URL("../../../../../rust/fixtures/relay/pull-proof.json", import.meta.url), "utf8")) as {
  name: string; history: string; peer: "main" | "phone" | "other"; device: "main" | "phone" | "other"; allowed: boolean;
}[];

it.each(cases)("$name", async ({ history, peer: peerName, device: deviceName, allowed }) => {
  const main = ed25519Signer(new Uint8Array(32).fill(81));
  const phone = ed25519Signer(new Uint8Array(32).fill(82));
  const other = ed25519Signer(new Uint8Array(32).fill(83));
  const hub = ed25519Signer(new Uint8Array(32).fill(84));
  const clock = createManualClock();
  const ops = createMemoryDeviceOpStore();
  const genesis = await createGenesis(main);
  const add = await createAddKey(main.key, main, phone, [genesis.id], clock.now());
  if (history !== "none") {
    const held = [genesis, add];
    if (history === "removed-main" || history === "suspended") {
      held.push(await createRemoveKey(main.key, phone, main.key, [add.id], clock.now()));
    }
    if (history === "removed-phone" || history === "suspended") {
      held.push(await createRemoveKey(main.key, main, phone.key, [add.id], clock.now()));
    }
    await ops.put(main.key, held);
  }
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
  for (const [index, target] of targets.entries()) {
    const payload = new Uint8Array([index + 1]);
    await store.put({
      id: relayItemId("haruspex:app", payload), kind: "haruspex:app", target,
      from: other.key, handedBy: other.key, payload, receivedAt: clock.now(),
      expiresAt: UnixMillisSchema.parse(clock.now() + 60_000), suite: "none",
    }, DEFAULT_RELAY_POLICY);
  }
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
    await relay.servePull(peer, device, session);
    expect(sent).toBe(allowed ? targets.length : 0);
    for (const target of targets) expect(await store.forTarget(target, 10)).toHaveLength(allowed ? 0 : 1);
  } finally {
    relay.close();
  }
});
