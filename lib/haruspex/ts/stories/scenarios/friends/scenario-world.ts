import { buildScenarioWorld, cast, expectScenarioPasses, parseScenario, runScenario } from "@freqhole/haruspex/testing";
import friendRequest from "../../../../rust/fixtures/scenarios/friend-request.json?raw";
import { setNancyAvatar } from "../../_data/cast";

const names = ["nancy", "sluggo", "fritzi", "rollo", "butch", "irma"] as const;
const scenario = { ...parseScenario(JSON.parse(friendRequest)), cast: names };

export type SocialScenarioWorld = ReturnType<typeof buildScenarioWorld>;
export type SocialScenarioSeed = "empty" | "friends" | "reachability";

export async function closeSocialScenarioWorld(world: SocialScenarioWorld) {
  await Promise.all(Object.values(world.peers).map(peer => peer.close()));
}

export async function createSocialScenarioWorld(seed: SocialScenarioSeed, extraCast: readonly (keyof typeof cast)[] = []) {
  const world = buildScenarioWorld({ ...scenario, cast: [...new Set([...scenario.cast, ...extraCast])] });
  try {
    await setNancyAvatar(world.peers.nancy);
    if (seed !== "empty") expectScenarioPasses(await runScenario(scenario, world.env));
    if (seed === "reachability") {
      const result = await world.peers.nancy.setReachability("friends");
      if (!result.ok) throw new Error(result.reason === "not_implemented" ? result.capability : result.detail);
    }
    return world;
  } catch (error) {
    await closeSocialScenarioWorld(world);
    throw error;
  }
}
