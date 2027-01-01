import { describe, expect, it } from "vitest";

import { base64url } from "../../../identity/foundation/base64url.js";
import { decodeFriendzMessage } from "../../../protocol/codec.js";
import { encodeRequesterKnockOutcomeV1 } from "../../../protocol/client/requester-knock.js";
import { putProofBytes, relayHeaderAad, retractProofBytes } from "../../../relay/id.js";
import type { RelayMessage } from "../../../relay/messages.js";
import { MAX_RELAY_PAYLOAD_BYTES } from "../../../relay/messages.js";
import { DEFAULT_RELAY_POLICY, type RelayLocator } from "../../../relay/ports.js";
import { createMemoryKnockStore } from "../../../knock/memory.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { PROFILE_AVATAR_MAX_BYTES } from "../../../social/profile/profile.js";
import { statementBytes } from "../../../social/request/origin.js";
import { friendOutcomeBody, friendRequestBody } from "../../../social/request/wire.js";
import { cast, castSigner } from "../../../testing/peer/cast.js";
import { runScenario, settleScenario } from "../../../testing/peer/scenario.js";
import type { CastName } from "../../../testing/peer/types.js";
import { buildAddressWorld, buildWorld } from "../../../testing/peer/world.js";
import { signGroup } from "../groups/wire.js";
import { bindingFor } from "../proof.js";
import { friendPayload } from "./payload.js";
import { decodeWire, encodeWire, type WireMessage } from "./session.js";

const DAY_MS = 86_400_000;

async function friendsWithRollo(world: ReturnType<typeof buildWorld>, name: CastName) {
  await runScenario({
    name: "setup",
    cast: ["rollo", name],
    steps: [
      { peer: "rollo", do: "addFriend", args: { to: name } },
      { settle: true },
      { peer: name, do: "acceptRequest", args: { from: "rollo" } },
      { settle: true },
    ],
  }, world.env);
}

/** what `from` hears back from rollo after handing it `message`, with or without agreeing on relay-items first. */
async function toRollo(world: ReturnType<typeof buildWorld>, from: CastName, message: RelayMessage, agree = true) {
  const dialed = await world.network.transportFor(cast[from].key).dial(cast.rollo.key);
  if (!dialed.ok) throw new Error("rollo is unreachable");
  const acks: WireMessage[] = [];
  if (agree) {
    const version = message.type === "haruspex:relay-info" ? 2 : 1;
    await dialed.stream.send(encodeWire({
      type: "hello", v: 1, nodeId: cast[from].key, capabilities: { browse: "knock", features: { "relay-items": version } },
    }));
  }
  await dialed.stream.send(encodeWire(message));
  if (agree) {
    for await (const frame of dialed.stream.frames()) {
      const reply = decodeWire(frame);
      if (reply?.type === "haruspex:relay-ack" || reply?.type === "haruspex:relay-removed" ||
          reply?.type === "haruspex:relay-limits") {
        acks.push(reply);
        break;
      }
    }
  }
  dialed.stream.close();
  await world.network.settle();
  return acks;
}

async function signedRequest(world: ReturnType<typeof buildWorld>, signer: CastName, app?: string): Promise<RelayMessage> {
  const now = world.clock.now();
  const decoded = decodeFriendzMessage(friendRequestBody({
    from: cast.nancy.key,
    introduction: { name: "nancy", bio: null, accent: null, message: "hi", avatar: null, via: null, vouchedBy: null },
    requestId: "nancy-request-1",
    sentAt: now,
    expiresAt: now + 30 * DAY_MS,
  }));
  if (decoded.kind !== "core") throw new Error("not a core message");
  const binding = bindingFor(cast.nancy.key, cast.sluggo.key, decoded.message, now);
  if (binding === undefined) throw new Error("not a friend message");
  const signature = await castSigner(signer).sign(statementBytes(binding));
  return {
    type: "haruspex:relay-put",
    v: 1,
    kind: "haruspex:friend-request",
    target: cast.sluggo.key,
    payload: base64url(friendPayload(binding, signature)),
    ...(app !== undefined && { app }),
  };
}

/** rollo hosts garden, where nancy holds a member role and sluggo none. */
function gardenWorld(members: readonly CastName[] = ["nancy"]) {
  return buildAddressWorld<CastName>(["rollo", "nancy", "sluggo"], undefined, {
    nancy: { apps: { garden: { name: "garden", relay: "rollo" } } },
  }, (name) => name !== "rollo" ? {} : {
    adminAuthority: {
      withResource: async (resource, run) => resource.kind === "app" && resource.id === "garden"
        ? run({
          identity: cast.rollo.key,
          roleOf: async (identity) => members.some(member => cast[member].key === identity) ? "member" : null,
          dispatch: { dispatchOrThrow: async () => { throw new Error("unused"); } },
        })
        : undefined,
    },
  }) as ReturnType<typeof buildWorld>;
}

describe("app relay provider state", () => {
  it("advertises only discoverable hosted apps to friends and strangers", async () => {
    const world = buildWorld(["rollo", "nancy", "sluggo"], undefined, {
      rollo: { apps: { garden: { name: "garden", relay: "rollo" }, books: { name: "books", relay: "rollo" } } },
    });
    try {
      await settleScenario(world.env);
      await friendsWithRollo(world, "nancy");
      expect(await world.peers.rollo.apps.update("garden", { visibility: "invite_only" })).toEqual({ ok: true });
      for (const from of ["nancy", "sluggo"] as const) {
        expect(await toRollo(world, from, { type: "haruspex:relay-info", v: 2 })).toMatchObject([
          { type: "haruspex:relay-limits", apps: ["books"] },
        ]);
      }
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });

  it("keeps choice off through provider stop, return, re-registration and key refresh", async () => {
    const world = buildWorld(["rollo", "sluggo", "nancy"], undefined, {
      rollo: { apps: { garden: { name: "garden", relay: "rollo" } } },
      nancy: { apps: { garden: { name: "garden", relay: "rollo" } } },
    });
    try {
      await settleScenario(world.env);
      expect(await world.peers.nancy.apps.setRelayUse("garden", "off")).toEqual({ ok: true });
      expect(await world.peers.nancy.apps.list()).toMatchObject({
        ok: true,
        value: [{ id: "garden", relayUse: "off" }],
      });

      await world.peers.nancy.apps.remove("garden");
      await world.peers.nancy.apps.register({ id: "garden", name: "garden", relay: { key: cast.rollo.key } });
      await world.cores.nancy.refresh();
      expect(await world.peers.nancy.apps.list()).toMatchObject({
        ok: true,
        value: [{ id: "garden", relayUse: "off", relay: { key: cast.rollo.key } }],
      });

      await world.peers.nancy.apps.remove("garden");
      await world.peers.nancy.apps.register({ id: "garden", name: "garden", relay: { key: cast.sluggo.key } });
      await world.cores.nancy.refresh();
      await world.peers.nancy.apps.list();
      expect((await world.peers.nancy.apps.list())).toMatchObject({
        ok: true,
        value: [{ id: "garden", relayUse: "off", relay: { key: cast.sluggo.key } }],
      });
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });

  it("binds accepted consent and refreshes only from authoritative relay replies", async () => {
    const world = buildWorld(["rollo", "nancy"], undefined, {
      rollo: { apps: { garden: { name: "garden", relay: "rollo" } }, reachability: "friends" },
      nancy: { apps: { garden: { name: "garden", relay: "rollo" } } },
    });
    const nancy = world.peers.nancy;
    try {
      expect(await nancy.apps.register({ id: "garden", name: "garden" })).toEqual({ ok: true });
      const request = await nancy.apps.request("garden", {
        read: [{ kind: "dataset", name: "profile" }], write: [],
      }, "offline messages", cast.rollo.key);
      if (!request.ok) throw new Error("consent request failed");
      expect((await nancy.snapshot()).access?.consent).toMatchObject([{ relay: true }]);
      expect(await nancy.apps.grant(request.value.id, { access: "full" })).toEqual({ ok: true });
      await settleScenario(world.env);
      expect(await nancy.apps.list()).toMatchObject({
        ok: true, value: [{ id: "garden", relay: { key: cast.rollo.key, provides: true, checkedAt: world.clock.now() } }],
      });

      const checkedAt = world.clock.now();
      world.clock.advance(1);
      world.network.setOnline(cast.rollo.key, false);
      await world.cores.nancy.refresh();
      expect(await nancy.apps.list()).toMatchObject({
        ok: true, value: [{ relay: { provides: true, checkedAt } }],
      });

      world.network.setOnline(cast.rollo.key, true);
      await world.cores.nancy.refresh();
      expect(await nancy.apps.list()).toMatchObject({ ok: true, value: [{ relay: { provides: true } }] });
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });

  it("does not treat an unrestricted app reply as a per-app provider check", async () => {
    const world = buildWorld(["rollo", "nancy"]);
    try {
      await world.peers.nancy.apps.register({
        id: "garden", name: "garden", relay: { key: cast.rollo.key },
      });
      await world.cores.nancy.refresh();
      const apps = await world.peers.nancy.apps.list();
      expect(apps.ok && apps.value[0]?.relay).toEqual({ key: cast.rollo.key, provides: false });
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });

  it("binds an app relay after an accepted matching knock outcome", async () => {
    const world = buildAddressWorld(["rollo", "nancy"], undefined, {
      rollo: { apps: { garden: { name: "garden", relay: "rollo" } }, reachability: "friends" },
      nancy: { apps: { garden: { name: "garden", relay: "rollo" } } },
    }, () => ({ knockStore: createMemoryKnockStore() }));
    const nancy = world.peers.nancy;
    try {
      await friendsWithRollo(world as ReturnType<typeof buildWorld>, "nancy");
      await nancy.apps.register({ id: "garden", name: "garden" });
      world.network.setOnline(cast.rollo.key, false);
      await nancy.access.knockForApp("garden", cast.rollo.key, {
        kind: "resource", resourceId: "garden",
      });
      const pending = (await nancy.snapshot()).access?.knocksOut[0];
      if (!pending) throw new Error("expected a pending app knock");

      world.network.setOnline(cast.rollo.key, true);
      const dialed = await world.network.transportFor(cast.rollo.key).dial(cast.nancy.key);
      if (!dialed.ok) throw new Error("nancy is unreachable");
      await dialed.stream.send(encodeWire(encodeRequesterKnockOutcomeV1({
        knockId: pending.id, status: "accepted", app: "garden",
      })));
      dialed.stream.close();
      await settleScenario(world.env);

      expect(await nancy.apps.list()).toMatchObject({
        ok: true, value: [{ relay: { key: cast.rollo.key, provides: true } }],
      });
    } finally {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
    }
  });
});

describe("holding items for members", () => {

  it("omits the inline avatar and the unsigned apps hint from the relayed payload", async () => {
    const prefix = "data:abc;base64,";
    const avatar = prefix + "AAAA".repeat((PROFILE_AVATAR_MAX_BYTES - prefix.length) / 4);
    const decoded = decodeFriendzMessage({
      ...friendRequestBody({
        from: cast.nancy.key,
        introduction: { name: "nancy", bio: null, accent: null, message: "hi", avatar, via: null, vouchedBy: null },
        requestId: "request",
        sentAt: 1,
        expiresAt: 2,
      }),
      apps: ["local-demo"],
    });
    if (decoded.kind !== "core") throw new Error("not a core message");
    const binding = bindingFor(cast.nancy.key, cast.sluggo.key, decoded.message, 1);
    if (!binding) throw new Error("not a friend request");
    const signature = await castSigner("nancy").sign(statementBytes(binding));
    const payload = friendPayload(binding, signature);
    expect(payload.length).toBeLessThanOrEqual(MAX_RELAY_PAYLOAD_BYTES);
    const json = new TextDecoder().decode(payload);
    expect(json).not.toContain(avatar);
    expect(json).not.toContain("local-demo");
  });

  it("stores a signed request under its signed deadline and refuses a forged one", async () => {
    const world = gardenWorld(["nancy", "sluggo"]);
    const forged = await toRollo(world, "nancy", await signedRequest(world, "fritzi", "garden"));
    expect(forged).toEqual([]);
    expect(await world.held.rollo.forTarget(cast.sluggo.key, 20)).toHaveLength(0);

    const put = await toRollo(world, "nancy", await signedRequest(world, "nancy", "garden"));
    expect(put).toMatchObject([{ result: "stored" }]);
    const [item] = await world.held.rollo.forTarget(cast.sluggo.key, 20);
    expect(item).toMatchObject({ from: cast.nancy.key, handedBy: cast.nancy.key, expiresAt: world.clock.now() + 30 * DAY_MS });
    expect(await toRollo(world, "nancy", await signedRequest(world, "nancy", "garden"))).toMatchObject([{ result: "duplicate" }]);
  });

  it("holds a first request 7 days for a target with no role here", async () => {
    const world = gardenWorld();
    expect(await toRollo(world, "nancy", { ...await signedRequest(world, "nancy", "garden"), v: 2 }))
      .toMatchObject([{ result: "stored", granted_ttl_ms: 7 * DAY_MS }]);
    const [item] = await world.held.rollo.forTarget(cast.sluggo.key, 20);
    expect(item).toMatchObject({ expiresAt: world.clock.now() + 7 * DAY_MS });
  });

  it("holds an answer from a device with no role only for a requester with a role here", async () => {
    const outcome = async (world: ReturnType<typeof buildWorld>) => {
      const now = world.clock.now();
      const decoded = decodeFriendzMessage(friendOutcomeBody({
        from: cast.sluggo.key, outcome: "accepted", profile: null, requestId: "nancy-request-1",
        resolvedAt: now, requestDeadline: now + 30 * DAY_MS,
      }));
      if (decoded.kind !== "core") throw new Error("not a core message");
      const binding = bindingFor(cast.sluggo.key, cast.nancy.key, decoded.message, now);
      if (binding === undefined) throw new Error("not a friend message");
      const signature = await castSigner("sluggo").sign(statementBytes(binding));
      return {
        type: "haruspex:relay-put", v: 1, kind: "haruspex:friend-outcome", target: cast.nancy.key,
        payload: base64url(friendPayload(binding, signature)), app: "garden",
      } satisfies RelayMessage;
    };
    const member = gardenWorld();
    expect(await toRollo(member, "sluggo", await outcome(member))).toMatchObject([{ result: "stored" }]);
    expect(await member.held.rollo.forTarget(cast.nancy.key, 20)).toMatchObject([{ from: cast.sluggo.key }]);
    const stranger = gardenWorld([]);
    expect(await toRollo(stranger, "sluggo", await outcome(stranger)))
      .toMatchObject([{ result: "refused", reason: "not_a_member" }]);
  });


  it("refuses an unknown kind, and serves nothing on a stream without agreement", async () => {
    const world = buildWorld(["rollo", "nancy", "sluggo"]);
    await friendsWithRollo(world, "nancy");
    const opaque: RelayMessage = { type: "haruspex:relay-put", v: 1, kind: "app:note", target: cast.sluggo.key, payload: "aGk" };
    expect(await toRollo(world, "nancy", opaque, false)).toHaveLength(0);
    expect((await world.peers.rollo.snapshot()).findings.map((item) => item.code)).toContain("relay_not_agreed");
    expect(await toRollo(world, "nancy", opaque)).toMatchObject([{ result: "refused", reason: "kind_not_allowed" }]);
    // a sealed join request is held only under the authority's delegation of this relay hub.
    expect(await toRollo(world, "nancy", {
      ...opaque, kind: "haruspex:admission", suite: "x25519-hkdf-sha256-aes128gcm",
    })).toMatchObject([{ result: "refused", reason: "bad_proof" }]);
    expect(await world.held.rollo.forTarget(cast.sluggo.key, 20)).toHaveLength(0);
  });

  it("holds a sealed kind under its row for a member of a named hosted app, granting its default ttl", async () => {
    const world = gardenWorld();
    const sealed: RelayMessage = {
      type: "haruspex:relay-put", v: 2, kind: "haruspex:mls", suite: "mls-1", target: cast.sluggo.key, payload: "aGk",
    };
    expect(await toRollo(world, "nancy", sealed)).toMatchObject([{ result: "refused", reason: "app_not_allowed" }]);
    expect(await toRollo(world, "nancy", { ...sealed, app: "books" })).toMatchObject([{ result: "refused", reason: "app_not_allowed" }]);
    expect(await toRollo(world, "sluggo", { ...sealed, app: "garden", target: cast.nancy.key }))
      .toMatchObject([{ result: "refused", reason: "not_a_member" }]);
    expect(await toRollo(world, "nancy", { ...sealed, app: "garden" }))
      .toMatchObject([{ v: 2, result: "stored", granted_ttl_ms: 30 * DAY_MS }]);
    expect(await world.held.rollo.forTarget(cast.sluggo.key, 20)).toMatchObject([{ kind: "haruspex:mls", suite: "mls-1" }]);
  });

  it("verifies slot retracts and consumes their sequence", async () => {
    const world = buildWorld(["rollo", "nancy"]);
    try {
      const store = world.held.rollo;
      const target = `locator:${"01".repeat(32)}` as RelayLocator;
      const now = world.clock.now();
      const item = {
        id: "backup", kind: "haruspex:backup", target, from: cast.nancy.key, handedBy: cast.nancy.key,
        payload: new Uint8Array([1]), expiresAt: (now + DAY_MS) as UnixMillis, receivedAt: now, suite: "key-1", slot: "latest",
      };
      expect(await store.bindAndPut(item, { writePub: cast.nancy.key, seq: 1 }, DEFAULT_RELAY_POLICY))
        .toEqual({ kind: "stored" });
      const bytes = retractProofBytes({ relay: cast.rollo.key, locator: target, seq: 2 });
      const retract = async (signer: CastName): Promise<RelayMessage> => ({
        type: "haruspex:relay-retract", v: 2, kind: item.kind, target, slot: "latest",
        proof: { seq: 2, sig: await castSigner(signer).sign(bytes) },
      });
      expect(await toRollo(world, "nancy", await retract("fritzi"))).toMatchObject([{ removed: 0 }]);
      expect(await store.slot(item.kind, target)).toMatchObject({ seq: 1 });
      expect(await toRollo(world, "nancy", await retract("nancy"))).toMatchObject([{ removed: 1 }]);
      expect(await store.slot(item.kind, target)).toMatchObject({ writePub: cast.nancy.key, seq: 2 });
      expect(await toRollo(world, "nancy", await retract("nancy"))).toMatchObject([{ removed: 0 }]);
      expect(await store.bindAndPut(item, { writePub: cast.nancy.key, seq: 1 }, DEFAULT_RELAY_POLICY))
        .toEqual({ kind: "refused", reason: "slot_conflict" });
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });

  it("expires an old binding before verifying a new first-bind put", async () => {
    const world = gardenWorld();
    try {
      const store = world.held.rollo;
      const target = `locator:${"02".repeat(32)}` as RelayLocator;
      const now = world.clock.now();
      const item = {
        id: "old", kind: "haruspex:backup", target, from: cast.nancy.key, handedBy: cast.nancy.key,
        payload: new Uint8Array([1]), expiresAt: (now + 10) as UnixMillis, receivedAt: now, suite: "key-1", slot: "latest",
      };
      expect(await store.bindAndPut(item, { writePub: cast.nancy.key, seq: 1 }, DEFAULT_RELAY_POLICY))
        .toEqual({ kind: "stored" });
      world.clock.advance(10);
      const payload = new Uint8Array([2]);
      const signer = castSigner("fritzi");
      const header = relayHeaderAad({ suite: item.suite, kind: item.kind, target, slot: item.slot });
      const sig = await signer.sign(putProofBytes({
        relay: cast.rollo.key, headerAad: header, payload, seq: 1, writePub: signer.key,
      }));
      expect(await toRollo(world, "nancy", {
        type: "haruspex:relay-put", v: 2, kind: item.kind, target, suite: item.suite,
        slot: item.slot, payload: base64url(payload), proof: { seq: 1, write_pub: signer.key, sig },
      })).toMatchObject([{ result: "stored" }]);
      expect(await store.slot(item.kind, target)).toMatchObject({ writePub: signer.key, seq: 1 });
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });

  it("does not hold unsealed group messages from friends", async () => {
    const world = buildWorld(["rollo", "nancy", "sluggo"]);
    try {
      await friendsWithRollo(world, "nancy");
      const invite = await signGroup(castSigner("nancy"), cast.sluggo.key, {
        type: "haruspex:group-invite", v: 1, invite_id: "invite", group_id: "group", card: { name: "garden" },
      });
      expect(await toRollo(world, "nancy", {
        type: "haruspex:relay-put", v: 1, kind: invite.type, target: cast.sluggo.key, payload: base64url(encodeWire(invite)),
      })).toMatchObject([{ result: "refused", reason: "kind_not_allowed" }]);
      expect(await world.held.rollo.forTarget(cast.sluggo.key, 20)).toHaveLength(0);
    } finally {
      await Promise.all(Object.values(world.peers).map((peer) => peer.close()));
    }
  });
});
