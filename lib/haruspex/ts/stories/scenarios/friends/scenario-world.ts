import type { PeerOptions } from "@freqhole/haruspex/peer";
import { buildAddressWorld, buildScenarioWorld, cast, expectScenarioPasses, parseScenario, previousPeers, runScenario } from "@freqhole/haruspex/testing";
import friendRequest from "../../../../rust/fixtures/scenarios/friend-request.json?raw";
import { setNancyAvatar } from "../../_data/cast";

const names = ["nancy", "sluggo", "fritzi", "rollo", "butch", "irma"] as const;
const scenario = { ...parseScenario(JSON.parse(friendRequest)), cast: names };

export type SocialScenarioWorld = ReturnType<typeof buildScenarioWorld> & { dispose?: () => void };
export type SocialScenarioSeed = "empty" | "friends" | "reachability";

export async function closeSocialScenarioWorld(world: SocialScenarioWorld) {
  try {
    await Promise.all(Object.values(world.peers).map(peer => peer.close()));
  } finally {
    world.dispose?.();
  }
}

export async function createSocialScenarioWorld(
  seed: SocialScenarioSeed,
  extraCast: readonly (keyof typeof cast)[] = [],
  options?: Pick<PeerOptions, "profileDisclosure"> | ((name: keyof typeof cast) => Pick<PeerOptions, "profileDisclosure" | "chat">),
) {
  const declared = { ...scenario, cast: [...new Set([...scenario.cast, ...extraCast])] };
  const world: SocialScenarioWorld = options
    ? buildAddressWorld(declared.cast, previousPeers(declared), declared.peers, typeof options === "function" ? options : () => options)
    : buildScenarioWorld(declared);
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
