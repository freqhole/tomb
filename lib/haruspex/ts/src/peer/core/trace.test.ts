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

// knownBug first-request-relay: a sender learns a person's apps only as a friend, so the first
// request in these relay tests is never relayed. they are it.fails until that is decided (see
// docs/progress/HUB-VARIETY.md bug 2) and turn red when it is fixed.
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

it.fails("traces transport reasons for direct and relay dials", async () => {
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

it.fails("traces stored and refused relay acknowledgements", async () => {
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

it.fails("traces a newly held relay item", async () => {
  const w = await relayWorld();
  const [{ id }] = await w.held.rollo.forTarget(sluggo.key, 20);
  expect(events(w, "rollo", "held")).toEqual([
    { kind: "held", at: w.clock.now(), item: id, target: sluggo.key, from: nancy.key },
  ]);
});

it.fails("traces the same delivered ids on the relay and target", async () => {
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

it.fails("traces taken ids once the relay has removed them", async () => {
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

it.fails.each([true, false])("prunes outbound and held items without delivering them (reports held ids: %s)", async (reportIds) => {
  const w = await relayWorld();
  if (!reportIds) delete w.held.rollo.expireIds;
  const [{ id, expiresAt }] = (await w.peers.nancy.snapshot()).requests.outgoing;
  const [held] = await w.held.rollo.forTarget(sluggo.key, 20);
  w.clock.advance(held.expiresAt - w.clock.now() - 1);
  await w.peers.nancy.idle();
  expect(events(w, "nancy", "expired")).toEqual([]);
  expect(await w.held.rollo.forTarget(sluggo.key, 20)).toEqual([held]);
  expect(held.expiresAt).toBe(expiresAt);
  w.clock.advance(1);
  await w.peers.nancy.idle();
  await reconnect(w);
  expect(events(w, "nancy", "expired")).toEqual([{ kind: "expired", at: expiresAt, item: id }]);
  expect(events(w, "rollo", "expired").filter(({ item }) => item === held.id)).toEqual([
    ...(reportIds ? [{ kind: "expired", at: expiresAt, item: held.id }] : []),
  ]);
  expect(await w.held.rollo.forTarget(sluggo.key, 20)).toEqual([]);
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

it.fails("replays offline-request-via-relay with an ordered trace across all three peers", async () => {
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
  expect(relevant.map(({ name, event }) => [name, event.kind])).toEqual([
    ["nancy", "dial_failed"], ["rollo", "held"], ["nancy", "handed_to_relay"],
    ["rollo", "presence"], ["rollo", "delivered"], ["sluggo", "delivered"], ["rollo", "taken"],
    ["rollo", "held"], ["sluggo", "handed_to_relay"], ["rollo", "presence"],
    ["rollo", "delivered"], ["nancy", "delivered"], ["rollo", "taken"],
  ]);
});
