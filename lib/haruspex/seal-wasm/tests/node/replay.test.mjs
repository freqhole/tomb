// node: `wasm-pack build --target nodejs --release --out-dir pkg-node`, then `node --test tests/node`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

import { code, replayManagerScenario, replayTranscript, runScenario } from "../shared/checks.mjs";

const { SealDevice, SealManager } = createRequire(import.meta.url)("../../pkg-node/haruspex_seal_wasm.js");

const SCENARIOS = [
  "two-friends", "device-added", "device-removed", "offline-delivery", "duplicate", "suite-downgrade",
  "rotation", "rekey", "tie-break", "resync", "takeover", "expiry",
];

for (const name of SCENARIOS) {
  test(`the manager scenario ${name} replays through call with the recorded effects`, () => {
    const fixture = JSON.parse(readFileSync(new URL(`../../../rust/fixtures/seal/scenario-${name}.json`, import.meta.url)));
    assert.ok(replayManagerScenario(SealManager, fixture) > 10);
  });
}

test("a bad manager input is a typed error, not a throw", () => {
  const manager = new SealManager(JSON.stringify({ me: { seed: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE", identity: "alice" } }));
  const output = JSON.parse(manager.call("send", "{"));
  assert.deepEqual(output.errors.map((error) => error.code), ["malformed_envelope"]);
  assert.throws(() => new SealManager("{}"), /malformed_envelope/);
});

for (const suite of ["mls-1", "mls-pq-1"]) {
  test(`the recorded ${suite} transcript replays with the recorded results`, () => {
    const transcript = JSON.parse(readFileSync(new URL(`../../../rust/fixtures/seal/transcript-${suite}.json`, import.meta.url)));
    assert.ok(replayTranscript(SealDevice, transcript) > 20);
  });
}

test("three devices read and a removed device does not, on every suite", () => {
  const rows = ["mls-1", "mls-pq-1", "mls-pq-2"].flatMap((suite) => runScenario(SealDevice, suite));
  console.log(rows.map(({ suite, label, ms }) => `${suite}  ${label}  ${ms}`).join("\n"));
});

test("a bad seed, an unknown suite and junk bytes fail with typed codes", () => {
  assert.throws(() => new SealDevice(new Uint8Array(5), "alice"), /32 bytes/);
  const device = new SealDevice(new Uint8Array(32).fill(1), "alice");
  assert.throws(() => device.create_thread("mls-9", new TextEncoder().encode("t"), 0), (error) => code(error) === "unknown_suite");
  assert.throws(() => device.open(new Uint8Array([9, 9]), "", 0), (error) => code(error) === "malformed_envelope");
});
