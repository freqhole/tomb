import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";

import { expectDeclaredNotices, previousPeers } from "../../testing/peer/declared.js";
import { buildDeviceWorld } from "../../testing/peer/device-world.js";
import { expectScenarioPasses, parseDeviceScenario, parseScenario, runScenario } from "../../testing/peer/scenario.js";
import { buildWorld } from "../../testing/peer/world.js";

const scenarioDir = new URL("../../../../rust/fixtures/scenarios/", import.meta.url);
const files = (dir: string) => readdirSync(new URL(`${dir}/`, scenarioDir))
  .filter((name) => name.endsWith(".json")).sort().map((name) => `${dir}/${name}`);
const retry = "devices/unverified-duplicate-gets-no-reply.json";

describe("shared scenarios through the peer facade", () => {
  it.each([...files("."), retry])("%s", async (file) => {
    const scenario = parseScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
    expectScenarioPasses(await runScenario(scenario, world.env));
    expectDeclaredNotices(scenario);
    for (const peer of Object.values(world.peers)) await peer.close();
  });

  it.each(files("devices").filter((name) => name !== retry))("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
