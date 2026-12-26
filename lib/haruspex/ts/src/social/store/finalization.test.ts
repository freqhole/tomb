import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { cast } from "../../testing/peer/cast.js";
import { peerCoreSnapshot } from "../../peer/core/ids.js";
import { DecisionSchema, type OpaqueSocialRecord, type SocialStore } from "../core/contracts.js";
import { RecordIdSchema, UnixMillisSchema } from "../core/primitives.js";
import { createIndexedDbSocialStore } from "./idb.js";
import { createMemorySocialStore } from "./memory.js";

const snapshot = peerCoreSnapshot(cast.nancy.key);
let databases = 0;
const adapters: readonly [string, () => SocialStore][] = [
  ["memory", () => createMemorySocialStore(snapshot)],
  ["indexeddb", () => createIndexedDbSocialStore(`finalization-${databases++}`, snapshot)],
];
const limits = { maxBytes: 1024, maxDepth: 8 };
const original: OpaqueSocialRecord = {
  recordKind: "inbox_item",
  id: RecordIdSchema.parse("item"),
  revision: 1,
  updatedAt: UnixMillisSchema.parse(1),
  deletedAt: null,
  version: 1,
  value: { state: "received" },
};
const updated: OpaqueSocialRecord = {
  ...original, revision: 2, updatedAt: UnixMillisSchema.parse(2), value: { state: "processed" },
};
const decision = DecisionSchema.parse({
  delta: {
    operations: [],
    claim: { id: "claim", target: "social/request/finalization", decision: "accept", decidedAt: 2 },
    rateWindows: [{ peer: cast.sluggo.key, attempts: [2] }],
    policyTrace: [],
  },
  effects: [],
});

describe.each(adapters)("opaque finalization (%s)", (_, open) => {
  async function seed() {
    const store = open();
    const tx = await store.begin();
    await tx.compareExchangeOpaque(original.recordKind, original.id, null, original, limits);
    await tx.claimFirstWins(decision);
    await tx.commit();
    return store;
  }

  it("persists opaque updates, the decision and its delta together", async () => {
    const store = await seed();
    const tx = await store.begin();
    await tx.compareExchangeOpaque(updated.recordKind, updated.id, original.revision, updated, limits);
    const result = await tx.applyAndFinalize(decision.delta.claim!.id, []);
    await tx.commit();

    const read = await store.begin();
    expect(await read.loadOpaque(updated.recordKind, updated.id, limits)).toEqual(updated);
    expect(await read.loadClaim(decision.delta.claim!.id)).toEqual({ state: "finalized", result });
    expect((await read.load({
      localPeer: cast.nancy.key, peers: [cast.sluggo.key], recordKinds: [], groupIds: [],
    })).rateWindows).toEqual([{ peer: cast.sluggo.key, attempts: [2] }]);
    await read.rollback();
  });

  it("does not finalize or overwrite opaque records after a concurrent commit", async () => {
    const store = await seed();
    const stale = await store.begin();
    await stale.compareExchangeOpaque(updated.recordKind, updated.id, original.revision, updated, limits);
    const winner = await store.begin();
    await winner.commit();
    await expect(async () => {
      await stale.applyAndFinalize(decision.delta.claim!.id, []);
      await stale.commit();
    }).rejects.toMatchObject({ code: "conflict" });
    await stale.rollback();

    const read = await store.begin();
    expect(await read.loadOpaque(original.recordKind, original.id, limits)).toEqual(original);
    expect(await read.loadClaim(decision.delta.claim!.id)).toEqual({ state: "pending", decision });
    await read.rollback();
  });
});
