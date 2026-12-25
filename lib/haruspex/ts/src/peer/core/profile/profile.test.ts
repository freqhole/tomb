import { expect, it, vi } from "vitest";
import { avatarHash } from "../../../avatar/value.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { buildWorld } from "../../../testing/peer/world.js";

const picture = "data:image/png;base64,AA==";

it("reads, changes and keeps the own profile, and shows it in the snapshot", async () => {
  const { peers } = buildWorld(["nancy"]);
  const nancy = peers.nancy;
  expect(await nancy.profile.get()).toEqual(
    { name: "nancy", bio: expect.any(String), avatar: null, accent: null, ext: {}, status: null });
  const changed = vi.fn();
  nancy.subscribe(changed);
  expect(await nancy.profile.update({ name: "nancy ritz", bio: "draws comics", accent: 3, avatar: picture,
    ext: { game: { v: 1, level: 3 } } })).toEqual({ ok: true });
  expect(await nancy.profile.update({ bio: "b".repeat(501) })).toEqual(
    { ok: false, reason: "invalid_profile", error: "bio_too_long", detail: "profile not changed: bio_too_long" });
  const expected = { name: "nancy ritz", bio: "draws comics", avatar: avatarHash(picture), accent: 3, ext: { game: { v: 1, level: 3 } }, status: null };
  expect(await nancy.profile.get()).toEqual(expected);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(changed).toHaveBeenCalled();
  expect((await nancy.snapshot()).self).toMatchObject(
    { name: "nancy ritz", bio: "draws comics", accent: 3, ext: { game: 1 }, avatar: picture });
  await nancy.restart();
  expect(await nancy.profile.get()).toEqual(expected);
  expect(await nancy.profile.update({ avatar: null, bio: null })).toEqual({ ok: true });
  expect(await nancy.profile.get()).toMatchObject({ avatar: null, bio: null });
  expect((await nancy.snapshot()).self.avatar).toBeUndefined();
  await nancy.close();
});

it("a friend's card shows the changed name, bio and accent as it arrives", async () => {
  const { peers, env } = buildWorld(["nancy", "sluggo"]);
  await peers.nancy.addFriend(peers.sluggo.key);
  await settleScenario(env);
  const request = (await peers.sluggo.snapshot()).requests.incoming[0];
  await peers.sluggo.respondToRequest(request.id, "accept");
  await settleScenario(env);
  const changed = vi.fn();
  peers.sluggo.subscribe(changed);
  await peers.nancy.profile.update({ name: "nancy ritz", bio: "draws comics", accent: 3 });
  await settleScenario(env);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const [card] = (await peers.sluggo.snapshot()).friends.groups[0].friends;
  expect(card.person).toMatchObject({ name: "nancy ritz", bio: "draws comics", accent: 3 });
  expect(card.person.ext).toBeUndefined();
  expect(changed).toHaveBeenCalled();
  await Promise.all([peers.nancy.close(), peers.sluggo.close()]);
});

it("writes the clear of a status when its time passes, and on start when it passed while closed", async () => {
  const { peers, env, stores } = buildWorld(["nancy"]);
  const nancy = peers.nancy;
  const stored = async () => {
    const tx = await stores.nancy.begin();
    const row = await tx.loadOpaque("own_profile", RecordIdSchema.parse("own_profile"), DEFAULT_RECORD_LIMITS);
    await tx.rollback();
    return (row?.value as { record: { status?: unknown } } | undefined)?.record.status;
  };
  const meeting = { text: "in a meeting", clearAt: env.clock.now() + 60_000 };
  expect(await nancy.profile.update({ status: meeting })).toEqual({ ok: true });
  env.clock.advance(59_999);
  await settleScenario(env);
  expect(await stored()).toEqual(meeting);
  env.clock.advance(1);
  await settleScenario(env);
  expect(await stored()).toBeNull();

  const lunch = { text: "at lunch", clearAt: env.clock.now() + 60_000 };
  expect(await nancy.profile.update({ status: lunch })).toEqual({ ok: true });
  await nancy.close();
  env.clock.advance(120_000);
  // nothing ran while closed: the clear was cancelled with the peer and comes from the start.
  expect(await stored()).toEqual(lunch);
  await nancy.restart();
  await settleScenario(env);
  expect(await stored()).toBeNull();
  expect((await nancy.profile.get()).status).toBeNull();
  expect((await nancy.snapshot()).self.status).toBeUndefined();
  await nancy.close();
});
