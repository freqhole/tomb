import { describe, expect, it } from "vitest";

import { ed25519Signer } from "../../identity/ed25519.js";
import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { SocialSnapshot, SocialStore } from "../../social/core/contracts.js";
import type { ContactProfile } from "../../social/profile/contact-profile.js";
import { defaultSocialPolicy } from "../../social/policy/validate.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import { createManualClock } from "../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../testing/peer/loopback.js";
import { createMemoryDeviceOpStore } from "../memory.js";
import type { DeviceOpStore } from "../ops.js";
import { deriveDeviceSet } from "../replay/index.js";
import { createGenesis, createRemoveKey } from "../statement.js";
import { exportLinkBundle, importLinkBundle, type LinkBundleImport } from "./bundle.js";
import { linkNewDevice, type ExistingDeviceOptions } from "./existing.js";
import { MAX_BUNDLE_EDGES } from "./messages.js";
import { decodeLink, encodeLink, linkHello, linkSender } from "./wire.js";
import { awaitLink } from "./new-device.js";
import { createOffer, OFFER_TTL_MS } from "./offer.js";

const signer = (byte: number) => ed25519Signer(new Uint8Array(32).fill(byte));
const [existingKey, newKey, stranger, friend] = [signer(1), signer(2), signer(3), signer(4)];
const profile: ContactProfile = { name: "ada", bio: null, avatar: null, accent: 3 };

function snapshot(localPeer: PeerKey, edges: SocialSnapshot["edges"] = []): SocialSnapshot {
  return {
    localPeer, policy: defaultSocialPolicy(), edges, pendingRequests: [], outboundRequests: [], relayedRequests: [],
    relayedOutcomes: [], rateWindows: [], relayItems: [], appGrants: [], groupMemberships: null,
  };
}

const friendEdge = friendEdgeSchema().parse({
  id: "edge-friend", rev: 7, updated_at: 5, deleted_at: null, v: 1, peer_key: friend.key, peer_key_status: "resolved",
  iroh_node_id: null, status: "accepted", direction: "outbound", alias: "bo", tags: ["band"], card: null,
  last_seen_at: null, created_at: 1, ext: {},
});

async function edges(store: SocialStore, local: PeerKey) {
  const tx = await store.begin();
  const loaded = await tx.load({ localPeer: local, peers: [local, friend.key], recordKinds: ["friend_edge"], groupIds: [] });
  await tx.rollback();
  return loaded.edges;
}

async function world() {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const existingOps = createMemoryDeviceOpStore();
  await existingOps.put(existingKey.key, [await createGenesis(existingKey)]);
  const newOps = createMemoryDeviceOpStore();
  const existingSocial = createMemorySocialStore(snapshot(existingKey.key, [friendEdge]));
  const newSocial = createMemorySocialStore(snapshot(newKey.key));
  const offer = createOffer({ key: newKey.key, now: clock.now(), random: (length) => new Uint8Array(length).fill(9) });
  const imported: LinkBundleImport[] = [];
  const fresh = awaitLink({
    clock, signer: newKey, offer, ops: newOps,
    importBundle: async (bundle) => { imported.push(await importLinkBundle(newSocial, bundle, newKey.key)); },
  });
  // the test's stand-in for the peer core's intake: one listener, handing each hello to the current side.
  const intake = { side: fresh };
  network.transportFor(newKey.key).onStream((from, stream) => {
    void (async () => {
      const frames = stream.frames()[Symbol.asyncIterator]();
      const next = await frames.next();
      const hello = next.done ? undefined : decodeLink(next.value);
      if (hello?.type === "hello") await intake.side.accept(from, stream, hello, frames);
      else await stream.close();
    })();
  });
  const sides: { idle(): Promise<void> }[] = [fresh];
  const link = (options: Partial<ExistingDeviceOptions> = {}) => {
    const side = linkNewDevice({
      transport: network.transportFor(options.signer?.key ?? existingKey.key), clock, signer: existingKey,
      identity: existingKey.key, ops: existingOps, offer,
      bundle: () => exportLinkBundle(existingSocial, {
        localPeer: existingKey.key, peers: [existingKey.key, friend.key], recordKinds: [], groupIds: [],
      }, profile),
      ...options,
    });
    sides.push(side);
    return side;
  };
  const settle = async () => {
    for (let round = 0; round < 8; round++) {
      await network.settle();
      for (const side of sides) await side.idle();
    }
  };
  const untouched = async () => {
    expect(await newOps.identities()).toEqual([]);
    expect(await existingOps.list(existingKey.key)).toHaveLength(1);
    expect(await edges(newSocial, newKey.key)).toEqual([]);
  };
  return { clock, network, existingOps, newOps, newSocial, offer, fresh, intake, link, settle, imported, untouched };
}

async function linked() {
  const env = await world();
  const existing = env.link();
  await env.settle();
  existing.confirm(true);
  env.fresh.confirm(true);
  await env.settle();
  return { ...env, existing };
}

const phases = (...sides: { state(): { phase: string; reason?: string } }[]) =>
  sides.map((side) => [side.state().phase, side.state().reason]);

describe("device link over the loopback", () => {
  it("link-two-devices: both users confirm and the new device holds the same set and the bundle", async () => {
    const env = await world();
    const heads = (await deriveDeviceSet(existingKey.key, await env.existingOps.list(existingKey.key))).heads;
    const existing = env.link();
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["comparing_code", undefined], ["comparing_code", undefined]]);
    expect(existing.words()).toHaveLength(4);
    expect(env.fresh.words()).toEqual(existing.words());

    existing.confirm(true);
    env.fresh.confirm(true);
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["done", undefined], ["done", undefined]]);

    const there = await deriveDeviceSet(existingKey.key, await env.existingOps.list(existingKey.key));
    const here = await deriveDeviceSet(existingKey.key, await env.newOps.list(existingKey.key));
    expect(here).toEqual(there);
    expect(here.devices.map(({ key, status }) => [key, status]))
      .toEqual([[existingKey.key, "active"], [newKey.key, "active"]]);
    const add = (await env.newOps.list(existingKey.key)).find((op) => op.statement.kind === "add_key")!;
    expect(add.statement.deps).toEqual(heads);
    expect(await edges(env.newSocial, newKey.key)).toEqual([friendEdge]);
    expect(env.imported).toEqual([{ imported: 1, skipped: 0, profile }]);
  });

  it.each(["existing", "new"] as const)("wrong-code-refused: the %s user says no and nothing is stored", async (who) => {
    const env = await world();
    const existing = env.link();
    await env.settle();
    (who === "existing" ? env.fresh : existing).confirm(true);
    (who === "existing" ? existing : env.fresh).confirm(false);
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["failed", "wrong_code"], ["failed", "wrong_code"]]);
    await env.untouched();
  });

  it("expired-code-refused: the offer runs out while the users compare", async () => {
    const env = await world();
    const existing = env.link();
    await env.settle();
    env.clock.advance(OFFER_TTL_MS);
    await env.settle();
    existing.confirm(true);
    env.fresh.confirm(true);
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["failed", "expired"], ["failed", "expired"]]);
    await env.untouched();
  });

  it("expired-code-refused: a dial after the expiry is answered expired", async () => {
    const env = await world();
    env.clock.advance(OFFER_TTL_MS + 1);
    const existing = env.link();
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["failed", "expired"], ["failed", "expired"]]);
    await env.untouched();
  });

  it("offer-reuse-refused: a second request with the same nonce is refused", async () => {
    const env = await linked();
    const otherOps = createMemoryDeviceOpStore();
    await otherOps.put(stranger.key, [await createGenesis(stranger)]);
    const second = env.link({ signer: stranger, identity: stranger.key, ops: otherOps });
    await env.settle();
    expect(phases(second, env.fresh)).toEqual([["failed", "unreachable"], ["done", undefined]]);
    expect(await otherOps.list(stranger.key)).toHaveLength(1);
  });

  it("gate-refuses: a refused approval fails unauthorized and changes nothing", async () => {
    const env = await world();
    const asked: unknown[] = [];
    const existing = env.link({ gate: { approve: (context) => { asked.push(context); return Promise.resolve(false); } } });
    await env.settle();
    existing.confirm(true);
    env.fresh.confirm(true);
    await env.settle();
    expect(asked).toEqual([{ identity: existingKey.key, newKey: newKey.key, words: existing.words() }]);
    expect(phases(existing, env.fresh)).toEqual([["failed", "unauthorized"], ["failed", "unauthorized"]]);
    await env.untouched();
  });

  it("remove-device-afterwards: the existing device removes the linked one and both replicas agree", async () => {
    const env = await linked();
    const set = await deriveDeviceSet(existingKey.key, await env.existingOps.list(existingKey.key));
    const removal = await createRemoveKey(existingKey.key, existingKey, newKey.key, set.heads, env.clock.now());
    for (const store of [env.existingOps, env.newOps]) await store.put(existingKey.key, [removal]);
    for (const store of [env.existingOps, env.newOps]) {
      const after = await deriveDeviceSet(existingKey.key, await store.list(existingKey.key));
      expect(after.devices.map(({ key, status }) => [key, status]))
        .toEqual([[existingKey.key, "active"], [newKey.key, "removed"]]);
    }
  });

  it("stranger-message-dropped: only the authenticated counterparty moves the ceremony", async () => {
    const env = await world();
    const existing = env.link();
    await env.settle();
    const dialed = await env.network.transportFor(stranger.key).dial(newKey.key);
    if (!dialed.ok) throw new Error("stranger should reach the new device");
    const forged = { type: "haruspex:link-confirm", v: 1, nonce: env.offer.nonce, ok: false } as const;
    await dialed.stream.send(encodeLink(forged));
    await env.settle();
    expect(env.fresh.state()).toMatchObject({ phase: "comparing_code", peer: existingKey.key });
    expect(env.fresh.state().remote).toBeUndefined();

    existing.confirm(true);
    env.fresh.confirm(true);
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["done", undefined], ["done", undefined]]);
  });
});

describe("device link sanity checks", () => {
  it("an existing device that is not active in its own set fails unauthorized", async () => {
    const env = await world();
    const existing = env.link({ ops: createMemoryDeviceOpStore() as DeviceOpStore });
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["failed", "unauthorized"], ["showing_offer", undefined]]);
  });

  it("an offered key the set already knows is refused before dialing", async () => {
    const env = await linked();
    const again = env.link();
    await env.settle();
    expect(again.state()).toMatchObject({ phase: "failed", reason: "refused" });
    expect(await env.existingOps.list(existingKey.key)).toHaveLength(2);
  });

  it("an acceptance that does not verify under the offered key fails bad_offer", async () => {    const env = await world();
    const impostor = awaitLink({
      clock: env.clock, signer: stranger, offer: env.offer, ops: env.newOps, importBundle: () => Promise.resolve(),
    });
    env.intake.side = impostor;
    const existing = env.link();
    await env.settle();
    existing.confirm(true);
    impostor.confirm(true);
    await env.settle();
    await impostor.idle();
    expect(phases(existing, impostor)).toEqual([["failed", "bad_offer"], ["failed", "bad_offer"]]);
    await env.untouched();
  });

  it("an operation set that does not hold the new key fails unauthorized and stores nothing", async () => {
    const env = await world();
    const dialed = await env.network.transportFor(existingKey.key).dial(newKey.key);
    if (!dialed.ok) throw new Error("the new device should listen");
    const peer = linkSender(dialed.stream);
    const { nonce } = env.offer;
    const genesis = await createGenesis(existingKey);
    await peer.send(linkHello(existingKey.key, "hello"));
    await peer.send({ type: "haruspex:link-request", v: 1, nonce, identity: existingKey.key, existingKey: existingKey.key });
    await peer.send({ type: "haruspex:link-confirm", v: 1, nonce, ok: true });
    await env.settle();
    env.fresh.confirm(true);
    await env.settle();
    await peer.send({ type: "haruspex:link-add", v: 1, nonce, statement: {
      identity: existingKey.key, kind: "add_key", key: newKey.key, by: existingKey.key, deps: [genesis.id], at: env.clock.now(),
    } });
    await env.settle();
    expect(phases(env.fresh)).toEqual([["receiving", undefined]]);
    await peer.send({ type: "haruspex:link-done", v: 1, nonce, ops: [genesis], bundle: { profile: null, friendEdges: [], settings: null } });
    await env.settle();
    expect(env.fresh.state()).toMatchObject({ phase: "failed", reason: "unauthorized" });
    await env.untouched();
  });

  it("a bundle over the edge bound fails too_large before dialing", async () => {
    const env = await world();
    const many = Array.from({ length: MAX_BUNDLE_EDGES + 1 }, (_, index) => ({ id: `edge-${index}` }));
    const existing = env.link({ bundle: () => Promise.resolve({ profile: null, friendEdges: many, settings: null }) });
    await env.settle();
    expect(phases(existing, env.fresh)).toEqual([["failed", "too_large"], ["showing_offer", undefined]]);
  });

  it("an import skips records that fail validation and keeps the rest", async () => {
    const store = createMemorySocialStore(snapshot(newKey.key));
    const result = await importLinkBundle(store, {
      profile: { name: 7 }, friendEdges: [friendEdge, { ...friendEdge, id: "edge-bad", status: "unknown" }], settings: null,
    }, newKey.key);
    expect(result).toEqual({ imported: 1, skipped: 2, profile: null });
    expect(await edges(store, newKey.key)).toEqual([friendEdge]);
  });
});
