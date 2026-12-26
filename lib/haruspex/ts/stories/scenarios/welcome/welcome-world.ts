import { cast, settleScenario } from "@freqhole/haruspex/testing";
import { createManagedSeal, createMemorySealStore, type ManagedSeal } from "@freqhole/haruspex/seal";
import { sha256 } from "@noble/hashes/sha256.js";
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

const welcomeNow = Date.parse("2026-12-24T17:00:00Z");

export async function createWelcomeDemoWorld() {
  const seals = new Map<keyof typeof cast, ManagedSeal>();
  const dispose = () => { for (const seal of seals.values()) seal.free(); };
  try {
    for (const name of ["nancy", "sluggo", "rollo"] as const) {
      const key = cast[name].key;
      seals.set(name, await createManagedSeal({
        store: createMemorySealStore(), me: { seed: sha256(`haruspex-cast:${name}`), identity: key },
      }));
    }
  } catch (error) {
    // the demo still shows the honest unavailable state when wasm cannot load.
    console.warn("welcome sealed chat is unavailable", error);
    dispose();
    seals.clear();
  }
  const world = await createSocialScenarioWorld("friends", ["oona", "phil", "agnes"], name => {
    const seal = seals.get(name);
    return { profileDisclosure: appPolicy, ...(seal && { chat: { seal } }) };
  }).catch(error => { dispose(); throw error; });
  world.dispose = dispose;
  try {
    // the sample shares and access requests are dated in this week, so the world's clock moves there before anything new happens.
    world.env.clock.advance(welcomeNow - world.env.clock.now());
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
    // each sample status clears after a different while on the world's clock: in an hour, tonight and in a week.
    const now = world.env.clock.now();
    for (const [name, status] of [
      ["rollo", { emoji: "\u{1f6b2}", text: "out riding", clearAt: now + 60 * 60_000 }],
      ["irma", { emoji: "\u{1f4bf}", text: "sorting the club crates", clearAt: new Date(now).setHours(23, 59, 0, 0) }],
      ["fritzi", { emoji: "\u{2708}\u{fe0f}", text: "visiting family", clearAt: now + 7 * 24 * 60 * 60_000 }],
    ] as const) {
      const set = await world.peers[name].profile.update({ status });
      if (!set.ok) throw new Error(`could not set ${name}'s status: ${set.reason}`);
      await settleScenario(world.env);
    }
    if (seals.size > 0) {
      const nancy = world.peers.nancy.chat;
      for (const [name, text] of [["rollo", "i found the tape"], ["sluggo", "are we still on for the record swap?"]] as const) {
        const opened = await nancy.open(cast[name].key);
        if (!opened.ok) throw new Error(`could not open sample chat with ${name}: ${opened.reason}`);
        const sent = await nancy.send(opened.value, { text });
        if (!sent.ok) throw new Error(`could not queue sample chat with ${name}: ${sent.reason}`);
        await settleScenario(world.env);
      }
      // one reply nancy has not read yet, so the unread badges have something to show.
      const sluggo = world.peers.sluggo.chat;
      const reply = await sluggo.open(cast.nancy.key);
      if (!reply.ok) throw new Error(`could not open sluggo's reply chat: ${reply.reason}`);
      const replied = await sluggo.send(reply.value, { text: "yes! bring the crates" });
      if (!replied.ok) throw new Error(`could not queue sluggo's reply: ${replied.reason}`);
      await settleScenario(world.env);
    }
    return world;
  } catch (error) {
    await closeSocialScenarioWorld(world);
    throw error;
  }
}
