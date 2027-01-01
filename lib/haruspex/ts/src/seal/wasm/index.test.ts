import { readFileSync } from "node:fs";

import { blake3 } from "@noble/hashes/blake3.js";
import { describe, expect, inject, it } from "vitest";

// @ts-expect-error the checks the wasm node and browser tests share are plain js
import { replayManagerScenario, runScenario } from "../../../../seal-wasm/tests/shared/checks.mjs";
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

  it("runs direct-device scenarios with a null initial-add commit", async () => {
    const rows = runScenario((await loadSealWasm()).SealDevice, "mls-1");
    expect(rows.at(-1)?.ms).toMatch(/commit null/);
  });

  it.each(["rotation", "rekey", "tie-break", "resync", "takeover", "expiry", "two-friends-one-ticket", "used-ticket-resync", "late-history", "readd-limit", "resync-flood"])(
    "replays the %s committer-rule scenario with the recorded effects",
    async (name) => {
      const scenario = fixture(name);
      if (name === "resync-flood") {
        const lists = scenario.steps
          .flatMap((step: { expect?: { ask?: { type: string; bundle?: { resync?: string[] } }[] } }) => step.expect?.ask ?? [])
          .filter((ask: { type: string }) => ask.type === "publish")
          .map((ask: { bundle?: { resync?: string[] } }) => ask.bundle?.resync?.length ?? 0);
        expect(Math.max(...lists)).toBe(8);
      }
      if (name === "resync") {
        const created = scenario.steps
          .flatMap((step: { expect?: { emit?: { type: string; thread: string }[] } }) => step.expect?.emit ?? [])
          .find((notice: { type: string }) => notice.type === "thread_ready")?.thread;
        if (created === undefined) throw new Error("resync fixture has no created thread");
        const publish = scenario.steps.find((step: { expect?: { ask?: { type: string; bundle?: { resync?: string[] } }[] } }) =>
          step.expect?.ask?.some((ask) => ask.type === "publish" && ask.bundle?.resync?.includes(created)));
        expect(publish?.expect?.ask?.[0].bundle?.resync).toEqual([created]);
        const resyncInput = scenario.steps.find((step: { input?: { bundle?: { resync?: string[] } } }) =>
          step.input?.bundle?.resync?.includes(created));
        expect(resyncInput?.input?.bundle?.resync).toEqual([created]);
        const joined = scenario.steps.find((step: { expect?: { threads?: { thread: string }[] } }) =>
          step.expect?.threads?.some(({ thread }) => thread === created));
        expect(joined?.expect?.threads?.map(({ thread }: { thread: string }) => thread)).toContain(created);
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
