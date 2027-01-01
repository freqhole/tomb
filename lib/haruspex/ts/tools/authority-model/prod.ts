// runs the authority checker against production replay. not part of the package.
// ops are built with real statement bytes and real content-hash ids; signatures are not checked (a stub verifier),
// since the properties are about authority, not crypto. run through esbuild: see the npm script line in the docs.

import type { Signature } from "../../src/identity/signing.js";
import { ed25519Signer } from "../../src/identity/ed25519.js";
import type { UnixMillis } from "../../src/social/core/primitives.js";
import { DeviceRulesTooNew, deriveDeviceSet } from "../../src/devices/replay/index.js";
import type { DeviceOp, DeviceOpStatement } from "../../src/devices/ops.js";
import { createAddKey, createGenesis, deviceOpId, deviceOpStatementBytes } from "../../src/devices/statement.js";
import {
  emptyTally, enumerate, KEYS, PROPERTIES, report, type Deriver, type Property, type Result,
} from "./check.ts";
import type { Op, Status } from "./model.ts";

const keys = Array.from({ length: KEYS }, (_, i) => ed25519Signer(new Uint8Array(32).fill(i + 1)).key);
const stub: Signature = { suite: "ed25519-v1", value: "AA" } as Signature;
const KIND = { genesis: "genesis", add: "add_key", remove: "remove_key", restore: "restore_key", retire: "identity_retired" } as const;

/** abstract ops become real ops; `salt` shifts the clock field so every id changes. */
export const productionDeriver: Deriver = async (ops, salt) => {
  const abstract = new Map(ops.map((op) => [op.id, op]));
  const built = new Map<string, DeviceOp>();
  const memo = new Map<string, DeviceOp>();
  const build = (op: Op): DeviceOp => {
    const have = built.get(op.id);
    if (have) return have;
    const deps = op.deps.map((id) => build(abstract.get(id)!).id);
    const statement: DeviceOpStatement = {
      identity: keys[0], kind: KIND[op.kind], key: keys[op.key], by: keys[op.by], deps,
      at: (op.kind === "genesis" ? 0 : salt * 1000 + (Number(op.id.slice(1)) || 90)) as UnixMillis,
      ...(op.rules === undefined ? {} : { rules: op.rules }),
    };
    const id = deviceOpId(deviceOpStatementBytes(statement));
    const real = memo.get(id) ?? { id, statement, signature: stub, ...(op.kind === "add" ? { accepted: stub } : {}) };
    memo.set(id, real);
    built.set(op.id, real);
    return real;
  };
  const history = ops.map(build);
  try {
    const set = await deriveDeviceSet(keys[0], history, async () => true);
    const status: Status[] = keys.map((key) => (set.devices.find((d) => d.key === key)?.status ?? "absent"));
    return { status, frozen: false, rules: set.rules, retired: set.retired } satisfies Result;
  } catch (error) {
    if (error instanceof DeviceRulesTooNew) return { status: [], frozen: true, rules: 1, retired: false };
    throw error;
  }
};

const arg = (name: string, fallback: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;

if (process.argv.includes("--benchmark")) {
  const root = ed25519Signer(new Uint8Array(32).fill(255));
  const history = [await createGenesis(root)];
  for (let i = 1; i < 1000; i++) {
    const seed = new Uint8Array(32);
    new DataView(seed.buffer).setUint32(0, i);
    const device = ed25519Signer(seed);
    history.push(await createAddKey(root.key, root, device, [history.at(-1)!.id], i as UnixMillis));
  }
  for (const [label, verify] of [["replay after proof verification", () => true], ["including signature verification", undefined]] as const) {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const set = await deriveDeviceSet(root.key, history, verify);
      times.push(Math.round(performance.now() - start));
      if (set.devices.length !== 1000 || set.rejected.length) throw new Error("benchmark did not derive all 1,000 devices");
    }
    console.log(`${label}, 1,000 ops: ${times.join(", ")} ms`);
  }
  process.exit(0);
}

const only = new Set<Property>(arg("only", PROPERTIES.join(",")).split(",") as Property[]);
const requested = new Set(only);
const [index, count] = arg("shard", "0/1").split("/").map(Number);

// sizes are visited smallest first, so the first failure of each property is a minimal counterexample; once a
// property fails it is dropped from later sizes (its count is then only a lower bound).
const start = performance.now();
const tally = emptyTally();
for (let size = 1; size <= Number(arg("max", "4")); size++) {
  await enumerate(productionDeriver, { maxOps: size, exact: size, only }, tally, count > 1 ? { index, count } : undefined);
  for (const property of tally.failures.keys()) only.delete(property);
}
console.log(report(tally, (performance.now() - start) / 1000,
  `current production replay, exhaustive up to ${arg("max", "4")} ops, shard ${index}/${count}`, requested));
if (tally.failures.size) process.exitCode = 1;
