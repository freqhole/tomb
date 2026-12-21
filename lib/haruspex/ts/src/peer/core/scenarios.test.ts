import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";

import { expectDeclaredNotices, previousPeers } from "../../testing/peer/declared.js";
import { expectScenarioPasses, parseScenario, runScenario } from "../../testing/peer/scenario.js";
import { buildWorld } from "../../testing/peer/world.js";

const scenarioDir = new URL("../../../../rust/fixtures/scenarios/", import.meta.url);
const files = readdirSync(scenarioDir).filter((name) => name.endsWith(".json")).sort();

describe("shared scenarios through the peer facade", () => {
  it.each(files)("%s", async (file) => {
    const scenario = parseScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
    expectScenarioPasses(await runScenario(scenario, world.env));
    expectDeclaredNotices(scenario);
    for (const peer of Object.values(world.peers)) await peer.close();
  });
});
