import { readFileSync } from "node:fs";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../identity/ed25519.js";
import type { Signer, VerifySignature } from "../identity/signing.js";
import { verifySignature } from "../identity/verify-signature.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { createMemoryDeviceOpStore } from "./memory.js";
import type { DeviceOp, DeviceOpKind, DeviceOpStatement, DeviceSet, IdentityRef } from "./ops.js";
import { recoveryStatus, refusalReply, type RecoveryStatus } from "./recovery.js";
import { decide, steps, type Decision } from "./replay/backup.js";
import { deriveDeviceSet } from "./replay/index.js";
import { saw, type Event } from "./replay/view.js";
import {
  ACCEPTING_KINDS, createAddBackupKey, createAddKey, createGenesis, createIdentityRetired, createRecoverKey, createRemoveKey,
  createRestoreKey, deviceOpId, deviceOpStatementBytes,
} from "./statement.js";

interface Recipe {
  kind: DeviceOpKind; key: string; by: string; deps: string[]; at: number; id: string; accepted?: false; rules?: number;
}
interface Expected {
  devices: Record<string, string>; backup: Record<string, string>; retired: boolean;
  rejected: Record<string, string>; degraded: string[];
}
const fixture = JSON.parse(readFileSync(new URL("../../../rust/fixtures/devices/backup.json", import.meta.url), "utf8")) as {
  keys: Record<string, number>; ops: Record<string, Recipe>; cases: { name: string; ops: string[]; expected: Expected }[];
  after_restore: {
    name: string; held: string[]; carried: string[]; current: string; agreed: boolean | null;
    reply: string[]; recovery: RecoveryStatus | null;
  }[];
};
const signer = (name: string) => ed25519Signer(new Uint8Array(32).fill(fixture.keys[name]));
const cases = fixture.cases.map((item, index) => ({ ...item, index }));
const peer = (name: string) => signer(name).key;
const identity = peer("a");
const at = (value: number) => UnixMillisSchema.parse(value);
const verified = new Map<string, Promise<boolean>>();
/** memoized so the many arrival orders don't re-verify the same signatures. */
const verify: VerifySignature = (key, message, signature) => {
  const memo = `${key} ${bytesToHex(message)} ${signature.value}`;
  if (!verified.has(memo)) verified.set(memo, Promise.resolve(verifySignature(key, message, signature)));
  return verified.get(memo)!;
};

const built = new Map<string, DeviceOp>();
async function build(name: string): Promise<DeviceOp> {
  const cached = built.get(name);
  if (cached) return cached;
  const { kind, key, by, deps, accepted, rules, at: time } = fixture.ops[name];
  const statement = {
    identity, kind, key: peer(key), by: peer(by), deps: deps.map((dep) => fixture.ops[dep].id).sort(), at: at(time),
    ...(rules === undefined ? {} : { rules }),
  } as DeviceOpStatement;
  const bytes = deviceOpStatementBytes(statement);
  const op: DeviceOp = {
    id: deviceOpId(bytes), statement, signature: await signer(by).sign(bytes),
    ...(ACCEPTING_KINDS.includes(kind) && accepted !== false ? { accepted: await signer(key).sign(bytes) } : {}),
  };
  built.set(name, op);
  return op;
}

const nameOfKey = new Map(Object.keys(fixture.keys).map((name) => [peer(name), name]));
const nameOfOp = new Map(Object.entries(fixture.ops).map(([name, { id }]) => [id, name]));
function summarize(set: DeviceSet, skip: ReadonlySet<string> = new Set()): Expected {
  return {
    devices: Object.fromEntries(set.devices.map(({ key, status, reason }) => [nameOfKey.get(key), reason ? `${status}/${reason}` : status])),
    backup: Object.fromEntries((set.backup ?? []).map(({ key, status, recovered }) => [
      nameOfKey.get(key), recovered ? `used:${nameOfKey.get(recovered)}` : status,
    ])),
    retired: set.retired,
    rejected: Object.fromEntries(set.rejected.filter(({ id }) => !skip.has(id)).map(({ id, reason }) => [nameOfOp.get(id), reason])),
    degraded: set.degraded.map((id) => nameOfOp.get(id)!).sort(),
  };
}
const expectedWithout = (expected: Expected, skip: ReadonlySet<string>): Expected => ({
  ...expected, degraded: [...expected.degraded].sort(),
  rejected: Object.fromEntries(Object.entries(expected.rejected).filter(([name]) => !skip.has(fixture.ops[name].id))),
});

function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) {
    yield [...items];
    return;
  }
  for (let i = 0; i < items.length; i++) {
    for (const rest of permutations([...items.slice(0, i), ...items.slice(i + 1)])) yield [items[i], ...rest];
  }
}
function orders<T>(items: readonly T[], seed: number): T[][] {
  if (items.length <= 5) return [...permutations(items)];
  let state = seed;
  const random = () => (state = (state * 1103515245 + 12345) >>> 0) / 2 ** 32;
  const result = [[...items], [...items].reverse()];
  for (let trial = 0; trial < 60; trial++) {
    const shuffled = [...items];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    result.push(shuffled);
  }
  return result;
}

describe("backup key replay vectors", () => {
  it.each(Object.keys(fixture.ops))("reproduces the pinned id of %s", async (name) => {
    expect((await build(name)).id).toBe(fixture.ops[name].id);
  });

  it("builds the arm and the recovery with the creators", async () => {
    const add = await build("add_b");
    const arm = await createAddBackupKey(identity, signer("a"), signer("k"), [add.id], at(fixture.ops.arm_k.at));
    expect(arm.id).toBe(fixture.ops.arm_k.id);
    const recover = await createRecoverKey(identity, signer("k"), signer("p"), [arm.id], at(fixture.ops.rp.at));
    expect(recover.id).toBe(fixture.ops.rp.id);
    expect((await deriveDeviceSet(identity, [await createGenesis(signer("a")), add, arm, recover])).backup)
      .toEqual([{ key: peer("k"), status: "used", addedBy: identity, addedAt: at(3), recovered: peer("p") }]);
  });

  it.each(cases)("$name", async ({ ops, expected, index }) => {
    const all = await Promise.all(ops.map(build));
    for (const order of orders(all, 0x5eed + index)) {
      const set = await deriveDeviceSet(identity, order, verify);
      expect(summarize(set)).toEqual(expectedWithout(expected, new Set()));
      if (!set.retired) expect(set.devices.some(({ status }) => status === "active")).toBe(true);
    }
  }, 60_000);

  it.each(cases)("$name, one op at a time into a store", async ({ ops, expected, index }) => {
    const all = await Promise.all(ops.map(build));
    for (const order of orders(all, 0xfeed + index).slice(0, 12)) {
      const store = createMemoryDeviceOpStore();
      const invalid = new Set<string>();
      for (const op of order) for (const id of (await store.add(identity, [op], undefined, verify)).invalid) invalid.add(id);
      expect(summarize(await deriveDeviceSet(identity, await store.list(identity), verify), invalid))
        .toEqual(expectedWithout(expected, invalid));
    }
  }, 60_000);
});

describe("after a restore", () => {
  it.each(fixture.after_restore)("$name", async ({ held, carried, current, agreed, reply, recovery }) => {
    const carriedOps = await Promise.all(carried.map(build));
    const answer = await refusalReply(identity, await Promise.all(held.map(build)), carriedOps, verify);
    expect(answer.map(({ id }) => nameOfOp.get(id))).toEqual(reply);
    const restored = [...carriedOps, ...answer];
    expect(recoveryStatus(await deriveDeviceSet(identity, restored, verify), restored, peer(current), agreed) ?? null).toBe(recovery);
  });
});

describe("backup key replay cost", () => {
  /** the fastest of seven interleaved runs each, so a busy machine doesn't decide the ratio. */
  async function time(...histories: (readonly DeviceOp[])[]): Promise<number[]> {
    const best = histories.map(() => Infinity);
    for (let round = 0; round < 8; round++) {
      for (const [at, ops] of histories.entries()) {
        const start = performance.now();
        await deriveDeviceSet(identity, ops, verify);
        if (round) best[at] = Math.min(best[at], performance.now() - start);
      }
    }
    return best;
  }

  const seeded = (tag: number, i: number) => ed25519Signer(Uint8Array.from({ length: 32 }, (_, j) => [tag, i & 255, i >> 8][j] ?? 9));

  it("keeps a long chain of recoveries within twice the cost of ordinary adds", async () => {
    const genesis = await createGenesis(signer("a"));
    const plain: DeviceOp[] = [genesis];
    const chained: DeviceOp[] = [genesis];
    let plainSigner = signer("a");
    let chainSigner = signer("a");
    for (let i = 0; plain.length < 1000; i++) {
      const fresh = seeded(1, i);
      const next = await createAddKey(identity, plainSigner, fresh, [plain.at(-1)!.id], at(i + 1));
      plain.push(next, await createRemoveKey(identity, fresh, plainSigner.key, [next.id], at(i + 1)));
      plainSigner = fresh;
    }
    for (let i = 0; chained.length < 1000; i++) {
      const backup = seeded(2, i);
      const fresh = seeded(3, i);
      const arm = await createAddBackupKey(identity, chainSigner, backup, [chained.at(-1)!.id], at(i + 1));
      chained.push(arm, await createRecoverKey(identity, backup, fresh, [arm.id], at(i + 1)));
      chainSigner = fresh;
    }
    const spread: DeviceOp[] = [genesis];
    for (let i = 0; spread.length < 1000; i++) {
      const arm = await createAddBackupKey(identity, signer("a"), seeded(4, i), [genesis.id], at(i + 1));
      spread.push(arm, await createRecoverKey(identity, seeded(4, i), seeded(5, i), [arm.id], at(i + 1)));
    }
    expect((await deriveDeviceSet(identity, plain, verify)).rejected).toEqual([]);
    for (const [name, ops] of [["chained", chained], ["concurrent", spread]] as const) {
      const set = await deriveDeviceSet(identity, ops, verify);
      expect(set.rejected).toEqual([]);
      expect(set.backup).toHaveLength(ops.length >> 1);
      const [cost, plainTime] = await time(ops, plain);
      console.log(`${name} backup replay ${cost.toFixed(0)}ms vs ordinary ${plainTime.toFixed(0)}ms, ratio ${(cost / plainTime).toFixed(2)}`);
      expect(cost / plainTime).toBeLessThan(2);
    }
  }, 600_000);
});

/** a random history of valid ops, built one op at a time and kept only when replay accepts it. */
async function history(seed: number, size: number): Promise<DeviceOp[]> {
  let state = seed;
  const random = (n: number) => Math.floor(((state = (state * 1103515245 + 12345) >>> 0) / 2 ** 32) * n);
  const pick = <T>(items: readonly T[]) => items[random(items.length)];
  const seeded = (tag: number, i: number): Signer => ed25519Signer(Uint8Array.from({ length: 32 }, (_, j) => [tag, i, seed][j] ?? 3));
  const root = seeded(1, 0);
  const devices = [root];
  const backups: Signer[] = [];
  const ops = [await createGenesis(root)];
  for (let tries = 0; ops.length < size && tries < size * 8; tries++) {
    const deps = [...new Set([pick(ops).id, pick(ops).id])];
    const when = at(tries + 1);
    const by = pick(devices);
    const roll = random(11);
    const next = roll < 3 ? seeded(2, tries) : roll < 5 ? seeded(3, tries) : seeded(4, tries);
    const op = roll < 3 ? await createAddKey(root.key, by, next, deps, when)
      : roll < 5 ? await createAddBackupKey(root.key, by, next, deps, when)
      : roll < 8 && backups.length ? await createRecoverKey(root.key, pick(backups), next, deps, when)
      : roll < 10 ? await createRemoveKey(root.key, by, pick([...devices, ...backups]).key, deps, when)
      : random(4) ? await createRestoreKey(root.key, by, pick(devices).key, deps, when)
      : await createIdentityRetired(root.key, by, deps, when);
    if ((await deriveDeviceSet(root.key, [...ops, op], verify)).rejected.some(({ id }) => id === op.id)) continue;
    ops.push(op);
    if (op.statement.kind === "add_backup_key") backups.push(next);
    else if (op.statement.kind === "add_key" || op.statement.kind === "recover_key") devices.push(next);
  }
  return ops;
}

/** replay events for valid ops in causal order. */
function events(ops: readonly DeviceOp[]): Event[] {
  const words = Math.ceil(ops.length / 32);
  const made = new Map<string, Event>();
  const pending = [...ops];
  while (pending.length) {
    const index = pending.findIndex(({ statement }) => statement.deps.every((dep) => made.has(dep)));
    const [{ id, statement }] = pending.splice(index, 1);
    const past = new Uint32Array(words);
    for (const dep of statement.deps) {
      const parent = made.get(dep)!;
      past[parent.index >>> 5] |= 1 << (parent.index & 31);
      for (let word = 0; word < words; word++) past[word] |= parent.past[word];
    }
    made.set(id, { id, index: made.size, statement, past });
  }
  return [...made.values()];
}

const sortedIds = (items: Iterable<Event>) => [...items].map(({ id }) => id).sort();

/** every causal past, and the whole set, decided afresh and again from every op's closed past. */
function expectReuseToMatch(root: IdentityRef, all: readonly Event[]) {
  const summary = ({ statuses, standing, counted, entries, dead }: Decision) =>
    ({ statuses, standing: sortedIds(standing), counted: sortedIds(counted), entries, dead });
  const closedPast = (event: Event) => [...all.filter(({ index }) => saw(event.past, index)), event];
  for (const members of [...all.map(closedPast), all]) {
    const fresh = summary(decide(root, members));
    for (const event of all) expect(summary(decide(root, members, undefined, steps(root, closedPast(event))))).toEqual(fresh);
  }
}

describe("backup key decisions along the replay order", () => {
  it.each(cases)("reuse matches a fresh decision: $name", async ({ ops }) => {
    const valid = await Promise.all(ops.map(build));
    const { rejected } = await deriveDeviceSet(identity, valid, verify);
    expectReuseToMatch(identity, events(valid.filter(({ id }) => !rejected.some((item) => item.id === id))));
  });

  it.each([1, 2, 3, 4, 5, 6])("reuse matches a fresh decision in random history %i", async (seed) => {
    const ops = await history(seed, 32);
    expect(new Set(ops.map(({ statement }) => statement.kind))).toContain("recover_key");
    expectReuseToMatch(ops[0].statement.key, events(ops));
  }, 120_000);
});
