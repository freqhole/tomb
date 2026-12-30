import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";

import type { DeviceOp, DeviceOpStatement, IdentityRef } from "../devices/ops.js";
import { DEVICE_RULES, DeviceRulesTooNew, deriveDeviceSet } from "../devices/replay/index.js";
import { DeviceOpWireSchema } from "../devices/schema.js";
import {
  createAddKey, createGenesis, createIdentityRetired, createRemoveKey, deviceOpId, deviceOpStatementBytes,
} from "../devices/statement.js";
import { HARUSPEX_FEATURES, IDENTITY_SUCCESSION_FEATURE } from "../protocol/features.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
import { ed25519Signer } from "./ed25519.js";
import { parsePeerKey } from "./foundation/index.js";
import type { Signature } from "./signing.js";
import {
  IDENTITY_SUCCESSION_ENABLED, SUCCESSION_DOMAIN, successionStatementBytes, verifySuccession,
  type SuccessionEnvelope, type SuccessionEvidence,
} from "./succession.js";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/${path}.json`, import.meta.url), "utf8"));
const devices = read("devices/ops") as {
  keys: Record<string, { seedByte: number; key: IdentityRef }>;
  ops: Record<string, { statement: DeviceOpStatement; id: string; signature: string; accepted?: string }>;
};
const fixture = read("identity/succession-v1") as {
  nonce: string; not_after: number; canonical: string; terminal_child: string;
  proofs: Record<string, [string, string[], string[], string, string, string?, string?]>;
  vectors: {
    n: number; proof: string; expected: string; source?: string[]; target?: string[]; patch?: Record<string, unknown>;
    swap_target?: string; signature?: Signature; evidence?: SuccessionEvidence; honored?: boolean; now?: number;
  }[];
};
const peer = (name: string) => devices.keys[name].key;
const signer = (name: string) => ed25519Signer(new Uint8Array(32).fill(devices.keys[name.replace(/^unknown:/, "")].seedByte));
const ops = new Map<string, DeviceOp>();
const proofs = new Map<string, SuccessionEnvelope>();
const id = (name: string) => name.startsWith("in:")
  ? fixture.proofs[name.slice(3)][6]! : ops.get(name)?.id ?? devices.ops[name].id;
const sig = (value: string): Signature => ({ suite: "ed25519-v1", value });

function getOp(name: string): DeviceOp {
  const made = ops.get(name);
  if (made) return made;
  const { id, signature, accepted, statement } = devices.ops[name];
  return {
    id, signature: sig(signature), ...(accepted === undefined ? {} : { accepted: sig(accepted) }),
    statement: { ...statement, by: peer(statement.by), key: peer(statement.key), identity: peer(statement.identity),
      deps: statement.deps.map(dep => devices.ops[dep].id) },
  };
}

beforeAll(async () => {
  for (const key of ["d", "e"]) ops.set(`g${key}`, await createGenesis(signer(key)));
  const wireKey = (name: string) => {
    if (!name.startsWith("unknown:")) return peer(name);
    const parsed = parsePeerKey(peer(name.slice(8)).replace("ed25519-v1", "unknown-v1"));
    if (!parsed.ok) throw new Error("invalid fixture key");
    return parsed.peer_key;
  };
  for (const [name, [source, frontier, signers, target, expectedId, out, inbound]] of Object.entries(fixture.proofs)) {
    const statement = {
      domain: SUCCESSION_DOMAIN, v: 1, source: peer(source), source_frontier: frontier.map(id),
      source_signers: signers.map(wireKey), target: peer(target),
      target_frontier: [id(target === "a" ? "g" : `g${target}`)], target_device: peer(target),
      nonce: fixture.nonce, not_after: fixture.not_after,
    } as const;
    const bytes = successionStatementBytes(statement)!;
    expect(deviceOpId(bytes), name).toBe(expectedId);
    proofs.set(name, { statement, source_sigs: await Promise.all(signers.map(name => signer(name).sign(bytes))),
      target_sig: await signer(target).sign(bytes), evidence: [] });
    for (const [prefix, expected] of [["out", out], ["in", inbound]] as const) {
      if (expected === undefined) continue;
      const outgoing = prefix === "out";
      const by = outgoing ? signers[0] : target;
      const anchor = {
        kind: outgoing ? "succeeded_by" : "absorbs", identity: outgoing ? statement.source : statement.target,
        key: statement.source, by: peer(by), deps: outgoing ? statement.source_frontier : statement.target_frontier,
        at: UnixMillisSchema.parse(1), succession: expectedId, ...(outgoing ? { target: statement.target, rules: 2 } : {}),
      };
      const anchorBytes = deviceOpStatementBytes(anchor);
      const op = { id: deviceOpId(anchorBytes), statement: anchor, signature: await signer(by).sign(anchorBytes) };
      expect(op.id, `${prefix}:${name}`).toBe(expected);
      expect(DeviceOpWireSchema.parse(op)).toEqual(op);
      ops.set(`${prefix}:${name}`, op);
    }
  }
  const key = peer("a");
  const statement = {
    identity: key, key, by: key, kind: "future_child", at: UnixMillisSchema.parse(2), deps: [id("out:single")],
  };
  const bytes = deviceOpStatementBytes(statement);
  const child = { id: deviceOpId(bytes), statement, signature: await signer("a").sign(bytes) };
  expect(child.id).toBe(fixture.terminal_child);
  ops.set("terminal_child", child);
  const e = signer("e");
  const b = signer("b");
  const deps = [id("in:single")];
  const at = UnixMillisSchema.parse(2);
  ops.set("retire_target", await createIdentityRetired(e.key, e, deps, at));
  const add = await createAddKey(e.key, e, b, deps, at);
  ops.set("rotate_add", add);
  ops.set("rotate_remove", await createRemoveKey(e.key, b, e.key, [add.id], UnixMillisSchema.parse(3)));
});

it.each(fixture.vectors)("vector $n: $proof → $expected", async row => {
  const base = proofs.get(row.proof)!;
  if (row.expected === "canonical") {
    expect(new TextDecoder().decode(successionStatementBytes(base.statement))).toBe(fixture.canonical);
    return;
  }
  const source = (row.source ?? []).map(getOp);
  const target = (row.target ?? []).map(getOp);
  if (row.expected === "device_rules_too_new") {
    expect(DEVICE_RULES).toBe(1);
    expect(IDENTITY_SUCCESSION_ENABLED).toBe(false);
    expect(HARUSPEX_FEATURES).not.toHaveProperty(IDENTITY_SUCCESSION_FEATURE);
    await expect(deriveDeviceSet(base.statement.source, source)).rejects.toMatchObject({
      name: DeviceRulesTooNew.name, identity: base.statement.source, rules: 2,
    });
    const baseline = await deriveDeviceSet(base.statement.target, target.slice(0, 1));
    const ignored = await deriveDeviceSet(base.statement.target, target);
    expect(ignored).toMatchObject({ devices: baseline.devices, retired: false, degraded: [], rejected: [] });
    return;
  }
  const envelope = {
    ...base,
    statement: { ...base.statement, ...row.patch, ...(row.swap_target ? { target: peer(row.swap_target) } : {}) },
    source_sigs: row.signature ? [base.source_sigs[0], row.signature] : base.source_sigs,
    evidence: row.evidence ? [row.evidence] : [],
  };
  if (row.now !== undefined) expect(row.now).toBeGreaterThan(base.statement.not_after);
  expect(await verifySuccession(fixture.proofs[row.proof][4], envelope, source, target, row.honored)).toBe(row.expected);
  if (row.evidence) expect(envelope.evidence).toEqual([row.evidence]);
});
