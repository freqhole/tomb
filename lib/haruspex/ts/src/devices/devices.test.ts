import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it, vi } from "vitest";

import { ed25519Signer } from "../identity/ed25519.js";
import type { Signature } from "../identity/signing.js";
import { verifySignature } from "../identity/verify-signature.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { createIndexedDbDeviceOpStore } from "./idb.js";
import { createMemoryDeviceOpStore } from "./memory.js";
import type { DeviceEntry, DeviceOp, DeviceOpStatement, DeviceOpStore, IdentityRef, OpRejection } from "./ops.js";
import { DEVICE_RULES, DeviceRulesTooNew, deriveDeviceSet } from "./replay.js";
import { acceptAddKey, createAddKey, createGenesis, createRemoveKey, deviceOpId, deviceOpStatementBytes } from "./statement.js";

const readFixture = (name: string): unknown => JSON.parse(
  readFileSync(new URL(`../../../rust/fixtures/devices/${name}.json`, import.meta.url), "utf8"),
);
const fixture = readFixture("ops") as {
  keys: Record<string, { seedByte: number; key: IdentityRef }>;
  ops: Record<string, { statement: DeviceOpStatement; bytesHex: string; id: string; signature: string; accepted?: string }>;
  variants: Record<string, { op: string; signature?: Signature; accepted?: Signature }>;
  entries: Record<string, DeviceEntry>;
  cases: { name: string; ops: string[]; expected: {
    identity?: string; devices?: string[]; heads?: string[]; rejected?: [string, OpRejection][]; rulesTooNew?: number;
  } }[];
  knownFailures: { shape: string; description: string; reproducesIn: string[]; seen: string[]; unseen: string[]; neverActive: string[] }[];
};
const peer = (name: string) => fixture.keys[name].key;
const signer = (name: string) => ed25519Signer(new Uint8Array(32).fill(fixture.keys[name].seedByte));
const id = (name: string) => fixture.ops[name].id;
const signed = (value: string): Signature => ({ suite: "ed25519-v1", value });

function op(name: string): DeviceOp {
  const variant = fixture.variants[name];
  if (variant) {
    const { op: base, ...proof } = variant;
    return { ...op(base), ...proof };
  }
  const { statement, id: operationId, signature, accepted } = fixture.ops[name];
  return {
    id: operationId,
    statement: { ...statement, by: peer(statement.by), key: peer(statement.key), identity: peer(statement.identity), deps: statement.deps.map(id) },
    signature: signed(signature),
    ...(accepted === undefined ? {} : { accepted: signed(accepted) }),
  };
}

function entry(name: string): DeviceEntry {
  const item = fixture.entries[name];
  return {
    ...item, key: peer(item.key), addedBy: item.addedBy === null ? null : peer(item.addedBy),
    removedBy: item.removedBy === null ? null : peer(item.removedBy),
  };
}

describe("device operation vectors", () => {
  it.each(Object.keys(fixture.keys))("derives key %s from its seed", (name) => {
    expect(signer(name).key).toBe(peer(name));
  });

  it.each(Object.keys(fixture.ops))("matches bytes, id and signatures for %s", async (name) => {
    const { statement, id, signature, accepted } = op(name);
    const bytes = deviceOpStatementBytes(statement);
    expect(bytesToHex(bytes)).toBe(fixture.ops[name].bytesHex);
    expect(deviceOpId(bytes)).toBe(id);
    expect(await verifySignature(statement.by, bytes, signature)).toBe(true);
    if (accepted) expect(await verifySignature(statement.key, bytes, accepted)).toBe(true);
  });

  it.each(fixture.cases)("$name", async ({ ops, expected }) => {
    const derived = deriveDeviceSet(ops.map(op));
    if (expected.rulesTooNew !== undefined) {
      await expect(derived).rejects.toEqual(new DeviceRulesTooNew(peer("a"), expected.rulesTooNew));
      return;
    }
    expect(await derived).toEqual({
      identity: peer(expected.identity!),
      rules: DEVICE_RULES,
      devices: expected.devices!.map(entry),
      heads: expected.heads!.map(id),
      rejected: expected.rejected!.map(([name, reason]) => ({ id: id(name), reason })),
    });
  });

  // pre-existing rule (b) settle shapes where unseen ops by a removed key bring a key back. each case pins the
  // failure so a fix shows up here: when one stops reproducing, move it to the cases with its full expected set.
  it.each(fixture.knownFailures)("known rule (b) failure still reproduces: $shape", async ({ seen, unseen, neverActive, reproducesIn }) => {
    const activeOf = async (names: string[]) => (await deriveDeviceSet(names.map(op))).devices
      .filter(({ status }) => status === "active").map(({ key }) => key);
    const keys = neverActive.map(peer);
    expect((await activeOf(seen)).some((key) => keys.includes(key))).toBe(false);
    expect((await activeOf([...seen, ...unseen])).some((key) => keys.includes(key))).toBe(reproducesIn.includes("ts"));
  });
});

it("builds the fixture operations with either a local signer or remote acceptance", async () => {
  const a = signer("a");
  const b = signer("b");
  const c = signer("c");
  const genesis = await createGenesis(a);
  expect(genesis).toEqual(op("g"));
  expect(await createAddKey(a.key, a, b, [genesis.id], UnixMillisSchema.parse(20), "laptop")).toEqual(op("b"));
  const deps = [genesis.id, id("b")];
  const at = UnixMillisSchema.parse(10);
  const accepted = await acceptAddKey(a.key, b.key, c, deps, at, "phone");
  const child = await createAddKey(a.key, b, { key: c.key, accepted }, deps, at, "phone");
  expect(child).toEqual({ ...op("child"), statement: { ...op("child").statement, deps: [...deps].sort() } });
  expect(deps).toEqual([id("g"), id("b")]);
  expect(await createRemoveKey(a.key, a, b.key, [id("b")], UnixMillisSchema.parse(30))).toEqual(op("remove_b"));
});

it("rejects oversized labels before signing and counts Unicode code points", async () => {
  const a = signer("a");
  const b = signer("b");
  const deps = [id("g")];
  const at = UnixMillisSchema.parse(0);
  const symbol = String.fromCodePoint(0x1f3a7);
  const sign = vi.fn(b.sign);
  await expect(acceptAddKey(a.key, a.key, { ...b, sign }, deps, at, symbol.repeat(65))).rejects.toThrow("invalid add_key");
  await expect(createAddKey(a.key, a, { ...b, sign }, deps, at, symbol.repeat(65))).rejects.toThrow("invalid add_key");
  expect(sign).not.toHaveBeenCalled();
  const add = await createAddKey(a.key, a, b, deps, at, symbol.repeat(64));
  expect((await deriveDeviceSet([op("g"), add])).devices[1]?.label).toBe(symbol.repeat(64));
});

it("verifies via the supplied async verifier and rejects an id that does not bind the statement", async () => {
  const verify = vi.fn(async () => false);
  const genesis = op("g");
  const forged = { ...op("b"), id: "0".repeat(64) };
  const result = await deriveDeviceSet([genesis, forged], verify);
  expect(verify).toHaveBeenCalledExactlyOnceWith(genesis.statement.by, deviceOpStatementBytes(genesis.statement), genesis.signature);
  expect(result.devices).toEqual([]);
  expect(result.rejected).toEqual([
    { id: forged.id, reason: "malformed" },
    { id: genesis.id, reason: "bad_signature" },
  ]);
  await expect(deriveDeviceSet([])).rejects.toThrow("do not name an identity");
});

it.each([0, 1, 2, 3, 4, 5])("replays seeded history %i independently of delivery order", async (trial) => {
  let seed = 0xdecafbad + trial;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  function shuffle(items: readonly DeviceOp[]): DeviceOp[] {
    const shuffled = [...items];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = next() % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  }
  const [a, b, c] = Array.from({ length: 3 }, () => ed25519Signer(Uint8Array.from({ length: 32 }, () => next() >>> 24)));
  const genesis = await createGenesis(a);
  const add = await createAddKey(a.key, a, b, [genesis.id], UnixMillisSchema.parse(next()));
  const child = await createAddKey(a.key, b, c, [add.id, genesis.id], UnixMillisSchema.parse(next()));
  const removeA = await createRemoveKey(a.key, b, a.key, [child.id], UnixMillisSchema.parse(next()));
  const removeB = await createRemoveKey(a.key, a, b.key, [child.id], UnixMillisSchema.parse(next()));
  const subset = [genesis, add, child, removeB];
  const full = [...subset, removeA];
  const before = await deriveDeviceSet(subset);
  const after = await deriveDeviceSet(full);
  expect(before.rejected).toEqual([]);
  expect(after.rejected).toEqual([removeA.id, removeB.id].sort().map((id) => ({ id, reason: "signer_not_active" })));
  expect(after.heads).toEqual([removeA.id, removeB.id].sort());
  expect(after.devices.map(({ status }) => status)).toEqual(["suspended", "suspended", "active"]);
  for (let round = 0; round < 8; round++) {
    expect(await deriveDeviceSet(shuffle(subset))).toEqual(before);
    expect(await deriveDeviceSet(shuffle(full))).toEqual(after);
  }
});

it("keeps the active set when a removed signer races its removal across seeded ids", async () => {
  const base = [op("g"), op("b"), op("remove_b")];
  const removal = id("remove_b");
  const active = (set: Awaited<ReturnType<typeof deriveDeviceSet>>) =>
    set.devices.filter(({ status }) => status === "active").map(({ key }) => key);
  const expected = active(await deriveDeviceSet(base));
  const b = signer("b");
  const d = signer("d");
  let seed = 0x4ea3;
  let lower = 0;
  for (let i = 0; i < 24; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const add = await createAddKey(peer("a"), b, d, [id("b")], UnixMillisSchema.parse(seed));
    if (add.id < removal) lower++;
    const result = await deriveDeviceSet([add, ...base]);
    expect(active(result)).toEqual(expected);
    expect(result.rejected).toEqual([{ id: add.id, reason: "signer_removed" }]);
  }
  expect(lower).toBeGreaterThan(0);
  expect(lower).toBeLessThan(24);
});

// unseen ops by a removed key may suspend keys (a counter-removal can start a dispute), but never make one active.
it.each([0, 1, 2, 3, 4, 5])("ignores unseen ops by an effectively removed key in generated set %i", async (trial) => {
  let seed = 0x5eed0 + trial * 7919;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const pick = <T,>(items: readonly T[]): T => items[next() % items.length];
  const active = (set: Awaited<ReturnType<typeof deriveDeviceSet>>) =>
    set.devices.filter(({ status }) => status === "active").map(({ key }) => key);
  let checked = 0;
  for (let round = 0; round < 8; round++) {
    const pool = Array.from({ length: 7 }, () => ed25519Signer(Uint8Array.from({ length: 32 }, () => next() >>> 24)));
    const [a] = pool;
    const ops: DeviceOp[] = [await createGenesis(a)];
    const added = [a];
    let fresh = 1;
    for (let step = 0; step < 6; step++) {
      const by = pick(added);
      const deps = [...new Set([ops[ops.length - 1].id, pick(ops).id])];
      const at = UnixMillisSchema.parse(next());
      if (fresh < 5 && next() % 2 === 0) {
        const key = pool[fresh++];
        added.push(key);
        ops.push(await createAddKey(a.key, by, key, deps, at));
      } else {
        ops.push(await createRemoveKey(a.key, by, pick(added).key, deps, at));
      }
    }
    const base = await deriveDeviceSet(ops);
    const rejected = new Set(base.rejected.map(({ id }) => id));
    const effective = ops.filter(({ id, statement }) => statement.kind === "remove_key" && !rejected.has(id));
    for (const removal of effective) {
      const removed = added.find(({ key }) => key === removal.statement.key)!;
      const deps = [...new Set([pick(ops).id, pick(ops).id])];
      const extra = pool[5];
      const unseen = [await createAddKey(a.key, removed, extra, deps, UnixMillisSchema.parse(next()))];
      unseen.push(await createAddKey(a.key, extra, pool[6], [unseen[0].id], UnixMillisSchema.parse(next())));
      unseen.push(await createRemoveKey(a.key, removed, pick(added).key, deps, UnixMillisSchema.parse(next())));
      const result = await deriveDeviceSet([...ops, ...unseen]);
      expect(active(base)).toEqual(expect.arrayContaining(active(result)));
      expect(result.devices.some(({ key }) => key === extra.key)).toBe(false);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(0);
});

type StoreStep =
  | { put: string; ops: string[]; reject?: boolean }
  | { list: string; expect: string[] }
  | { identities: string[] };
const storeFixture = readFixture("store") as { steps: StoreStep[] };
const adapters: readonly [string, () => DeviceOpStore][] = [
  ["memory", createMemoryDeviceOpStore],
  ["idb", () => createIndexedDbDeviceOpStore("device-ops-conformance")],
];

describe.each(adapters)("%s device operation store", (_, create) => {
  it("conforms to the shared put and list vectors", async () => {
    const store = create();
    for (const [index, step] of storeFixture.steps.entries()) {
      const message = `step ${index}`;
      if ("put" in step) {
        const put = store.put(peer(step.put), step.ops.map(op));
        if (step.reject) await expect(put, message).rejects.toThrow("store identity");
        else await put;
      } else if ("list" in step) {
        expect(await store.list(peer(step.list)), message).toEqual(step.expect.map(op));
      } else {
        expect(await store.identities(), message).toEqual(step.identities.map(peer));
      }
    }
  });
});

it("reads committed operations from another indexeddb store instance", async () => {
  const name = "device-ops-reopen";
  await createIndexedDbDeviceOpStore(name).put(peer("a"), [op("g")]);
  expect(await createIndexedDbDeviceOpStore(name).list(peer("a"))).toEqual([op("g")]);
});
