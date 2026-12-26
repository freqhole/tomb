import { readFileSync } from "node:fs";

import { blake3 } from "@noble/hashes/blake3.js";
import { describe, expect, inject, it } from "vitest";

// @ts-expect-error the checks the wasm node and browser tests share are plain js
import { replayManagerScenario } from "../../../../seal-wasm/tests/shared/checks.mjs";
import { createSealManager, loadSealWasm } from "./index.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../rust/fixtures/seal/scenario-${name}.json`, import.meta.url), "utf8"));

it("matches the rust R2 jitter encoding vector", () => {
  const key = new TextEncoder().encode(`ed25519-v1:${"0".repeat(64)}`);
  const bytes = Uint8Array.from([...key, ...new Uint8Array(16).fill(0x10)]);
  const hash = blake3(bytes);
  const firstEight = new DataView(hash.buffer, hash.byteOffset, hash.byteLength).getBigUint64(0, false);
  expect(firstEight % BigInt(604_800_000 / 10)).toBe(46_856_960n);
});

describe.skipIf(!inject("sealWasm"))("seal wasm loader (skipped until `npm run build:seal-wasm`)", () => {
  it("replays the two-friends manager scenario with the recorded effects", async () => {
    expect(replayManagerScenario((await loadSealWasm()).SealManager, fixture("two-friends"))).toBeGreaterThan(10);
  });

  it.each(["rotation", "rekey", "tie-break", "resync", "takeover", "expiry"])(
    "replays the %s committer-rule scenario with the recorded effects",
    async (name) => {
      const scenario = fixture(name);
      if (name === "resync") {
        const created = scenario.steps[8].expect.emit[0].thread;
        expect(scenario.steps[15].expect.ask[0].bundle.resync).toEqual([created]);
        expect(scenario.steps[16].input.bundle.resync).toEqual([created]);
        expect(scenario.steps[18].expect.threads.map(({ thread }: { thread: string }) => thread)).toEqual([created]);
      }
      expect(replayManagerScenario((await loadSealWasm()).SealManager, scenario)).toBeGreaterThan(10);
    },
  );

  it("a typed handle returns json effects and typed errors", async () => {
    const manager = await createSealManager({ me: { seed: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE", identity: "alice" } });
    expect(manager.call("bundle", { now: 1 })).not.toHaveProperty("resync");
    expect(manager.call("snapshot", {}).me.identity).toBe("alice");
    const effects = manager.call("send", { to: { type: "person", id: "bob" }, content_type: "haruspex:chat", body: "aGk", now: 1 });
    expect(effects.errors.map(({ code }) => code)).toEqual(["no_ticket"]);
    manager.free();
    await expect(createSealManager({} as never)).rejects.toThrow(/malformed_envelope/);
  });
});
