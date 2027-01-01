import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { cast } from "../../testing/peer/cast.js";
import { expectScenarioPasses, parseScenario, runScenario } from "../../testing/peer/scenario.js";
import type { CastName } from "../../testing/peer/types.js";
import { buildWorld } from "../../testing/peer/world.js";
import type { TraceEvent } from "../trace.js";
import { scopeFor } from "./ids.js";

const { nancy, sluggo, rollo } = cast;
type World = ReturnType<typeof buildWorld>;
const worlds: World[] = [];

function world(...options: Parameters<typeof buildWorld>): World {
  const value = buildWorld(...options);
  worlds.push(value);
  return value;
}

afterEach(async () => {
  for (const { peers } of worlds.splice(0)) await Promise.all(Object.values(peers).map((peer) => peer.close()));
});

function events<K extends TraceEvent["kind"]>(w: World, name: CastName, kind: K) {
  return w.trace[name].filter((event): event is TraceEvent & { kind: K } => event.kind === kind);
}

async function befriend(w: World, from: CastName, to: CastName) {
  expect(await w.adapters[from].run("addFriend", { to })).toEqual({ ok: true });
  await w.network.settle();
  expect(await w.adapters[to].run("acceptRequest", { from })).toEqual({ ok: true });
  await w.network.settle();
}

const fixture = (path: string) => parseScenario(JSON.parse(readFileSync(new URL(
  `../../../../rust/fixtures/scenarios/${path}.json`, import.meta.url,
), "utf8")));
const joinsGarden = fixture("blocks/nancy-joins-garden-on-rollo");

/** rollo hosts garden and holds for its members: nancy joins it, then hands rollo a request for offline sluggo. */
async function relayWorld(refuse = false) {
  const w = world(["nancy", "sluggo", "rollo"], undefined, {
    nancy: joinsGarden.peers?.nancy,
    sluggo: { disclosedApps: ["garden"], apps: { garden: { name: "garden", relay: "rollo" } } },
    rollo: { ...joinsGarden.peers?.rollo, apps: { garden: { name: "garden", relay: "rollo" } } },
  });
  expectScenarioPasses(await runScenario(joinsGarden, w.env));
  await befriend(w, "sluggo", "rollo");
  if (refuse) vi.spyOn(w.held.rollo, "put").mockResolvedValue({ kind: "refused", reason: "full" });
  w.network.setOnline(sluggo.key, false);
  expect(await w.peers.nancy.addFriend(sluggo.key, "private introduction")).toEqual({ ok: true });
  await w.network.settle();
  return w;
}

async function reconnect(w: World) {
  w.network.setOnline(sluggo.key, true);
  await w.peers.sluggo.restart();
  await w.peers.sluggo.idle();
  await w.network.settle();
}

it("traces transport reasons for direct and relay dials", async () => {
  const w = world(["nancy", "sluggo", "rollo"], (transport, name) => name === "nancy" ? {
    ...transport,
    dial: async (to) => ({ ok: false, error: { kind: to === rollo.key ? "timeout" : "refused" } }),
  } : transport, {
    nancy: { apps: { garden: { name: "garden", relay: "rollo" } } },
    sluggo: { disclosedApps: ["garden"], apps: { garden: { name: "garden", relay: "rollo" } } },
  });
  await w.peers.nancy.idle();
  w.trace.nancy.length = 0;
  await w.peers.nancy.addFriend(sluggo.key);
  const at = w.clock.now();
  expect(events(w, "nancy", "dial_failed")).toEqual([
    { kind: "dial_failed", at, to: sluggo.key, reason: "refused" },
    { kind: "dial_failed", at, to: rollo.key, reason: "timeout" },
  ]);
});

it.each([["accept", "friend-accept"], ["decline", "friend-reject"]] as const)(
  "traces a direct signed request and %s without its payload", async (action, what) => {
    const w = world(["nancy", "sluggo"]);
    const intro = action === "accept" ? ` ${"𝄞\"\\\n".repeat(249)}𝄞𝄞 ` : "\u0000".repeat(1_000);
    const bio = `${"𝄞\n".repeat(999)}𝄞𝄞`;
    expect(await w.peers.nancy.profile.update({ bio: ` ${bio} `, accent: 0x002244 })).toEqual({ ok: true });
    expect(await w.peers.nancy.addFriend(sluggo.key, `${intro}𝄞`)).toMatchObject({ ok: false });
    expect(await w.peers.nancy.addFriend(sluggo.key, intro)).toEqual({ ok: true });
    await w.network.settle();
    const [{ id, introduction, person }] = (await w.peers.sluggo.snapshot()).requests.incoming;
    expect(introduction).toBe(intro);
    expect(person).toMatchObject({ bio, accent: 0x002244, profile: { bio, accent: 0x002244 } });
    const tx = await w.stores.sluggo.begin();
    try {
      const { pendingRequests } = await tx.load(scopeFor(sluggo.key, [nancy.key]));
      expect(pendingRequests[0]?.from.card?.bio).toBe(bio);
    } finally {
      await tx.rollback();
    }
    expect(events(w, "nancy", "sent")).toEqual([
      { kind: "sent", at: w.clock.now(), to: sluggo.key, item: id, what: "friend-request" },
    ]);
    w.clock.advance(1);
    await w.adapters.sluggo.run(`${action}Request`, { from: "nancy" });
    await w.network.settle();
    expect(events(w, "sluggo", "sent")).toEqual([
      { kind: "sent", at: w.clock.now(), to: nancy.key, item: id, what },
    ]);
  },
);

it("traces stored and refused relay acknowledgements", async () => {
  const stored = await relayWorld();
  const refused = await relayWorld(true);
  const [{ id }] = await stored.held.rollo.forTarget(sluggo.key, 20);
  for (const [w, result] of [[stored, "stored"], [refused, "refused"]] as const) {
    expect(events(w, "nancy", "handed_to_relay")).toEqual([
      { kind: "handed_to_relay", at: w.clock.now(), relay: rollo.key, item: id, result },
    ]);
  }
  expect(refused.trace.rollo.some(({ kind }) => kind === "held")).toBe(false);
});

it("traces a newly held relay item", async () => {
  const w = await relayWorld();
  const [{ id }] = await w.held.rollo.forTarget(sluggo.key, 20);
  expect(events(w, "rollo", "held")).toEqual([
    { kind: "held", at: w.clock.now(), item: id, target: sluggo.key, from: nancy.key },
  ]);
});

it("traces the same delivered ids on the relay and target", async () => {
  const w = await relayWorld();
  const [{ id }] = await w.held.rollo.forTarget(sluggo.key, 20);
  w.clock.advance(1);
  await reconnect(w);
  const at = w.clock.now();
  expect(events(w, "rollo", "delivered")).toEqual([
    { kind: "delivered", at, items: [id], peer: sluggo.key, direction: "out" },
  ]);
  expect(events(w, "sluggo", "delivered")).toEqual([
    { kind: "delivered", at, items: [id], peer: rollo.key, direction: "in" },
  ]);
});

it("traces taken ids once the relay has removed them", async () => {
  const w = await relayWorld();
  const [{ id }] = await w.held.rollo.forTarget(sluggo.key, 20);
  await reconnect(w);
  expect(events(w, "rollo", "taken")).toEqual([
    { kind: "taken", at: w.clock.now(), items: [id], peer: sluggo.key },
  ]);
  expect(await w.held.rollo.forTarget(sluggo.key, 20)).toEqual([]);
  expect(events(w, "sluggo", "taken")).toEqual([]);
});

it("numbers actual backstop attempts and stamps the timer fire", async () => {
  const w = world(["nancy", "sluggo"]);
  w.network.setOnline(sluggo.key, false);
  await w.peers.nancy.addFriend(sluggo.key);
  const [{ id }] = (await w.peers.nancy.snapshot()).requests.outgoing;
  const start = w.clock.now();
  for (const ms of [60_000, 300_000]) {
    w.clock.advance(ms);
    await w.peers.nancy.idle();
  }
  const retries = events(w, "nancy", "retried");
  expect(retries).toEqual([1, 2].map((attempt) => ({
    kind: "retried", at: expect.any(Number), item: id, to: sluggo.key, attempt,
  })));
  expect(retries.map(({ at }) => at - start)).toEqual([60_000, 360_000]);
});

it.each([true, false])("prunes outbound and held items without delivering them (reports held ids: %s)", async (reportIds) => {
  const w = await relayWorld();
  if (!reportIds) delete w.held.rollo.expireIds;
  const [{ id, expiresAt: deadline }] = (await w.peers.nancy.snapshot()).requests.outgoing;
  const expiresAt = deadline!;
  const [held] = await w.held.rollo.forTarget(sluggo.key, 20);
  // sluggo has no role on rollo, so the hub holds the request 7 days, before its own deadline.
  expect(held.expiresAt).toBe(w.clock.now() + 7 * 86_400_000);
  expect(held.expiresAt).toBeLessThan(expiresAt);
  w.clock.advance(held.expiresAt - w.clock.now() - 1);
  await w.peers.nancy.idle();
  expect(events(w, "nancy", "expired")).toEqual([]);
  expect(await w.held.rollo.forTarget(sluggo.key, 20)).toEqual([held]);
  w.clock.advance(1);
  await w.peers.nancy.idle();
  await reconnect(w);
  expect(events(w, "rollo", "expired").filter(({ item }) => item === held.id)).toEqual([
    ...(reportIds ? [{ kind: "expired", at: held.expiresAt, item: held.id }] : []),
  ]);
  expect(await w.held.rollo.forTarget(sluggo.key, 20)).toEqual([]);
  expect(events(w, "nancy", "expired")).toEqual([]);
  w.clock.advance(expiresAt - w.clock.now());
  await w.peers.nancy.idle();
  expect(events(w, "nancy", "expired")).toEqual([{ kind: "expired", at: expiresAt, item: id }]);
  expect(events(w, "sluggo", "delivered")).toEqual([]);
});

it("traces incoming findings with the authenticated peer and available request id", async () => {
  const w = world(["nancy", "sluggo"]);
  const dial = await w.network.transportFor(nancy.key).dial(sluggo.key);
  if (!dial.ok) throw new Error("sluggo is unreachable");
  const request = { type: "friend-request", v: 1, fromNodeId: rollo.key, fromUsername: "not nancy" };
  for (const body of [request, { ...request, requestId: "unsigned" }]) {
    await dial.stream.send(encodeMessage(decodeFriendzMessage(body)));
  }
  dial.stream.close();
  await w.network.settle();
  expect(events(w, "sluggo", "dropped")).toEqual([
    { kind: "dropped", at: w.clock.now(), peer: nancy.key, item: null, code: "friend_request_without_id" },
    { kind: "dropped", at: w.clock.now(), peer: nancy.key, item: "unsigned", code: "friend_request_without_proof" },
  ]);
});

it("traces presence on transitions, not on every heartbeat", async () => {
  const w = world(["nancy", "sluggo"]);
  const at = w.clock.now();
  await befriend(w, "nancy", "sluggo");
  w.clock.advance(30_000);
  await w.network.settle();
  await w.peers.nancy.idle();
  w.network.setOnline(sluggo.key, false);
  w.clock.advance(90_000);
  await w.peers.nancy.idle();
  expect(events(w, "nancy", "presence")).toEqual([
    { kind: "presence", at, peer: sluggo.key, online: true },
    { kind: "presence", at: at + 120_000, peer: sluggo.key, online: false },
  ]);
});

it("isolates failing observers and keeps subscriptions across restart until canceled", async () => {
  const w = world(["nancy", "sluggo"]);
  const received: TraceEvent[] = [];
  w.peers.nancy.trace(() => { throw new Error("observer failed"); });
  const cancel = w.peers.nancy.trace((event) => received.push(event));
  w.network.setOnline(sluggo.key, false);
  await w.peers.nancy.addFriend(sluggo.key);
  await w.peers.nancy.restart();
  await w.peers.nancy.idle();
  w.clock.advance(60_000);
  await w.peers.nancy.idle();
  expect(received.map(({ kind }) => kind)).toEqual(["dial_failed", "retried", "dial_failed"]);
  cancel();
  w.clock.advance(300_000);
  await w.peers.nancy.idle();
  expect(received).toHaveLength(3);
  expect(events(w, "nancy", "retried").map(({ attempt }) => attempt)).toEqual([1, 2]);
});

it("replays offline-request-via-relay with an ordered trace across all three peers", async () => {
  const scenario = fixture("offline-request-via-relay");
  const w = world(scenario.cast, undefined, scenario.peers);
  const ordered: { name: CastName; event: TraceEvent }[] = [];
  for (const name of scenario.cast) w.peers[name].trace((event) => ordered.push({ name, event }));
  expectScenarioPasses(await runScenario(scenario, w.env));
  const [request] = events(w, "nancy", "handed_to_relay");
  const [outcome] = events(w, "sluggo", "handed_to_relay");
  expect(request.item).not.toBe(outcome.item);
  const relevant = ordered.filter(({ name, event }) => {
    switch (event.kind) {
      case "dial_failed": return name === "nancy" && event.to === sluggo.key;
      case "presence": return name === "rollo" && event.peer === sluggo.key && !event.online;
      case "held":
      case "handed_to_relay": return event.item === request.item || event.item === outcome.item;
      case "delivered":
        return event.items.includes(request.item) || (event.items.includes(outcome.item) &&
          (name === "rollo" || event.peer === rollo.key));
      case "taken": return name === "rollo" && (event.items.includes(request.item) || event.items.includes(outcome.item));
      default: return false;
    }
  });
  // a returning recipient both pulls and gets a hub push at the same instant; which copy lands
  // first, and whether the second is still there to hand over, is a race. so each item's deliveries
  // and take collapse to one step, and the per-item checks below only assert causal order.
  const steps: [string, string][] = [];
  for (const { name, event } of relevant) {
    if (event.kind === "delivered" || event.kind === "taken") {
      const step: [string, string] = ["rollo", event.items.includes(request.item) ? "hands over request" : "hands over answer"];
      const last = steps[steps.length - 1];
      if (last?.[0] !== step[0] || last[1] !== step[1]) steps.push(step);
    } else steps.push([name, event.kind]);
  }
  expect(steps).toEqual([
    ["nancy", "dial_failed"], ["rollo", "held"], ["nancy", "handed_to_relay"],
    ["rollo", "presence"], ["rollo", "hands over request"],
    ["rollo", "held"], ["sluggo", "handed_to_relay"], ["rollo", "presence"],
    ["rollo", "hands over answer"],
  ]);
  for (const [item, recipient] of [[request.item, "sluggo"], [outcome.item, "nancy"]] as const) {
    const at = (name: CastName, kind: string) => relevant.findIndex(({ name: who, event }) =>
      who === name && event.kind === kind && "items" in event && event.items.includes(item));
    const received = at(recipient, "delivered");
    const taken = at("rollo", "taken");
    expect(received).toBeGreaterThanOrEqual(0);
    expect(taken).toBeGreaterThan(received);
    expect(relevant.filter(({ name, event }) => name === "rollo" && event.kind === "taken" &&
      event.items.includes(item))).toHaveLength(1);
  }
});
