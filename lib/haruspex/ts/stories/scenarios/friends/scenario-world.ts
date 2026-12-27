import type { PeerOptions } from "@freqhole/haruspex/peer";
import { buildAddressWorld, buildScenarioWorld, cast, castWorld, createSeqIds, expectScenarioPasses, parseScenario, personaSchema, previousPeers, runScenario, startPersona, type PersonaStartOptions } from "@freqhole/haruspex/testing";
import friendRequest from "../../../../rust/fixtures/scenarios/friend-request.json?raw";
import { setNancyAvatar } from "../../_data/cast";

const names = ["nancy", "sluggo", "fritzi", "rollo", "butch", "irma"] as const;
export const friendRequestScenario = parseScenario(JSON.parse(friendRequest));
const scenario = { ...friendRequestScenario, cast: names };

export type PersonaMode = Partial<Record<keyof typeof cast, "manual" | "persona">>;
type PersonaHandle = ReturnType<typeof startPersona>;
export type SocialScenarioWorld = ReturnType<typeof buildScenarioWorld> & {
  dispose?: () => void;
  personas?: Map<string, PersonaHandle>;
};
export type SocialScenarioSeed = "empty" | "friends" | "reachability";

export function startStoryPersonas(
  world: Pick<SocialScenarioWorld, "peers" | "clock">,
  modes: PersonaMode,
  options?: (name: keyof typeof cast) => PersonaStartOptions,
) {
  const policies = { ...castWorld.personas, ...castWorld.seeds.welcome.personas };
  const selected = (Object.keys(modes) as (keyof typeof cast)[])
    .filter(name => modes[name] === "persona")
    .map(name => {
      const peer = world.peers[name];
      if (!peer) throw new Error(`persona peer is not in the world: ${name}`);
      return { name, peer, persona: personaSchema.parse(policies[name]), options: options?.(name) };
    });
  const roster = (Object.keys(world.peers) as (keyof typeof cast)[]).flatMap(name => {
    const peer = world.peers[name];
    return peer ? [{ name, key: peer.key, persona: personaSchema.parse(policies[name]) }] : [];
  });
  const handles = new Map<string, PersonaHandle>();
  try {
    for (const { name, peer, persona, options } of selected) {
      const supplied = options ?? {};
      const handle = startPersona(peer, persona, world.clock, createSeqIds(`persona-${name}`), {
        ...supplied,
        cast: roster,
        director: supplied.director ?? (async (author, target, command) =>
          handles.get(target)?.runCommand(author, command)),
      });
      handles.set(name, handle);
    }
    return handles;
  } catch (error) {
    void Promise.all([...handles.values()].map(persona => persona.close()))
      .catch(cause => console.error("could not close partially started personas", cause));
    throw error;
  }
}

export async function closeSocialScenarioWorld(world: SocialScenarioWorld) {
  try {
    try {
      await Promise.all([...(world.personas?.values() ?? [])].map(persona => persona.close()));
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  } finally {
    world.dispose?.();
  }
}

export async function createSocialScenarioWorld(
  seed: SocialScenarioSeed,
  extraCast: readonly (keyof typeof cast)[] = [],
  options?: Pick<PeerOptions, "profileDisclosure"> | ((name: keyof typeof cast) => Pick<PeerOptions, "profileDisclosure" | "chat">),
  modes: PersonaMode = {},
  personaOptions?: (name: keyof typeof cast) => PersonaStartOptions,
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
    world.personas = startStoryPersonas(world, modes, personaOptions);
    return world;
  } catch (error) {
    await closeSocialScenarioWorld(world);
    throw error;
  }
}
