import { afterEach, expect, it, vi } from "vitest";
import { ed25519Signer } from "../../../identity/ed25519.js";
import { DEFAULT_SOCIAL_LIMITS } from "../../../social/core/limits.js";
import { ownedGroups } from "../../../social/group/records.js";
import { castSigner, createSeqIds } from "../../../testing/peer/cast.js";
import { setupFakeIndexedDB } from "../../../testing/idb-harness.js";
import { settleScenario } from "../../../testing/peer/scenario.js";
import { buildWorld } from "../../../testing/peer/world.js";
import { createIndexedDbSocialStore } from "../../../social/store/idb.js";
import { createPeer } from "../../peer.js";
import type { GroupResult } from "../../groups.js";
import { CoreContext } from "../context.js";
import { peerCoreSnapshot } from "../ids.js";
import { decodeWire, encodeWire } from "../relay/session.js";
import { createTrace } from "../trace.js";
import { createGroups } from "./service.js";
import { signGroup } from "./wire.js";

const worlds: ReturnType<typeof buildWorld>[] = [];
afterEach(async () => {
  for (const { peers } of worlds.splice(0)) await Promise.all(Object.values(peers).map((peer) => peer.close()));
});

function world(wrap?: Parameters<typeof buildWorld>[1]) {
  const value = buildWorld(["nancy", "sluggo"], wrap);
  worlds.push(value);
  return value;
}

function id(result: GroupResult<string>) {
  if (!result.ok) throw new Error(result.detail);
  return result.value;
}

async function befriend({ peers: { nancy, sluggo }, env }: ReturnType<typeof world>) {
  expect(await nancy.addFriend(sluggo.key)).toMatchObject({ ok: true });
  await settleScenario(env);
  const request = (await sluggo.snapshot()).requests.incoming.find(({ person }) => person.id === nancy.key);
  expect(await sluggo.respondToRequest(request!.id, "accept")).toMatchObject({ ok: true });
  await settleScenario(env);
}

it("reports missing groups for all commands and rejects invalid cards without writing", async () => {
  const { peers: { nancy, sluggo } } = world();
  expect(await nancy.groups.create("   ")).toMatchObject({ ok: false, reason: "invalid_card" });
  expect(await nancy.groups.create("garden", { accent: 0.5 })).toMatchObject({ ok: false, reason: "invalid_card" });
  expect(await Reflect.apply(nancy.groups.respondToInvite, undefined, ["invite", "leave"]))
    .toMatchObject({ ok: false, reason: "invalid_answer" });
  const { groups } = nancy;
  for (const result of await Promise.all([
    groups.rename("missing", "garden"), groups.invite("missing", sluggo.key),
    groups.removeMember("missing", sluggo.key), groups.delete("missing"),
    groups.respondToInvite("missing", "decline"), groups.leave("missing"),
  ])) expect(result).toMatchObject({ ok: false, reason: "not_found" });
  expect((await nancy.snapshot()).groups).toEqual({ owned: [], memberOf: [], invites: [] });
});

it("does not write an invite when the direct peer does not negotiate groups", async () => {
  const current = world((transport, name) => name !== "sluggo" ? transport : {
    ...transport,
    onStream: (handler) => transport.onStream((from, stream) => handler(from, {
      ...stream,
      send: (frame) => {
        const reply = decodeWire(frame);
        return stream.send(reply?.type === "hello-ok"
          ? encodeWire({ ...reply, capabilities: { browse: "knock" } }) : frame);
      },
    })),
  });
  const { peers: { nancy, sluggo } } = current;
  await befriend(current);
  const group = id(await nancy.groups.create("garden"));
  expect(await nancy.groups.invite(group, sluggo.key)).toMatchObject({ ok: false, reason: "unsupported" });
  expect((await nancy.snapshot()).groups.owned[0].pendingInvites).toHaveLength(0);
  expect((await sluggo.snapshot()).groups.invites).toHaveLength(0);
});

it("reopens group records from IndexedDB and surfaces conflicting record ids", async () => {
  setupFakeIndexedDB();
  const { network, clock } = world();
  const signer = castSigner("nancy");
  const snapshot = peerCoreSnapshot(signer.key);
  const open = () => createPeer({
    identity: { key: signer.key, card: { displayName: "nancy", bio: "" } }, signer,
    store: createIndexedDbSocialStore("groups-reopen", snapshot),
    transport: network.transportFor(signer.key), clock, ids: createSeqIds("test"),
  });
  const first = open();
  try {
    expect(await first.groups.create("garden", { description: "a seed swap" })).toMatchObject({ ok: true });
  } finally {
    await first.close();
  }
  const second = open();
  try {
    expect((await second.snapshot()).groups.owned).toMatchObject([{ name: "garden", description: "a seed swap" }]);
    expect(await second.groups.create("same record id")).toMatchObject({ ok: false, reason: "failed" });
    expect((await second.snapshot()).groups.owned).toHaveLength(1);
  } finally {
    await second.close();
  }
});

it("updates subscribers when invitations and membership change", async () => {
  const current = world();
  const { peers: { nancy, sluggo }, env } = current;
  await befriend(current);
  const changed = vi.fn();
  const stop = sluggo.subscribe(changed);
  const group = id(await nancy.groups.create("garden"));
  const invite = id(await nancy.groups.invite(group, sluggo.key));
  await settleScenario(env);
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  changed.mockClear();
  expect(await nancy.groups.invite(group, sluggo.key)).toMatchObject({ ok: false, reason: "already_invited" });
  expect(await sluggo.groups.respondToInvite(invite, "accept")).toEqual({ ok: true });
  await settleScenario(env);
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  expect(await nancy.groups.invite(group, sluggo.key)).toMatchObject({ ok: false, reason: "already_member" });
  expect((await sluggo.snapshot()).groups.memberOf[0]).not.toHaveProperty("members");
  stop();
});

it("keeps a group member without granting group messages or shares after unfriend", async () => {
  const current = world();
  const { peers: { nancy, sluggo }, env } = current;
  await befriend(current);
  const group = id(await nancy.groups.create("garden"));
  const invite = id(await nancy.groups.invite(group, sluggo.key));
  await settleScenario(env);
  expect(await sluggo.groups.respondToInvite(invite, "accept")).toEqual({ ok: true });
  await settleScenario(env);
  expect(await nancy.manageFriend(sluggo.key, "remove")).toEqual({ ok: true });
  await settleScenario(env);
  expect((await nancy.snapshot()).groups.owned[0].members).toHaveLength(1);
  expect(await sluggo.groups.leave(group)).toMatchObject({ ok: false, reason: "not_a_friend" });
  expect(await nancy.shares.send({
    recipients: [{ kind: "group", group }], appId: "garden",
    summary: { title: "seed" }, payloadRef: { target: "app", url: "garden://seed" },
  })).toMatchObject({ ok: false, reason: "not_a_friend" });
  await nancy.groups.rename(group, "new garden");
  await settleScenario(env);
  expect((await sluggo.snapshot()).groups.memberOf[0].name).toBe("garden");
});

// 64 groups and 32 signed invitations can exceed the default timeout under full-suite load.
it("enforces the group and outgoing pending limits and lists newest items first", async () => {
  const { groups: MAX_GROUPS, pendingInvites: MAX_PENDING_INVITES } = DEFAULT_SOCIAL_LIMITS;
  const current = world();
  const { peers: { nancy, sluggo }, clock, env } = current;
  await befriend(current);
  for (let index = 0; index < MAX_GROUPS; index++) {
    if (index % 6 === 0) {
      clock.advance(60_000);
      await settleScenario(env);
    } else clock.advance(1);
    const group = id(await nancy.groups.create(`garden ${index}`));
    if (index <= MAX_PENDING_INVITES) {
      const result = await nancy.groups.invite(group, sluggo.key);
      if (index === MAX_PENDING_INVITES) {
        expect(result).toMatchObject({ ok: false, reason: "limit_reached", limit: "pendingInvites", max: 32, current: 32 });
      } else expect(result.ok).toBe(true);
    }
  }
  expect(await nancy.groups.create("one too many"))
    .toMatchObject({ ok: false, reason: "limit_reached", limit: "groups", max: 64, current: 64 });
  expect((await nancy.snapshot()).groups.owned.map(({ name }) => name))
    .toEqual(Array.from({ length: MAX_GROUPS }, (_, index) => `garden ${MAX_GROUPS - 1 - index}`));
  expect((await sluggo.snapshot()).groups.invites.map(({ group }) => group.name))
    .toEqual(Array.from({ length: MAX_PENDING_INVITES }, (_, index) => `garden ${MAX_PENDING_INVITES - 1 - index}`));
}, 20_000);

it("does not invite an extra member once the owner's roster is full", async () => {
  const current = world();
  const { peers: { nancy, sluggo }, stores, clock } = current;
  await befriend(current);
  const members = Array.from({ length: DEFAULT_SOCIAL_LIMITS.groupMembers }, (_, index) =>
    ed25519Signer(new Uint8Array(32).fill(index)).key);
  const tx = await stores.nancy.begin();
  await ownedGroups.put(tx, { groupId: "full", card: { name: "garden" }, members, pending: [] }, clock.now());
  await tx.commit();
  expect(await nancy.groups.invite("full", sluggo.key))
    .toMatchObject({ ok: false, reason: "limit_reached", limit: "groupMembers", max: 256, current: 256 });
  expect((await nancy.snapshot()).groups.owned[0].members).toHaveLength(256);
});

it("rechecks the friend edge when a previously negotiated stream carries a signed invitation", async () => {
  const current = world();
  const { peers: { nancy, sluggo }, stores, clock, network } = current;
  await befriend(current);
  const receiver = createGroups(new CoreContext({
    identity: { key: sluggo.key, card: { displayName: "sluggo", bio: "" } },
    store: stores.sluggo, clock, ids: createSeqIds("test"), signer: castSigner("sluggo"),
    transport: network.transportFor(sluggo.key),
  }, createTrace(clock)));
  const body = {
    type: "haruspex:group-invite", v: 1, invite_id: "invite", group_id: "group", card: { name: "garden" },
  } as const;
  const wrongTarget = await signGroup(castSigner("nancy"), nancy.key, body);
  await receiver.receive(nancy.key, nancy.key, encodeWire(wrongTarget));
  expect((await receiver.read()).invites).toHaveLength(0);
  const wrongDevice = await signGroup(castSigner("sluggo"), sluggo.key, body);
  await receiver.receive(nancy.key, nancy.key, encodeWire(wrongDevice));
  expect((await receiver.read()).invites).toHaveLength(0);
  expect(await sluggo.manageFriend(nancy.key, "block")).toEqual({ ok: true });
  const invitation = await signGroup(castSigner("nancy"), sluggo.key, body);
  await receiver.receive(nancy.key, nancy.key, encodeWire(invitation));
  expect((await receiver.read()).invites).toHaveLength(0);
});
