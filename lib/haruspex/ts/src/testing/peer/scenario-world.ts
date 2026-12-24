import { previousPeers, type DeclaredScenario } from "./declared.js";
import { buildWorld } from "./world.js";

/** builds the same loopback world for a declared single-device scenario in tests and stories. */
export function buildScenarioWorld(scenario: DeclaredScenario) {
  return buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
}
