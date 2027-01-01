import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { UnixMillisSchema } from "../../social/core/primitives.js";
import { castKey } from "./cast.js";
import { createScenarioStepper, expandScenario, expectScenarioPasses, parseDuration, parseScenario, runScenario, variationsToRun, VARIATIONS, varyScenario } from "./scenario.js";
import { buildScenarioWorld } from "./scenario-world.js";
import { buildAddressWorld } from "./world.js";
import { previousPeers } from "./declared.js";
import { createIndexedDbSocialStore } from "../../social/store/idb.js";
import type { SocialTransaction } from "../../social/core/contracts.js";
import type { CastName, ScenarioEnv, ScenarioPeer, ScenarioView } from "./types.js";

function fakeEnv(friends: ScenarioView["friends"] = []) {
  const events: unknown[] = [];
  const view: ScenarioView = { friends, requests: { incoming: [], outgoing: [] }, audience: "friends", findings: [] };
  const peer = (name: CastName): ScenarioPeer => ({
    name,
    async run(command, args) {
      await Promise.resolve();
      events.push([name, command, args]);
      if (command === "crash") throw new Error("unexpected peer error");
      return command === "deny" ? { ok: false, error: "command denied" } : { ok: true };
    },
    async view() {
      await Promise.resolve();
      events.push([name, "view"]);
      return view;
    },
    async restart() {
      await Promise.resolve();
      events.push([name, "restart"]);
    },
  });
  const env: ScenarioEnv = {
    peers: {
      nancy: peer("nancy"), sluggo: peer("sluggo"), fritzi: peer("fritzi"), rollo: peer("rollo"),
      butch: peer("butch"), irma: peer("irma"), oona: peer("oona"), phil: peer("phil"), agnes: peer("agnes"),
    },
    clock: {
      now: () => UnixMillisSchema.parse(0),
      advance: (ms) => { events.push(["advance", ms]); },
      advanceTo: () => { throw new Error("unexpected advanceTo"); },
      schedule: () => { throw new Error("unexpected schedule"); },
      pendingCount: () => 0,
    },
    network: {
      transportFor: () => { throw new Error("unexpected transportFor"); },
      setOnline: (key, online) => { events.push(["setOnline", key, online]); },
      setConnectionStatus: () => { throw new Error("unexpected setConnectionStatus"); },
      isOnline: () => { throw new Error("unexpected isOnline"); },
      tap: () => { throw new Error("unexpected tap"); },
      pendingHandlers: () => 0,
      async settle() {
        await Promise.resolve();
        events.push("settle");
      },
    },
  };
  return { env, events, view };
}

it("loads and passes the connect fixture after settlement", async () => {
  const fixture = new URL("../../../../rust/fixtures/scenarios/connect.json", import.meta.url);
  const scenario = parseScenario(JSON.parse(readFileSync(fixture, "utf8")));
  const { env, events } = fakeEnv();
  expectScenarioPasses(await runScenario(scenario, env));
  expect(events).toEqual(["settle", ["nancy", "view"]]);
});

it("uses the default seed for a seeded scenario and rejects unsupported peer setup", async () => {
  const scenario = parseScenario({ name: "default seed", cast: ["nancy", "sluggo"], steps: [] });
  const world = await buildScenarioWorld(scenario, {});
  try {
    const snapshot = await world.peers.nancy.snapshot();
    expect(snapshot.friends.groups.flatMap(group => group.friends).map(friend => friend.person.name)).toContain("sluggo");
  } finally {
    await Promise.all(Object.values(world.peers).map(peer => peer.close()));
  }
  expect(() => buildScenarioWorld({ ...scenario, peers: { nancy: { reachability: "open" } } }, {}))
    .toThrow("seeded scenario worlds do not support peer setup");
});

it.each(["memory", "indexeddb"] as const)("runs the shared friend request scenario with %s peers", async (adapter) => {
  const fixture = new URL("../../../../rust/fixtures/scenarios/friend-request.json", import.meta.url);
  const scenario = parseScenario(JSON.parse(readFileSync(fixture, "utf8")));
  let finalizationsWithOpaqueWrites = 0;
  const world = adapter === "memory" ? buildScenarioWorld(scenario) : buildAddressWorld(
    scenario.cast, previousPeers(scenario), scenario.peers, undefined, undefined,
    (snapshot) => {
      const store = createIndexedDbSocialStore("scenario-friend-request", snapshot);
      return {
        async begin() {
          const tx = await store.begin();
          let opaqueDirty = false;
          return {
            ...tx,
            async compareExchangeOpaque(...args: Parameters<SocialTransaction["compareExchangeOpaque"]>) {
              await tx.compareExchangeOpaque(...args);
              opaqueDirty = true;
            },
            async applyAndFinalize(...args: Parameters<SocialTransaction["applyAndFinalize"]>) {
              if (opaqueDirty) finalizationsWithOpaqueWrites++;
              return tx.applyAndFinalize(...args);
            },
          };
        },
      };
    },
  );
  try {
    expectScenarioPasses(await runScenario(scenario, world.env));
    if (adapter === "indexeddb") expect(finalizationsWithOpaqueWrites).toBeGreaterThan(0);
    expect((await world.adapters.nancy.view()).friends).toEqual(
      expect.arrayContaining([expect.objectContaining({ peer: "sluggo", status: "accepted" })]),
    );
  } finally {
    await Promise.all(Object.values(world.peers).map(peer => peer.close()));
  }
});

it("rejects unknown cast names, extra fields, and mixed or malformed steps", () => {
  const valid = { name: "parser", cast: ["nancy"], steps: [] };
  expect(() => parseScenario({ ...valid, extra: true })).toThrow();
  expect(() => parseScenario({ ...valid, cast: ["unknown"] })).toThrow();
  for (const step of [
    { peer: "unknown", expect: {} },
    { restart: "unknown" },
    { settle: true, offline: "nancy" },
    { settle: false },
    { peer: "nancy", do: "test", args: [] },
    { peer: "nancy", expect: {}, extra: true },
  ]) {
    expect(() => parseScenario({ ...valid, steps: [step] })).toThrow();
  }
});

it("accepts shorthand units but rejects malformed and overflowing durations", () => {
  const scenario = (advance: string) => parseScenario({ name: "time", cast: [], steps: [{ advance }] });
  for (const [duration, millis] of Object.entries({ "30s": 30_000, "5m": 300_000, "1h": 3_600_000, "60d": 5_184_000_000 })) {
    expect(scenario(duration).steps).toEqual([{ advance: duration }]);
    expect(parseDuration(duration)).toBe(millis);
  }
  for (const duration of ["0s", "-2s", "1.5m", "7ms", " 2s", "1s\n", "9007199254741s"]) {
    expect(() => scenario(duration)).toThrow();
    expect(() => parseDuration(duration)).toThrow("invalid scenario duration");
  }
});

it("runs every step in order and reports command and expectation failures", async () => {
  const { env, events, view } = fakeEnv([{ peer: "sluggo", status: "accepted" }]);
  const expected = { friends: { $length: 0 } };
  const scenario = parseScenario({
    name: "failed steps", cast: ["nancy", "sluggo"], steps: [
      { peer: "nancy", do: "deny" },
      { offline: "sluggo" },
      { advance: "5m" },
      { restart: "nancy" },
      { peer: "nancy", expect: expected },
      { online: "sluggo" },
      { peer: "sluggo", do: "addFriend", args: { to: "nancy" } },
    ],
  });
  const report = await runScenario(scenario, env);
  expect(events).toEqual([
    ["nancy", "deny", {}],
    ["setOnline", castKey("sluggo"), false],
    ["advance", 300_000],
    "settle",
    ["nancy", "restart"],
    ["nancy", "view"],
    ["setOnline", castKey("sluggo"), true],
    ["sluggo", "addFriend", { to: "nancy" }],
  ]);
  expect(report.ok).toBe(false);
  expect(report.steps.map(({ ok }) => ok)).toEqual([false, true, true, true, false, true, true]);
  expect(report.steps[0]).toMatchObject({ index: 0, message: "command denied" });
  expect(report.steps[4]).toMatchObject({
    index: 4, expected: JSON.stringify(expected), actual: JSON.stringify(view),
  });
  expect(() => expectScenarioPasses(report)).toThrow(/failed steps[\s\S]*command denied[\s\S]*expected .* but got/);
});

it("matches recursive unordered array subsets without implying a count", async () => {
  const { env } = fakeEnv([
    { peer: "sluggo", status: "accepted" },
    { peer: "rollo", status: "accepted" },
    { peer: "butch", status: "pending" },
  ]);
  const report = await runScenario(parseScenario({
    name: "partial match", cast: ["nancy"], steps: [
      { peer: "nancy", expect: { friends: [{ peer: "rollo" }, { peer: "sluggo" }], requests: { incoming: [] } } },
      { peer: "nancy", expect: { friends: [] } },
      { peer: "nancy", expect: { friends: [{ peer: "sluggo" }, { peer: "sluggo" }, { peer: "sluggo" }, { peer: "sluggo" }] } },
      { peer: "nancy", expect: { friends: [{ peer: "phil" }] } },
    ],
  }), env);
  expect(report.steps.map(({ ok }) => ok)).toEqual([true, true, true, false]);
});

it("matches numeric minimums without coercion or extra keys", async () => {
  const { env, view } = fakeEnv();
  Object.assign(view, { dials: { rollo: 2 } });
  const report = await runScenario(parseScenario({
    name: "minimum", cast: ["nancy"], steps: [
      { peer: "nancy", expect: { dials: { rollo: { $atLeast: 1 } } } },
      { peer: "nancy", expect: { dials: { rollo: { $atLeast: 3 } } } },
      { peer: "nancy", expect: { dials: { rollo: { $atLeast: "1" } } } },
      { peer: "nancy", expect: { dials: { rollo: { $atLeast: 1, extra: true } } } },
    ],
  }), env);
  expect(report.steps.map(({ ok }) => ok)).toEqual([true, false, false, false]);
});

it("registers relay apps only on peers that declare them", async () => {
  const world = buildAddressWorld(["nancy", "rollo", "sluggo"], undefined, {
    nancy: { apps: { garden: { name: "garden", relay: "rollo" } } },
  });
  try {
    expect(await world.peers.nancy.apps.list()).toMatchObject({ ok: true, value: [{ id: "garden" }] });
    expect(await world.peers.sluggo.apps.list()).toEqual({ ok: true, value: [] });
  } finally {
    await Promise.all(Object.values(world.peers).map(peer => peer.close()));
  }
});

it("does not swallow unexpected adapter errors", async () => {
  const { env } = fakeEnv();
  const scenario = parseScenario({
    name: "crash", cast: ["nancy"], steps: [{ peer: "nancy", do: "crash" }],
  });
  await expect(runScenario(scenario, env)).rejects.toThrow("unexpected peer error");
});

it("steps on demand, preserves failed results, and rewinds without mutating the environment", async () => {
  const { env, events } = fakeEnv();
  const scenario = parseScenario({
    name: "stepper", cast: ["nancy"], steps: [{ peer: "nancy", do: "deny" }, { advance: "1m" }],
  });
  const cursor = createScenarioStepper(scenario, env);
  const first = cursor.next();
  expect(() => cursor.reset()).toThrow("already running");
  await expect(cursor.next()).rejects.toThrow("already running");
  await expect(first).resolves.toMatchObject({ index: 0, ok: false, message: "command denied" });
  expect(cursor.index).toBe(1);
  expect(events).toEqual([["nancy", "deny", {}]]);
  await expect(cursor.next()).resolves.toMatchObject({ index: 1, ok: true });
  expect(cursor.done).toBe(true);
  await expect(cursor.next()).resolves.toBeUndefined();
  cursor.reset();
  expect(cursor.index).toBe(0);
  expect(cursor.done).toBe(false);
  expect(events).toEqual([["nancy", "deny", {}], ["advance", 60_000], "settle"]);
});

it("expands use blocks and rejects repeats, unknown blocks and conflicting setup", () => {
  const blocks: Record<string, unknown> = {
    "nancy-has-a-phone": { name: "nancy-has-a-phone", cast: ["nancy", "nancy.phone"], peers: { "nancy.phone": { identity: "nancy", device: "phone" } }, steps: [] },
    "nancy-and-sluggo-are-friends": { name: "nancy-and-sluggo-are-friends", cast: ["nancy", "sluggo"], steps: [{ settle: true }] },
  };
  const readBlock = (name: string) => {
    if (!(name in blocks)) throw new Error(`unknown block ${name}`);
    return blocks[name];
  };
  const expand = (use: string[], peers = {}) => expandScenario({ name: "composed", cast: ["sluggo"], use, peers, steps: [{ offline: "nancy.phone" }] }, readBlock);
  expect(expand(["nancy-has-a-phone", "nancy-and-sluggo-are-friends"])).toEqual({
    name: "composed", cast: ["sluggo", "nancy", "nancy.phone"],
    peers: { "nancy.phone": { identity: "nancy", device: "phone" } },
    steps: [{ settle: true }, { offline: "nancy.phone" }],
  });
  expect(() => expand(["nancy-has-a-phone", "nancy-has-a-phone"])).toThrow("listed twice");
  expect(() => expand(["nobody-is-here"])).toThrow("unknown block nobody-is-here");
  expect(() => expand(["nancy-has-a-phone"], { "nancy.phone": { device: "laptop" } }))
    .toThrow("block nancy-has-a-phone conflicts with an earlier setting at peers.nancy.phone.device");
  expect(() => expand(["nancy-has-a-phone"], { "nancy.phone": { device: "phone" } })).not.toThrow();
});

it("applies variations to an expanded scenario", () => {
  const scenario = { name: "varied", cast: ["nancy", "sluggo"], steps: [], variations: ["one-silent-peer"] };
  expect(parseScenario(scenario).variations).toEqual(["one-silent-peer"]);
  expect(() => parseScenario({ ...scenario, variations: ["one-loud-peer"] })).toThrow();
  expect(varyScenario(scenario, "one-older-peer")).toMatchObject({ peers: { sluggo: { previous: true } } });
  expect(varyScenario(scenario, "one-silent-peer")).toMatchObject({
    cast: ["nancy", "sluggo", "fritzi"],
    steps: [{ peer: "fritzi", expect: { friends: { $length: 0 } } }],
  });
  expect(varyScenario({ ...scenario, cast: ["nancy"] }, "one-older-peer")).toMatch("does not fit this cast");
  expect(varyScenario({ ...scenario, peers: { sluggo: { sends: "tampered-deadline" } } }, "one-older-peer"))
    .toMatch("older wire form");
  for (const name of ["through-relay-hub", "two-hubs"]) {
    expect(VARIATIONS.find((variation) => variation.name === name)?.unsupported).toBeTruthy();
    expect(() => varyScenario(scenario, name)).toThrow("not supported yet");
  }
  expect(variationsToRun(scenario, " one-older-peer,one-silent-peer ").map(({ name }) => name)).toEqual(["one-silent-peer", "one-older-peer"]);
});
