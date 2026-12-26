import { expect, it, vi } from "vitest";
import { AVATAR_FEATURES } from "../../../avatar/messages.js";
import { createMemoryAvatarStore } from "../../../avatar/memory.js";
import { avatarHash } from "../../../avatar/value.js";
import { assemblePeer } from "../../assemble.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import { claimlessDecision } from "../../../social/core/decide-shared.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { PROFILE_AVATAR_MAX_BYTES } from "../../../social/profile/profile.js";
import { cast, castSigner, createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { buildWorld } from "../../../testing/peer/world.js";
import { createPeerCoreStore, scopeFor } from "../ids.js";
import { decodeWire, encodeWire } from "../relay/session.js";

const picture = "data:image/png;base64,AA==";
const hash = avatarHash(picture);

it("writes picture bytes first; a failed write preserves the old reference and cleanup sweeps the orphan", async () => {
  const { key, card } = cast.nancy;
  const clock = createManualClock();
  const store = createPeerCoreStore(key);
  const avatarStore = createMemoryAvatarStore();
  const { core, peer } = assemblePeer({
    clock, store, avatarStore, identity: { key, card },
    transport: createLoopbackNetwork({ clock }).transportFor(key), signer: castSigner("nancy"),
    ids: createSeqIds("nancy"),
  });
  await core.idle();
  const begin = store.begin.bind(store);
  const replacement = "data:image/png;base64,AQ==";
  const replacementHash = avatarHash(replacement);
  const writing = vi.fn();
  vi.spyOn(store, "begin").mockImplementation(async () => {
    const tx = await begin();
    const exchange = tx.compareExchangeOpaque.bind(tx);
    vi.spyOn(tx, "compareExchangeOpaque").mockImplementation(async (...args) => {
      if (args[0] === "own_profile") {
        writing(await avatarStore.get(hash), await avatarStore.get(replacementHash));
        if (writing.mock.calls.length === 2) throw new Error("record write failed");
      }
      return exchange(...args);
    });
    return tx;
  });
  try {
    await expect(core.writeOwnAvatar("not an avatar")).rejects.toThrow("invalid avatar data");
    await core.writeOwnAvatar(picture);
    expect(writing.mock.calls).toEqual([[picture, undefined]]);
    await expect(core.writeOwnAvatar(replacement)).rejects.toThrow("record write failed");
    expect(writing.mock.calls).toEqual([[picture, undefined], [picture, replacement]]);
    const tx = await begin();
    const row = await tx.loadOpaque("own_profile", RecordIdSchema.parse("own_profile"), DEFAULT_RECORD_LIMITS);
    await tx.rollback();
    expect(row?.value).toMatchObject({ record: { avatar: hash } });
    expect(await avatarStore.keys()).toEqual(expect.arrayContaining([hash, replacementHash]));
    await core.restart();
    expect((await peer.snapshot()).self.avatar).toBe(picture);
    expect(await avatarStore.keys()).toEqual([hash]);
    vi.restoreAllMocks();
    await core.writeOwnAvatar(replacement);
    expect(await avatarStore.keys()).toEqual([replacementHash]);
  } finally {
    vi.restoreAllMocks();
    await peer.close();
  }
});

it.each([
  ["wrong picture", "data:image/png;base64,AQ=="],
  ["malformed picture", "data:image/png;base64,bad!"],
  ["oversize", `data:image/png;x;base64,${"A".repeat(PROFILE_AVATAR_MAX_BYTES - 20)}`],
])("drops a %s reply before storage", async (_case, data) => {
  const world = buildWorld(["nancy", "sluggo"], (transport, name) => name !== "nancy" ? transport : ({
    ...transport,
    onStream: (handler) => transport.onStream((peer, stream) => handler(peer, {
      ...stream,
      send(bytes) {
        const message = decodeWire(bytes);
        return stream.send(message?.type === "haruspex:avatar" ? encodeWire({ ...message, data }) : bytes);
      },
    })),
  }));
  const { nancy, sluggo } = world.peers;
  try {
    await sluggo.addFriend(nancy.key);
    await world.network.settle();
    const pending = (await nancy.snapshot()).requests.incoming[0];
    await nancy.respondToRequest(pending.id, "accept");
    await settleScenario(world.env);
    await world.cores.nancy.writeOwnAvatar(picture);
    await settleScenario(world.env);
    const snapshot = await sluggo.snapshot();
    expect(snapshot.findings.map(({ code }) => code)).toContain("avatar_invalid");
    const person = snapshot.friends.groups[0].friends[0].person;
    expect(person.avatar).toBeUndefined();
    expect(person.avatarPending).toBe(true);
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("fetches a picture learned from a profile push before any hello", async () => {
  const { peers: { nancy, sluggo }, cores, network, env } = buildWorld(["nancy", "sluggo"],
    (transport) => ({ ...transport, subscribeReachable: undefined }));
  try {
    await sluggo.addFriend(nancy.key);
    await settleScenario(env);
    await nancy.respondToRequest((await nancy.snapshot()).requests.incoming[0].id, "accept");
    await settleScenario(env);
    network.setOnline(sluggo.key, false);
    await cores.nancy.writeOwnAvatar(picture);
    await settleScenario(env);
    network.setOnline(sluggo.key, true);
    await nancy.profile.update({ name: "with a picture" });
    await settleScenario(env);
    expect((await sluggo.snapshot()).friends.groups[0].friends[0].person).toMatchObject({
      name: "with a picture", avatar: picture,
    });
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});

it("serves only the current own hash to an admitted public audience and never advertises it to a stranger", async () => {
  const world = buildWorld(["nancy", "sluggo"]);
  const { nancy, sluggo } = world.peers;
  try {
    const tx = await world.stores.nancy.begin();
    const { policy } = await tx.load(scopeFor(nancy.key, []));
    await tx.apply(claimlessDecision([{
      op: "upsert", record: { kind: "social_policy", record: {
        ...policy, rev: policy.rev + 1, profile: { disclosure: [{ audience: "stranger", fields: ["avatar"] }] },
      } },
    }]).delta);
    await tx.commit();
    await world.cores.nancy.writeOwnAvatar(picture);
    const dial = await world.network.transportFor(sluggo.key).dial(nancy.key);
    if (!dial.ok) throw new Error("could not connect probe");
    try {
      const { stream } = dial;
      const read = stream.frames()[Symbol.asyncIterator]();
      await stream.send(new TextEncoder().encode(JSON.stringify({
        type: "hello", v: 1, nodeId: sluggo.key, avatarBlobId: 7,
        capabilities: { browse: "knock", features: AVATAR_FEATURES, profileRevision: 7 },
      })));
      const first = await read.next();
      const greeting = decodeWire(first.value);
      expect(greeting?.type).toBe("hello-ok");
      expect(greeting).not.toHaveProperty("avatarBlobId");
      expect(greeting).not.toHaveProperty("capabilities.profileRevision");
      for (const [requested, expected] of [[hash, picture], [avatarHash("data:image/png;base64,AQ=="), null]] as const) {
        await stream.send(encodeWire({ type: "haruspex:avatar-request", v: 1, hash: requested }));
        const reply = await read.next();
        expect(decodeWire(reply.value)).toEqual({ type: "haruspex:avatar", v: 1, hash: requested, data: expected });
      }
    } finally { dial.stream.close(); }
    await settleScenario(world.env);
    expect((await nancy.snapshot()).findings.map(({ code }) => code)).toEqual(["avatar_invalid"]);
  } finally {
    await Promise.all([nancy.close(), sluggo.close()]);
  }
});
