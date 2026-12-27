import { previousPeers, type DeclaredScenario } from "./declared.js";
import { buildWorld, type SeededWorld, type SeededWorldOptions } from "./world.js";

/** builds the same loopback world for a declared single-device scenario in tests and stories. */
export function buildScenarioWorld(scenario: DeclaredScenario, options: SeededWorldOptions): Promise<SeededWorld>;
// eslint-disable-next-line no-redeclare
export function buildScenarioWorld(scenario: DeclaredScenario): ReturnType<typeof buildWorld>;
// eslint-disable-next-line no-redeclare
export function buildScenarioWorld(scenario: DeclaredScenario, options?: SeededWorldOptions) {
  if (options && Object.keys(scenario.peers ?? {}).length > 0) {
    throw new Error("seeded scenario worlds do not support peer setup");
  }
  return options ? buildWorld(scenario.cast, options) : buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
}
