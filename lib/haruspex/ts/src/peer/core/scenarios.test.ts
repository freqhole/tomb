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
const groupDevices = "groups/group-device-authority.json";

describe("shared scenarios through the peer facade", () => {
  it.each([...files("."), ...files("groups").filter((name) => name !== groupDevices), ...files("limits"), retry])("%s", async (file) => {
    const scenario = parseScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = buildWorld(scenario.cast, previousPeers(scenario), scenario.peers);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
      expectDeclaredNotices(scenario);
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });

  it.each([...files("devices").filter((name) => name !== retry), groupDevices])("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, scenarioDir), "utf8")));
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
