import { createMemoryKnockStore } from "../../knock/memory.js";
import { previousPeers, type DeclaredScenario } from "./declared.js";
import type { CastName } from "./types.js";
import { buildAddressWorld, buildWorld, type SeededWorld, type SeededWorldOptions } from "./world.js";

/** a scenario whose peers knock gets a memory knock store on every peer, as the shared access runner does. */
const knocks = (scenario: DeclaredScenario) => scenario.steps.some(step => "do" in step && step.do === "knock");

/** builds the same loopback world for a declared single-device scenario in tests and stories. */
export function buildScenarioWorld(scenario: DeclaredScenario, options: SeededWorldOptions): Promise<SeededWorld>;
// eslint-disable-next-line no-redeclare
export function buildScenarioWorld(scenario: DeclaredScenario): ReturnType<typeof buildWorld>;
// eslint-disable-next-line no-redeclare
export function buildScenarioWorld(scenario: DeclaredScenario, options?: SeededWorldOptions) {
  if (options && Object.keys(scenario.peers ?? {}).length > 0) {
    throw new Error("seeded scenario worlds do not support peer setup");
  }
  if (options) return buildWorld(scenario.cast, options);
  return buildAddressWorld<CastName>(scenario.cast, previousPeers(scenario), scenario.peers,
    knocks(scenario) ? () => ({ knockStore: createMemoryKnockStore() }) : undefined);
}
