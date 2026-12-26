import { describe, expect, it } from "vitest";

import { decodeFriendzMessage, encodeMessage } from "../../protocol/codec.js";
import { cast } from "../../testing/peer/cast.js";
import type { CastName } from "../../testing/peer/types.js";
import { buildWorld } from "../../testing/peer/world.js";

async function befriend(world: ReturnType<typeof buildWorld>, from: CastName = "nancy", to: CastName = "sluggo") {
  await world.adapters[from].run("addFriend", { to });
  await world.network.settle();
  await world.adapters[to].run("acceptRequest", { from });
  await world.network.settle();
}

async function sendProfile(world: ReturnType<typeof buildWorld>, from: CastName, to: CastName, username: string, bio = "") {
  const dialed = await world.network.transportFor(cast[from].key).dial(cast[to].key);
  if (!dialed.ok) throw new Error("dial failed");
  await dialed.stream.send(encodeMessage(decodeFriendzMessage({
    type: "profile-response", v: 1, username, bio, avatarDataUrl: "", accentColor: 7,
  })));
  dialed.stream.close();
  await world.network.settle();
}

const friend = async (world: ReturnType<typeof buildWorld>, name: CastName, other: CastName) =>
  (await world.peers[name].snapshot()).friends.groups[0].friends.find((item) => item.person.id === cast[other].key);

describe("alias and tags", () => {
  it("edit only a friend, are local, and refuse values the bounds reject", async () => {
    const world = buildWorld(["nancy", "sluggo", "butch"]);
    const { nancy, sluggo } = world.peers;
    expect(await nancy.manageFriend(sluggo.key, "alias", "slug")).toMatchObject({ ok: false, reason: "refused", detail: "no such friend" });
    await befriend(world);
    expect(await nancy.manageFriend(sluggo.key, "alias", "slug")).toEqual({ ok: true });
    expect(await nancy.manageFriend(sluggo.key, "tag", "family")).toEqual({ ok: true });
    expect(await friend(world, "nancy", "sluggo")).toMatchObject({ alias: "slug", tags: ["family"] });
    // never sent: the other side keeps its own labels
    expect(await friend(world, "sluggo", "nancy")).toMatchObject({ tags: [] });
    expect((await friend(world, "sluggo", "nancy"))?.alias).toBeUndefined();

    expect(await nancy.manageFriend(sluggo.key, "alias", "x".repeat(65))).toMatchObject({ ok: false, reason: "refused" });
    expect(await nancy.manageFriend(sluggo.key, "tag", "   ")).toMatchObject({ ok: false, reason: "refused" });
    for (let index = 0; index < 15; index++) expect(await nancy.manageFriend(sluggo.key, "tag", `t${index}`)).toEqual({ ok: true });
    expect(await nancy.manageFriend(sluggo.key, "tag", "one-too-many"))
      .toMatchObject({ ok: false, reason: "limit_reached", limit: "tagsPerFriend", max: 16, current: 16 });
    expect((await friend(world, "nancy", "sluggo"))?.tags).toHaveLength(16);
    expect(await nancy.manageFriend(sluggo.key, "alias")).toEqual({ ok: true });
    expect((await friend(world, "nancy", "sluggo"))?.alias).toBeUndefined();
  });

  it("never create an edge for a stranger or revive a removed friend", async () => {
    const world = buildWorld(["nancy", "sluggo", "butch"]);
    const { nancy, butch } = world.peers;
    await befriend(world);
    expect(await nancy.manageFriend(butch.key, "tag", "x")).toMatchObject({ ok: false, detail: "no such friend" });
    await world.adapters.nancy.run("removeFriend", { peer: "sluggo" });
    expect(await nancy.manageFriend(cast.sluggo.key, "tag", "x")).toMatchObject({ ok: false, detail: "no such friend" });
    expect((await nancy.snapshot()).friends.groups[0].friends).toEqual([]);
  });
});

describe("stored contact cards", () => {
  it("come from the friend's accept and are refreshed by its profile response", async () => {
    const world = buildWorld(["nancy", "oona"]);
    await befriend(world, "nancy", "oona");
    expect(await friend(world, "nancy", "oona")).toMatchObject({ person: { name: "oona goosepimple" } });
    await sendProfile(world, "oona", "nancy", "oona g.", "new bio");
    expect((await friend(world, "nancy", "oona"))?.person).toMatchObject({ name: "oona g.", description: "new bio" });
  });

  it("are never overwritten by a stranger, a blocked peer or an invalid card", async () => {
    const world = buildWorld(["nancy", "sluggo", "butch"]);
    await befriend(world);
    await sendProfile(world, "butch", "nancy", "sluggo, honest");
    await sendProfile(world, "sluggo", "nancy", "");
    await sendProfile(world, "sluggo", "nancy", "n".repeat(65));
    expect((await friend(world, "nancy", "sluggo"))?.person.name).toBe("sluggo");
    await world.adapters.nancy.run("block", { peer: "sluggo" });
    await sendProfile(world, "sluggo", "nancy", "blocked rename");
    await world.adapters.nancy.run("unblock", { peer: "sluggo" });
    expect((await world.peers.nancy.snapshot()).friends.groups[0].friends).toEqual([]);
  });

  it("show the alias beside, not instead of, the stored name", async () => {
    const world = buildWorld(["nancy", "oona"]);
    await befriend(world, "nancy", "oona");
    await world.peers.nancy.manageFriend(cast.oona.key, "alias", "goose");
    expect(await friend(world, "nancy", "oona")).toMatchObject({ alias: "goose", person: { name: "oona goosepimple" } });
  });
});
