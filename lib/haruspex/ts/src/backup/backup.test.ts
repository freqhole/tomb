import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { base64url, fromBase64url } from "../identity/foundation/base64url.js";
import { hexDecode } from "../identity/foundation/hex.js";
import { canonicalJson } from "../record/canonical.js";
import {
  addSlot, BackupError, build, DatasetRegistry, DEFAULT_SIZE_POLICY, generateRecoveryCode, importBundle, locator,
  mergeControl, newControlRecord, parseRecoveryCode, putProof, recoveryCodeText, retractProof, seededBackupRng, writePub,
  type BackupTarget, type Unlock,
} from "./index.js";
import { validControl } from "./control.js";
import { relayHeaderAad } from "../relay/id.js";

type Json = Record<string, any>;
const fixture = (name: string): Json =>
  JSON.parse(readFileSync(new URL(`../../../rust/fixtures/backup/${name}.json`, import.meta.url), "utf8"));
const bundles = fixture("bundles");
const mutations = fixture("mutations");
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const unlockOf = (spec: Json): Unlock => spec.kind === "recovery_code"
  ? { kind: "recovery_code", code: parseRecoveryCode(spec.text) }
  : { kind: "passkey", credential_id: spec.credential_id, rp_id: spec.rp_id, prf_output: Uint8Array.from(fromBase64url(spec.prf_output)!) };

function registryOf(testCase: Json): DatasetRegistry {
  const registry = DatasetRegistry.standard();
  for (const spec of testCase.register ?? []) registry.register({ ...spec, validate: () => true });
  return registry;
}

const policyOf = (testCase: Json) => ({
  light: testCase.light ?? false,
  max_bundle_bytes: testCase.max_bundle_bytes ?? DEFAULT_SIZE_POLICY.max_bundle_bytes,
});

/** draws in the order the fixture's `draw_order` states. */
async function buildCase(testCase: Json) {
  const rng = seededBackupRng(hexDecode(testCase.seed)!);
  const key = rng.draw(32);
  const unlocks: Unlock[] = testCase.unlocks.map(unlockOf);
  const slots = [];
  for (const unlock of unlocks) slots.push(await addSlot(unlock, testCase.generation, key, rng));
  const { identity_id, created_at, generation, datasets } = testCase;
  const input = { identity_id, created_at, generation, datasets, key, slots };
  const bundle = decode(await build(input, registryOf(testCase), policyOf(testCase), rng));
  return { bundle, locators: await Promise.all(unlocks.map(locator)) };
}

async function failure(run: () => Promise<unknown>) {
  const error = await run().then(() => undefined, (error: unknown) => error);
  if (!(error instanceof BackupError)) throw error ?? new Error("expected a failure");
  const { failure } = error;
  if (failure.code === "bundle_invalid") return { code: failure.code, reason: failure.reason };
  if (failure.code === "bundle_too_large") return { code: failure.code, dataset: failure.dataset };
  return { code: failure.code };
}

function mutate(bundle: string, steps: Json[]): Uint8Array {
  const value = JSON.parse(bundle);
  for (const step of steps) {
    const path = (step.pointer as string).split("/").slice(1);
    const parent = path.slice(0, -1).reduce((node, key) => node[key], value);
    const last = path.at(-1)!;
    if (step.op === "flip_byte") {
      const bytes = fromBase64url(parent[last])!;
      bytes[step.index] ^= 1;
      parent[last] = base64url(bytes);
    } else {
      parent[last] = step.value;
    }
  }
  return canonicalJson(value);
}

describe("backup", () => {
  it.each(bundles.cases as Json[])("$name builds the recorded bytes and imports with every unlock", async testCase => {
    const { expected } = testCase;
    expect(await buildCase(testCase)).toEqual({ bundle: expected.bundle, locators: expected.locators });
    for (const spec of testCase.unlocks) {
      const bytes = new TextEncoder().encode(expected.bundle);
      const opened = await importBundle(bytes, unlockOf(spec), registryOf(testCase), DEFAULT_SIZE_POLICY);
      expect(opened.datasets).toEqual(expected.datasets ?? testCase.datasets);
      expect(opened.created_at).toBe(testCase.created_at);
    }
  });

  it.each(mutations.import as Json[])("import $name fails with its reason", async testCase => {
    const base = (bundles.cases as Json[]).find(candidate => candidate.name === testCase.base)!;
    const bytes = mutate(base.expected.bundle, testCase.mutation);
    expect(await failure(async () =>
      importBundle(bytes, unlockOf(testCase.unlock), registryOf(base), policyOf(testCase)))).toEqual(testCase.expected);
  });

  it.each(mutations.build as Json[])("build $name fails with its reason", async testCase => {
    expect(await failure(() => buildCase(testCase))).toEqual(testCase.expected);
  });

  it("round-trips and normalises the recovery code text", () => {
    const code = generateRecoveryCode(seededBackupRng(new Uint8Array(32).fill(7)));
    const text = recoveryCodeText(code);
    expect(text).toHaveLength(14 * 4 + 13);
    expect(parseRecoveryCode(text)).toEqual(code);
    const loose = text.replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l").toLowerCase();
    expect(parseRecoveryCode(loose)).toEqual(code);
    const typo = (text[0] === "A" ? "B" : "A") + text.slice(1);
    expect(() => parseRecoveryCode(typo)).toThrow(BackupError);
  });

  it("merges control records and keeps the write key", () => {
    const target = (slot: number): BackupTarget => ({
      slot_id: `00000000-0000-0000-0000-${String(slot).padStart(12, "0")}`, kind: "recovery_code",
      locator: "locator:00", hubs: [],
    });
    const older = { ...newControlRecord(seededBackupRng(new Uint8Array(32).fill(9))), targets: [target(1), target(2)] };
    const newer = { ...older, last_seq: 3, targets: [target(2), target(3)] };
    const merged = mergeControl(older, newer);
    expect(merged.last_seq).toBe(3);
    expect(merged.targets.map(t => t.slot_id.slice(-1))).toEqual(["2", "3", "1"]);
    expect(writePub(merged)).toBe(writePub(older));
    expect(validControl(merged)).toBe(true);
    expect(validControl({ ...merged, unknown: 1 })).toBe(false);
  });

  it("signs the shared write-key proofs with the control record", async () => {
    const proofs = JSON.parse(readFileSync(new URL("../../../rust/fixtures/relay/backup/proofs.json", import.meta.url), "utf8"));
    for (const vector of proofs.cases as Json[]) {
      const record = { ...newControlRecord(seededBackupRng(new Uint8Array(32).fill(9))), write_seed: base64url(hexDecode(vector.seed)!) };
      const proof = vector.op === "put"
        ? await putProof(
          record, vector.relay,
          relayHeaderAad({ suite: vector.suite, kind: vector.kind, target: vector.target, slot: vector.slot }),
          fromBase64url(vector.payload)!, vector.seq, vector.bind,
        )
        : await retractProof(record, vector.relay, vector.target, vector.seq);
      expect(proof, vector.name).toEqual({
        ...(vector.bind === true && { write_pub: vector.writePub }), seq: vector.seq,
        sig: { suite: "ed25519-v1", value: vector.sig },
      });
    }
  });

  it("refuses bad app datasets", () => {
    const registry = DatasetRegistry.standard();
    const spec = { dataset: "music:playlists", owner: "music", max_bytes: 10, light: false, validate: () => true };
    expect(() => registry.register({ ...spec, owner: "video" })).toThrow(/invalid dataset name/);
    registry.register(spec);
    expect(() => registry.register(spec)).toThrow(/already registered/);
  });
});
