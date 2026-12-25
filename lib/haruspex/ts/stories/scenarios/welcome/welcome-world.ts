import { cast, settleScenario } from "@freqhole/haruspex/testing";
import { closeSocialScenarioWorld, createSocialScenarioWorld } from "../friends/scenario-world";

// the apps each person uses; every app shows its profile namespace to friends.
const welcomeApps = {
  nancy: ["freqhole", "skein"],
  sluggo: ["freqhole", "record shelf", "playlistz"],
  fritzi: ["skein", "canvas"],
  rollo: ["freqhole"],
  agnes: ["playlistz"],
} as const;
const appPolicy = {
  disclosure: [{ audience: "friend" as const, fields: [...new Set(Object.values(welcomeApps).flat())].map(app => `ext:${app}` as const) }],
};

export async function createWelcomeDemoWorld() {
  const world = await createSocialScenarioWorld("friends", ["oona", "phil", "agnes"], { profileDisclosure: appPolicy });
  try {
    for (const name of ["fritzi", "rollo", "butch", "irma", "oona", "phil", "agnes"] as const) {
      const request = await world.peers.nancy.addFriend(cast[name].key, "hello!");
      if (!request.ok) throw new Error(`could not add ${name}: ${request.reason}`);
      await settleScenario(world.env);
      const incoming = (await world.peers[name].snapshot()).requests.incoming
        .find(item => item.person.id === cast.nancy.key && item.status === "pending");
      if (!incoming) throw new Error(`missing request for ${name}`);
      const accepted = await world.peers[name].respondToRequest(incoming.id, "accept");
      if (!accepted.ok) throw new Error(`could not accept ${name}: ${accepted.reason}`);
      await settleScenario(world.env);
    }

    for (const [name, tags] of [["sluggo", ["record club", "neighbors"]], ["rollo", ["neighbors"]], ["irma", ["record club"]]] as const) {
      for (const tag of tags) {
        const tagged = await world.peers.nancy.manageFriend(cast[name].key, "tag", tag);
        if (!tagged.ok) throw new Error(`could not tag ${name}: ${tagged.reason}`);
      }
    }

    const rolloGroup = await world.peers.rollo.groups.create("friends of rollo", {
      description: "a small welcome group",
    });
    if (!rolloGroup.ok) throw new Error(`could not create rollo's welcome group: ${rolloGroup.detail}`);
    const rolloInvite = await world.peers.rollo.groups.invite(rolloGroup.value, cast.nancy.key);
    if (!rolloInvite.ok) throw new Error(`could not invite nancy to rollo's group: ${rolloInvite.detail}`);
    await settleScenario(world.env);

    for (const [name, members] of [
      ["record club", ["fritzi", "irma", "oona"]],
      ["neighbors", ["rollo", "phil"]],
    ] as const) {
      const group = await world.peers.nancy.groups.create(name, { description: `a sample group for ${name}` });
      if (!group.ok) throw new Error(`could not create ${name}: ${group.detail}`);
      for (const member of members) {
        const invitation = await world.peers.nancy.groups.invite(group.value, cast[member].key);
        if (!invitation.ok) throw new Error(`could not invite ${member} to ${name}: ${invitation.detail}`);
        await settleScenario(world.env);
        const received = (await world.peers[member].snapshot()).groups.invites.find(item => item.group.id === group.value);
        if (!received) throw new Error(`missing ${name} invitation for ${member}`);
        const accepted = await world.peers[member].groups.respondToInvite(received.id, "accept");
        if (!accepted.ok) throw new Error(`could not join ${name}: ${accepted.detail}`);
        await settleScenario(world.env);
      }
    }
    const blocked = await world.peers.butch.manageFriend(cast.nancy.key, "block");
    if (!blocked.ok) throw new Error(`could not create blocked sample: ${blocked.reason}`);
    await settleScenario(world.env);
    for (const [name, apps] of Object.entries(welcomeApps) as [keyof typeof welcomeApps, readonly string[]][]) {
      const published = await world.peers[name].profile.update({ ext: Object.fromEntries(apps.map(app => [app, { v: 1 }])) });
      if (!published.ok) throw new Error(`could not publish ${name}'s apps: ${published.reason}`);
      await settleScenario(world.env);
    }
    // presence only goes stale once the clock moves, so step past the heartbeat window.
    for (const name of ["agnes", "oona"] as const) world.env.network.setOnline(cast[name].key, false);
    world.env.clock.advance(5 * 60_000);
    await settleScenario(world.env);
    return world;
  } catch (error) {
    await closeSocialScenarioWorld(world);
    throw error;
  }
}
