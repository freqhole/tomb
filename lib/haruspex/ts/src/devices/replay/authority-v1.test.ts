import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import { memoizeVerify } from "../../identity/memoize-verify.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import type { DeviceOp, DeviceOpStatement, DeviceSet, OpRejection } from "../ops.js";
import { deviceOpId, deviceOpStatementBytes } from "../statement.js";
import { deriveDeviceSet, DeviceHistoryTooLong, DeviceRulesTooNew, MAX_DEVICE_HISTORY } from "./index.js";

const kinds = { genesis: "genesis", add: "add_key", remove: "remove_key", restore: "restore_key" } as const;
const signers = Array.from({ length: 4 }, (_, i) => ed25519Signer(new Uint8Array(32).fill(i + 1)));
const root = signers[0].key;

interface AbstractOp {
  index: number;
  kind: keyof typeof kinds;
  by: number;
  key: number;
  deps: number[];
  rules?: number;
}

async function signedHistory(steps: readonly AbstractOp[], salt: number) {
  const ops: DeviceOp[] = [];
  for (const { index, kind, by, key, deps, rules } of steps) {
    const statement: DeviceOpStatement = {
      identity: kind === "genesis" ? signers[key].key : root,
      kind: kinds[kind], key: signers[key].key, by: signers[by].key, deps: deps.map((i) => ops[i].id),
      at: UnixMillisSchema.parse(salt + index), ...(rules === undefined ? {} : { rules }),
    };
    const bytes = deviceOpStatementBytes(statement);
    ops.push({ id: deviceOpId(bytes), statement, signature: await signers[by].sign(bytes),
      ...(kind === "add" ? { accepted: await signers[key].sign(bytes) } : {}) });
  }
  return ops;
}

function abstract(set: DeviceSet, ops: readonly DeviceOp[]) {
  const index = (id: string) => ops.findIndex((op) => op.id === id);
  return {
    statuses: signers.map(({ key }) => set.devices.find((device) => device.key === key)?.status ?? "absent"),
    heads: set.heads.map(index).sort((a, b) => a - b),
    degraded: set.degraded.map(index).sort((a, b) => a - b),
    rejected: set.rejected.map(({ id, reason }) => [index(id), reason] as const).sort(([a], [b]) => a - b),
  };
}

const cases = JSON.parse(readFileSync(new URL("../../../../rust/fixtures/devices/authority-v1.json", import.meta.url), "utf8")) as {
  name: string;
  ops: AbstractOp[];
  p5?: { stolen: number; known: number[] };
  p6?: string[];
  expected: { frozen: true } | {
    statuses: string[];
    heads: number[];
    degraded: number[];
    rejected: [number, OpRejection][];
  };
}[];

it.each(cases)("$name matches the model under changed delivery and ids", async ({ ops, expected, p5, p6 }) => {
  const initial = await signedHistory(ops, 0);
  const renamed = await signedHistory(ops, 913);
  const changed = [...renamed.slice(1).reverse(), renamed[0], renamed[0]];
  expect(renamed.every((op, i) => op.id !== initial[i].id)).toBe(true);
  for (const [input, indexes] of [[initial, initial], [[...initial].reverse(), initial], [changed, renamed]]) {
    const replay = deriveDeviceSet(root, input);
    if ("frozen" in expected) await expect(replay).rejects.toBeInstanceOf(DeviceRulesTooNew);
    else {
      const actual = abstract(await replay, indexes);
      expect(actual).toEqual(expected);
      if (p5) {
        const known = new Set(p5.known);
        expect(ops.some(({ index }) => !known.has(index))).toBe(true);
        expect(ops.filter(({ index }) => known.has(index)).every(({ deps }) => deps.every((i) => known.has(i)))).toBe(true);
        const baseline = abstract(await deriveDeviceSet(root, indexes.filter((_, i) => known.has(i))), indexes);
        expect(baseline.statuses[p5.stolen]).toBe("removed");
        expect(actual.statuses[p5.stolen]).not.toBe("active");
        expect(actual.statuses.every((status, i) => status !== "active" || baseline.statuses[i] === "active")).toBe(true);
      }
      if (p6) {
        expect(actual.rejected).toEqual([]);
        expect(actual.degraded).toEqual([]);
        expect(actual.statuses).toEqual(p6);
      }
    }
  }
});

it("fails closed above the distinct history ceiling before verifying proofs", async () => {
  const [genesis] = await signedHistory([{ index: 0, kind: "genesis", by: 0, key: 0, deps: [] }], 0);
  const oversized = Array.from({ length: MAX_DEVICE_HISTORY + 1 }, (_, index) => ({ ...genesis, id: String(index) }));
  await expect(deriveDeviceSet(root, oversized, () => { throw new Error("unexpected verification"); }))
    .rejects.toMatchObject(new DeviceHistoryTooLong(root));
  expect((await deriveDeviceSet(root, Array(MAX_DEVICE_HISTORY + 1).fill(genesis))).devices[0]?.status).toBe("active");
});

it("replays 1,000 previously verified operations in under 500 ms", { timeout: 30_000 }, async () => {
  const ops = await signedHistory(Array.from({ length: 1000 }, (_, index) =>
    ({ index, kind: "genesis" as const, by: 0, key: 0, deps: [] })), 0);
  const verify = memoizeVerify(verifySignature);
  const first = await deriveDeviceSet(root, ops, verify);
  const start = performance.now();
  const second = await deriveDeviceSet(root, ops, verify);
  const elapsed = performance.now() - start;
  expect(second).toEqual(first);
  expect(elapsed).toBeLessThan(500);
});
