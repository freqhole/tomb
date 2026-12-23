import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";

import { expectDeclaredNotices, previousPeers } from "../../../testing/peer/declared.js";
import { expectScenarioPasses, parseScenario, runScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";
import { parseVersionPolicy } from "../../../version/policy.js";

const scenarioDir = new URL("../../../../../rust/fixtures/scenarios/version/", import.meta.url);
const files = readdirSync(scenarioDir).filter((name) => name.endsWith(".json")).sort();

describe("version scenarios", () => {
  it.each(files)("%s", async (file) => {
    const scenario = parseScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const policy = parseVersionPolicy(scenario.policy);
    if (!policy.ok) throw new Error(policy.error);
    const world = buildAddressWorld(scenario.cast, previousPeers(scenario), scenario.peers, () => ({ versionPolicy: policy.value }));
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
      expectDeclaredNotices(scenario);
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
