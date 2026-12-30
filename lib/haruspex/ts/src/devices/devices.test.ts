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
import { DEVICE_RULES, DeviceRulesTooNew, deriveDeviceSet } from "./replay/index.js";
import { acceptAddKey, createAddKey, createGenesis, createIdentityRetired, createRemoveKey, createRenameKey, deviceOpId, deviceOpStatementBytes } from "./statement.js";
import { DEFAULT_DEVICE_LIMITS } from "./store.js";
import { DeviceOpsMessageSchema, DeviceOpWireSchema, MAX_DEVICE_OP_DEPS } from "./schema.js";
import { admitDeviceOps } from "./store.js";
import { syncMessageSchemas } from "../sync/schema.js";

const readFixture = (name: string): unknown => JSON.parse(
  readFileSync(new URL(`../../../rust/fixtures/devices/${name}.json`, import.meta.url), "utf8"),
);
const fixture = readFixture("ops") as {
  keys: Record<string, { seedByte: number; key: IdentityRef }>;
  ops: Record<string, { statement: DeviceOpStatement; bytesHex: string; id: string; signature: string; accepted?: string }>;
  variants: Record<string, { op: string; signature?: Signature; accepted?: Signature }>;
  entries: Record<string, DeviceEntry>;
  cases: { name: string; ops: string[]; expected: {
    identity?: string; devices?: string[]; heads?: string[]; degraded?: string[]; rejected?: [string, OpRejection][]; rulesTooNew?: number;
  } }[];
  batches: { name: string; ops: string[] }[];
};
// renames ship in their own file, merged the way the rust conformance loader does.
const rename = readFixture("rename") as Pick<typeof fixture, "ops" | "variants" | "entries" | "cases">;
Object.assign(fixture.ops, rename.ops);
Object.assign(fixture.variants, rename.variants);
Object.assign(fixture.entries, rename.entries);
fixture.cases.push(...rename.cases);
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
    const parsed = DeviceOpWireSchema.safeParse(op(name));
    if (parsed.success) expect(parsed.data).toEqual(op(name));
  });

  it.each(fixture.cases)("$name", async ({ ops, expected }) => {
    const derived = deriveDeviceSet(peer(expected.identity ?? "a"), ops.map(op));
    if (expected.rulesTooNew !== undefined) {
      await expect(derived).rejects.toEqual(new DeviceRulesTooNew(peer("a"), expected.rulesTooNew));
      return;
    }
    expect(await derived).toEqual({
      identity: peer(expected.identity!),
      rules: DEVICE_RULES,
      retired: false,
      devices: expected.devices!.map(entry),
      heads: expected.heads!.map(id),
      degraded: (expected.degraded ?? []).map(id).sort(),
      rejected: expected.rejected!.map(([name, reason]) => ({ id: id(name), reason })),
    });
  });

  it.each(fixture.batches)("$name", async ({ ops }) => {
    const identity = peer("a");
    const wire = ops.map(op);
    const synced = syncMessageSchemas([]).Ops.parse({ type: "haruspex:sync-ops", v: 1, ops: wire }).ops;
    const direct = DeviceOpsMessageSchema.parse({ type: "haruspex:device-ops", v: 1, identity, ops: wire }).ops;
    expect(synced).toEqual(wire);
    expect(direct).toEqual(wire);
    expect((await admitDeviceOps(identity, [], synced)).accepted).toEqual(wire);
    expect((await deriveDeviceSet(identity, synced)).rejected).toEqual([]);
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

it("replays a signed retirement idempotently and honors the newer-rules gate", async () => {
  const a = signer("a");
  const genesis = op("g");
  const retirement = await createIdentityRetired(a.key, a, [genesis.id], UnixMillisSchema.parse(30));
  const retired = await deriveDeviceSet(a.key, [genesis, retirement]);
  expect(retired).toMatchObject({ retired: true, heads: [retirement.id], rejected: [] });
  expect(await deriveDeviceSet(a.key, [retirement, genesis, retirement])).toEqual(retired);
  const statement = { ...retirement.statement, rules: DEVICE_RULES + 1 };
  const bytes = deviceOpStatementBytes(statement);
  await expect(deriveDeviceSet(a.key, [genesis, {
    statement, id: deviceOpId(bytes), signature: await a.sign(bytes),
  }])).rejects.toEqual(new DeviceRulesTooNew(a.key, statement.rules));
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
  expect((await deriveDeviceSet(a.key, [op("g"), add])).devices[1]?.label).toBe(symbol.repeat(64));
});

it("builds renames that match the vectors and refuses empty or oversized labels before signing", async () => {
  const a = signer("a");
  const at = UnixMillisSchema.parse(50);
  expect(await createRenameKey(peer("a"), a, peer("b"), [id("b")], at, "studio")).toEqual(op("rename_b"));
  const symbol = String.fromCodePoint(0x1f3a7);
  const sign = vi.fn(a.sign);
  for (const label of ["", symbol.repeat(65)]) {
    await expect(createRenameKey(peer("a"), { ...a, sign }, peer("b"), [id("b")], at, label)).rejects.toThrow("invalid rename_key");
  }
  expect(sign).not.toHaveBeenCalled();
  const renamed = await createRenameKey(peer("a"), a, peer("b"), [id("b")], at, ` ${symbol.repeat(62)} `);
  expect((await deriveDeviceSet(peer("a"), [op("g"), op("b"), renamed])).devices[1]?.label).toBe(` ${symbol.repeat(62)} `);
});

it("verifies via the supplied async verifier and rejects an id that does not bind the statement", async () => {
  const verify = vi.fn(async () => false);
  const genesis = op("g");
  const forged = { ...op("b"), id: "0".repeat(64) };
  const result = await deriveDeviceSet(peer("a"), [genesis, forged], verify);
  expect(verify).toHaveBeenCalledExactlyOnceWith(genesis.statement.by, deviceOpStatementBytes(genesis.statement), genesis.signature);
  expect(result.devices).toEqual([]);
  expect(result.rejected).toEqual([
    { id: forged.id, reason: "malformed" },
    { id: genesis.id, reason: "bad_signature" },
  ]);
  expect((await deriveDeviceSet(peer("a"), [])).devices).toEqual([]);
});

it("round-trips 300 dependency heads and bounds them above the default quota", () => {
  expect(DEFAULT_DEVICE_LIMITS.opsPerIdentity).toBeLessThanOrEqual(MAX_DEVICE_OP_DEPS);
  const original = op("b");
  const deps = Array.from({ length: 300 }, (_, i) => `head-${i}`);
  const input = { ...original, statement: { ...original.statement, deps } };
  expect(DeviceOpWireSchema.parse(JSON.parse(JSON.stringify(input)))).toEqual(input);
  expect(DeviceOpWireSchema.safeParse({
    ...input, statement: { ...input.statement, deps: Array.from({ length: 512 }, (_, i) => `head-${i}`) },
  }).success).toBe(true);
  expect(DeviceOpWireSchema.safeParse({
    ...input, statement: { ...input.statement, deps: Array.from({ length: 513 }, (_, i) => `head-${i}`) },
  }).success).toBe(false);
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
  const before = await deriveDeviceSet(a.key, subset);
  const after = await deriveDeviceSet(a.key, full);
  expect(before.rejected).toEqual([]);
  expect(after.rejected).toEqual([]);
  expect(after.degraded).toEqual([removeA.id, removeB.id].sort());
  expect(after.heads).toEqual([removeA.id, removeB.id].sort());
  expect(after.devices.map(({ status }) => status)).toEqual(["suspended", "suspended", "active"]);
  for (let round = 0; round < 8; round++) {
    expect(await deriveDeviceSet(a.key, shuffle(subset))).toEqual(before);
    expect(await deriveDeviceSet(a.key, shuffle(full))).toEqual(after);
  }
});

it("keeps the active set when a removed signer races its removal across seeded ids", async () => {
  const base = [op("g"), op("b"), op("remove_b")];
  const removal = id("remove_b");
  const active = (set: Awaited<ReturnType<typeof deriveDeviceSet>>) =>
    set.devices.filter(({ status }) => status === "active").map(({ key }) => key);
  const expected = active(await deriveDeviceSet(peer("a"), base));
  const b = signer("b");
  const d = signer("d");
  let seed = 0x4ea3;
  let lower = 0;
  for (let i = 0; i < 24; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const add = await createAddKey(peer("a"), b, d, [id("b")], UnixMillisSchema.parse(seed));
    if (add.id < removal) lower++;
    const result = await deriveDeviceSet(peer("a"), [add, ...base]);
    expect(active(result)).toEqual(expected);
    expect(result.degraded).toEqual([add.id]);
    expect(result.devices.find(({ key }) => key === d.key)?.status).toBe("suspended");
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
    const base = await deriveDeviceSet(a.key, ops);
    const effective = base.devices.filter(({ status }) => status === "removed");
    for (const removal of effective) {
      const removed = added.find(({ key }) => key === removal.key)!;
      const deps = [...new Set([pick(ops).id, pick(ops).id])];
      const extra = pool[5];
      const unseen = [await createAddKey(a.key, removed, extra, deps, UnixMillisSchema.parse(next()))];
      unseen.push(await createAddKey(a.key, extra, pool[6], [unseen[0].id], UnixMillisSchema.parse(next())));
      unseen.push(await createRemoveKey(a.key, removed, pick(added).key, deps, UnixMillisSchema.parse(next())));
      const result = await deriveDeviceSet(a.key, [...ops, ...unseen]);
      expect(active(base)).toEqual(expect.arrayContaining(active(result)));
      expect(active(result)).not.toContain(extra.key);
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
