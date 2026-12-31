import { expect, it, vi } from "vitest";
import { avatarHash } from "../../../avatar/value.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { buildWorld } from "../../../testing/peer/world.js";
import { decodeWire, encodeWire } from "../relay/session.js";
import { HOSTED_APPS_NAMESPACE } from "./rules.js";

const picture = "data:image/png;base64,AA==";

it("projects only the current authenticated friend's bounded hosted apps", async () => {
  const { peers: { nancy, sluggo, butch }, env, network } = buildWorld(["nancy", "sluggo", "butch"]);
  const advertise = async (sender: typeof nancy, v: number) => {
    const dial = await network.transportFor(sender.key).dial(sluggo.key);
    if (!dial.ok) throw new Error("profile stream unavailable");
    await dial.stream.send(encodeWire({
      type: "profile-response", v: 1, username: sender.key, bio: "", avatarDataUrl: "",
      ext: { [HOSTED_APPS_NAMESPACE]: { v, apps: [
        { id: "wall", name: "Necropolis" },
        { id: "wall", name: "duplicate" },
        { id: "é".repeat(129), name: "invalid id" },
        { id: "door", name: "the door", admission: "Ab_-09" },
        { id: "gate", name: "spaced evidence", admission: "not a token" },
        { id: "empty", name: "empty evidence", admission: "" },
        { id: "long", name: "long evidence", admission: "a".repeat(2_049) },
      ] } },
    }));
    dial.stream.close();
    await settleScenario(env);
  };
  try {
    expect(await nancy.profile.update({ ext: { [HOSTED_APPS_NAMESPACE]: { v: 1, apps: [] } } }))
      .toMatchObject({ ok: false, error: "ext_invalid" });
    await nancy.addFriend(sluggo.key);
    await settleScenario(env);
    await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
    await settleScenario(env);
    await advertise(butch, 1);
    expect((await sluggo.snapshot()).friendHostedApps).toBeUndefined();
    await advertise(nancy, 1);
    expect((await sluggo.snapshot()).friendHostedApps).toEqual({
      [nancy.key]: [{ id: "wall", name: "Necropolis" }, { id: "door", name: "the door", admission: "Ab_-09" }],
    });
    await advertise(nancy, 2);
    expect((await sluggo.snapshot()).friendHostedApps).toBeUndefined();
    expect((await sluggo.snapshot()).friends.groups[0].friends[0].person.ext).toBeUndefined();
  } finally {
    await Promise.all([nancy.close(), sluggo.close(), butch.close()]);
  }
});

it("reads, changes and keeps the own profile, and shows it in the snapshot", async () => {
  const { peers } = buildWorld(["nancy"]);
  const nancy = peers.nancy;
  expect(await nancy.profile.get()).toEqual(
    { name: "nancy", bio: expect.any(String), avatar: null, accent: null, ext: {}, status: null });
  const changed = vi.fn();
  nancy.subscribe(changed);
  expect(await nancy.profile.update({ name: "nancy ritz", bio: "draws comics", accent: 3, avatar: picture,
    ext: { game: { v: 1, level: 3 } } })).toEqual({ ok: true });
  expect(await nancy.profile.update({ bio: "𝄞".repeat(2_001) })).toEqual(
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

it("retries a refused catch-up on the next bare heartbeat and remembers the received revision", async () => {
  let refuse = false;
  let replies = 0;
  const { peers, env, network } = buildWorld(["nancy", "sluggo"], (transport, name) => ({
    ...transport,
    subscribeReachable: undefined,
    onStream: (handler) => transport.onStream((peer, stream) => handler(peer, {
      ...stream,
      send(frame) {
        if (name === "nancy" && decodeWire(frame)?.type === "profile-response") {
          replies++;
          if (refuse) return stream.send(encodeWire({ type: "error", v: 1, code: "refused", message: "not now" }));
        }
        return stream.send(frame);
      },
    })),
  }));
  const { nancy, sluggo } = peers;
  const frames = network.tap();
  const name = async () => (await sluggo.snapshot()).friends.groups[0].friends[0].person.name;
  const tick = async () => { env.clock.advance(30_000); await settleScenario(env); };
  try {
    await nancy.profile.update({ name: "old name", bio: "old bio", status: { text: "away" } });
    await nancy.addFriend(sluggo.key);
    await settleScenario(env);
    await sluggo.respondToRequest((await sluggo.snapshot()).requests.incoming[0].id, "accept");
    await settleScenario(env);
    expect(frames.map(decodeWire)).toContainEqual(expect.objectContaining({
      type: "hello-ok", nodeId: nancy.key,
      capabilities: expect.objectContaining({
        // the revision covers the friends-only mutuals key, which is random per person.
        profileRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    }));
    network.setOnline(sluggo.key, false);
    await nancy.profile.update({ name: "while offline" });
    await settleScenario(env);
    network.setOnline(sluggo.key, true);
    refuse = true;
    replies = 0;
    await tick();
    expect(replies).toBeGreaterThan(0);
    expect(await name()).not.toBe("while offline");
    refuse = false;
    await tick();
    expect(await name()).toBe("while offline");
    const caughtUp = replies;
    await tick();
    expect(replies).toBe(caughtUp);
    await nancy.profile.update({ name: "while online" });
    await settleScenario(env);
    await tick();
    expect(await name()).toBe("while online");
    expect(replies).toBe(caughtUp);
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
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
