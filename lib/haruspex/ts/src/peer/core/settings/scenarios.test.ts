import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { expectScenarioPasses, parseDeviceScenario, runScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";

const dir = new URL("../../../../../rust/fixtures/scenarios/settings/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();

describe("shared settings scenarios", () => {
  it.each(files)("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    const world = scenario.cast.some((name) => name.includes(".")) ? await buildDeviceWorld(scenario)
      : buildAddressWorld(scenario.cast, undefined, scenario.peers);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
