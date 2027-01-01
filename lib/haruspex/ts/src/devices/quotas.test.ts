import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { ed25519Signer } from "../identity/ed25519.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { createIndexedDbDeviceOpStore } from "./idb.js";
import { createMemoryDeviceOpStore } from "./memory.js";
import type { DeviceLimits, DeviceOp, DeviceQuota } from "./ops.js";
import { MAX_DEVICE_HISTORY } from "./replay/index.js";
import { createAddKey, createGenesis, createRemoveKey } from "./statement.js";
import { DEFAULT_DEVICE_LIMITS } from "./store.js";

const fixtures = JSON.parse(readFileSync(new URL("../../../rust/fixtures/devices/quotas.json", import.meta.url), "utf8")) as {
  name: string;
  limits?: DeviceLimits;
  steps: {
    kind: "genesis" | "add" | "remove"; by: number; key: number; deps?: number[];
    repeat?: number; varyKey?: boolean; again?: number; accepted: number; refused?: DeviceQuota; invalid?: boolean;
  }[];
}[];

const signers = Array.from({ length: 21 }, (_, i) => ed25519Signer(new Uint8Array(32).fill(i + 1)));
const root = signers[0].key;

it.each(fixtures)("$name in both device stores", async ({ name, limits, steps }) => {
  const built: DeviceOp[] = [];
  const stores = [createMemoryDeviceOpStore(), createIndexedDbDeviceOpStore(`quotas-${name}`)];
  const accepted = new Set<string>();
  for (const step of steps) {
    const batch: DeviceOp[] = [];
    for (let i = 0; i < (step.repeat ?? 1); i++) {
      if (step.again !== undefined) {
        batch.push(built[step.again]);
        continue;
      }
      const by = signers[step.by];
      const target = signers[step.key + (step.varyKey ? i : 0)];
      const deps = (step.deps ?? []).map((index) => built[index].id);
      const at = UnixMillisSchema.parse(built.length);
      let op = await (step.kind === "genesis" ? createGenesis(by) : step.kind === "add" ?
        createAddKey(root, by, target, deps, at) : createRemoveKey(root, by, target.key, deps, at));
      if (step.invalid) op = { ...op, signature: { ...op.signature, value: "AA" } };
      batch.push(op);
      built.push(op);
    }
    batch.slice(0, step.accepted).forEach(({ id }) => accepted.add(id));
    for (const store of stores) {
      const result = await store.add(root, batch, limits);
      expect(result.accepted.map(({ id }) => id)).toEqual(batch.slice(0, step.accepted).map(({ id }) => id));
      expect(result.invalid).toEqual(step.invalid ? batch.map(({ id }) => id) : []);
      expect(result.refused).toEqual(step.refused ? batch.slice(step.accepted).map(({ id }) =>
        ({ id, reason: "device_ops_over_quota", limit: step.refused })) : []);
      expect(new Set((await store.list(root)).map(({ id }) => id))).toEqual(accepted);
    }
  }
});

it("store admission is atomic across IndexedDB adapters and cannot exceed the derive ceiling", async () => {
  const db = "simultaneous-device-admission";
  const a = createIndexedDbDeviceOpStore(db);
  const b = createIndexedDbDeviceOpStore(db);
  const genesis = await createGenesis(signers[0]);
  await a.put(root, [genesis]);
  const limits = { ...DEFAULT_DEVICE_LIMITS, opsPerIdentity: 2 };
  const ops = await Promise.all([1, 2].map((i) => createAddKey(root, signers[0], signers[i], [genesis.id], UnixMillisSchema.parse(i))));
  const both = await Promise.all([a.add(root, [ops[0]], limits), b.add(root, [ops[1]], limits)]);
  expect(both.flatMap(({ refused }) => refused.map(({ limit }) => limit))).toEqual(["opsPerIdentity"]);
  expect(await a.list(root)).toHaveLength(2);
  await expect(b.add(root, ops, { ...limits, opsPerIdentity: MAX_DEVICE_HISTORY })).rejects.toThrow("invalid device limits");
});
