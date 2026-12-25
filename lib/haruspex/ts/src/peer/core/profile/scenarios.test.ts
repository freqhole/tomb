import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { parsePeerKey } from "../../../identity/index.js";
import type { ProfilePolicy } from "../../../social/profile/profile.js";
import { castByKey } from "../../../testing/peer/cast.js";
import { buildDeviceWorld } from "../../../testing/peer/device-world.js";
import { extVersions } from "../../../testing/peer/probe.js";
import { expectScenarioPasses, parseDeviceScenario, runScenario } from "../../../testing/peer/scenario.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";

const dir = new URL("../../../../../rust/fixtures/scenarios/profile/", import.meta.url);
const files = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
// every peer in these scenarios runs an app that shows its "game" namespace to friends only.
const app: ProfilePolicy = { disclosure: [{ audience: "friend", fields: ["ext:game"] }] };

describe("shared profile scenarios", () => {
  it.each(files)("%s", async (file) => {
    const scenario = parseDeviceScenario(JSON.parse(readFileSync(new URL(file, dir), "utf8")));
    const world = scenario.cast.some((name) => name.includes(".")) ? await buildDeviceWorld(scenario)
      : buildAddressWorld(scenario.cast, undefined, scenario.peers, () => ({ profileDisclosure: app }));
    for (const name of scenario.cast) {
      const { peers, adapters } = world;
      const adapter = adapters[name];
      adapters[name] = {
        ...adapter,
        async view() {
          const [snap, own] = [await peers[name].snapshot(), await peers[name].profile.get()];
          return {
            ...await adapter.view(),
            profile: { ...own, ext: extVersions(own.ext) },
            cards: Object.fromEntries(snap.friends.groups.flatMap(({ friends }) => friends.map(({ person }) => {
              const key = parsePeerKey(person.id);
              return [key.ok ? castByKey(key.peer_key)?.name ?? person.id : person.id,
                { name: person.name, bio: person.bio ?? null, accent: person.accent ?? null, ext: extVersions(person.ext),
                  status: person.status ?? null }];
            }))),
          };
        },
      };
    }
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
