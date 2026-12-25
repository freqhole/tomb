import { readFileSync } from "node:fs";
import { describe, expect, inject, it } from "vitest";

// @ts-expect-error the checks the wasm node and browser tests share are plain js
import { replayManagerScenario } from "../../../../seal-wasm/tests/shared/checks.mjs";
import { createSealManager, loadSealWasm } from "./index.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../../rust/fixtures/seal/scenario-${name}.json`, import.meta.url), "utf8"));

describe.skipIf(!inject("sealWasm"))("seal wasm loader (skipped until `npm run build:seal-wasm`)", () => {
  it("replays the two-friends manager scenario with the recorded effects", async () => {
    expect(replayManagerScenario((await loadSealWasm()).SealManager, fixture("two-friends"))).toBeGreaterThan(10);
  });

  it.each(["rotation", "rekey", "tie-break", "resync", "takeover", "expiry"])(
    "replays the %s committer-rule scenario with the recorded effects",
    async (name) => {
      expect(replayManagerScenario((await loadSealWasm()).SealManager, fixture(name))).toBeGreaterThan(10);
    },
  );

  it("a typed handle returns json effects and typed errors", async () => {
    const manager = await createSealManager({ me: { seed: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE", identity: "alice" } });
    expect(manager.call("snapshot", {}).me.identity).toBe("alice");
    const effects = manager.call("send", { to: { type: "person", id: "bob" }, content_type: "haruspex:chat", body: "aGk", now: 1 });
    expect(effects.errors.map(({ code }) => code)).toEqual(["no_ticket"]);
    manager.free();
    await expect(createSealManager({} as never)).rejects.toThrow(/malformed_envelope/);
  });
});
