import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { expectScenarioPasses, parseDeviceScenario, parseScenario, runScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld, buildWorld } from "../../../testing/peer/world.js";

const dir = new URL("../../../../../rust/fixtures/scenarios/", import.meta.url);
const files = ["settings", "connections"].flatMap(folder =>
  readdirSync(new URL(`${folder}/`, dir)).filter(file => file.endsWith(".json")).sort().map(file => `${folder}/${file}`));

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

// knownBug first-request-relay: a first request to a non-friend is never relayed (HUB-VARIETY bug 2).
it.fails("does not hand off to an opted-out relay even if it is a friend", async () => {
  const joinsGarden = parseScenario(JSON.parse(readFileSync(new URL("blocks/nancy-joins-garden-on-rollo.json", dir), "utf8")));
  const world = buildWorld(["nancy", "rollo", "sluggo", "fritzi"], undefined, {
    nancy: joinsGarden.peers?.nancy,
    rollo: { ...joinsGarden.peers?.rollo, apps: { garden: { name: "garden", relay: "rollo" } } },
    sluggo: { disclosedApps: ["garden"], apps: { garden: { name: "garden", relay: "rollo" } } },
    fritzi: { disclosedApps: ["garden"], apps: { garden: { name: "garden", relay: "rollo" } } },
  });
  const { peers, held, network } = world;
  const { nancy, sluggo, fritzi } = peers;
  try {
    // rollo holds only for members of garden, so nancy joins it first.
    expectScenarioPasses(await runScenario(joinsGarden, world.env));

    expect(await nancy.apps.setRelayUse("garden", "off")).toEqual({ ok: true });
    expect(await nancy.apps.setRelayUse("unknown", "off")).toMatchObject({ ok: false, reason: "not_found" });
    network.setOnline(sluggo.key, false);
    await nancy.addFriend(sluggo.key);
    await network.settle();
    expect(await held.rollo.forTarget(sluggo.key, 1)).toEqual([]);

    await nancy.apps.setRelayUse("garden", "use");
    network.setOnline(fritzi.key, false);
    await nancy.addFriend(fritzi.key);
    await network.settle();
    expect(await held.rollo.forTarget(fritzi.key, 1)).toHaveLength(1);
  } finally {
    await Promise.all(Object.values(peers).map(peer => peer.close()));
  }
});
