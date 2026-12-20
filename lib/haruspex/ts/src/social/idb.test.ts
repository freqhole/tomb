import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { createIndexedDbSocialStore } from "./idb.js";
import type { SocialSnapshot } from "./contracts.js";
import { defaultSocialPolicy } from "./policy.js";
import { parsePeerKey } from "../identity/index.js";
import { RecordIdSchema, RequestIdSchema, UnixMillisSchema } from "./primitives.js";
import { outboundRequestSchema, pendingRequestSchema } from "./model.js";
import { DecisionSchema } from "./contracts.js";

const parsedLocalPeer = parsePeerKey("ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
if (!parsedLocalPeer.ok) throw new Error("invalid test peer key");
const localPeer = parsedLocalPeer.peer_key;

function snapshot(owner = localPeer): SocialSnapshot {
  return {
    localPeer: owner,
    policy: defaultSocialPolicy(),
    edges: [],
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [],
    groupMemberships: null,
  };
}

describe("IndexedDB social adapter", () => {
  it("persists and reloads the owner snapshot", async () => {
    const store = createIndexedDbSocialStore("social-idb-persist-test", snapshot());
    const tx = await store.begin();
    const loaded = await tx.load({
      localPeer,
      peers: [],
      recordKinds: [],
      groupIds: [],
    });
    expect(loaded.localPeer).toBe(localPeer);
    await tx.commit();
  });

  it("applies multiple upserts and tombstones in one delta", async () => {
    const store = createIndexedDbSocialStore("social-idb-multi-test", snapshot());
    const tx = await store.begin();
    await tx.apply({
      operations: [
        {
          op: "upsert",
          record: {
            kind: "pending_request",
            record: pendingRequestSchema().parse({
              id: RecordIdSchema.parse("pending-1"),
              rev: 0,
              updated_at: UnixMillisSchema.parse(1),
              deleted_at: null,
              v: 1,
              ext: {},
              extra: {},
              request_id: RequestIdSchema.parse("request-1"),
              from: { key: localPeer, card: null },
              received_at: UnixMillisSchema.parse(1),
              status: "pending",
              relayed_by: null,
              expires_at: null,
              message: null,
              via: null,
              vouched_by: null,
            }),
          },
        },
        {
          op: "upsert",
          record: {
            kind: "outbound_request",
            record: outboundRequestSchema().parse({
              id: RecordIdSchema.parse("request-1"),
              rev: 0,
              updated_at: UnixMillisSchema.parse(1),
              deleted_at: null,
              v: 1,
              ext: {},
              extra: {},
              to: { key: localPeer, card: null },
              sent_at: UnixMillisSchema.parse(1),
              expires_at: null,
              status: "pending",
            }),
          },
        },
      ],
      claim: null,
      rateWindows: [{ peer: localPeer, attempts: [UnixMillisSchema.parse(1)] }],
      policyTrace: [],
    });
    await tx.commit();
    const reload = await (await store.begin()).load({
      localPeer,
      peers: [],
      recordKinds: ["pending_request", "outbound_request"],
      groupIds: [],
    });
    expect(reload.pendingRequests).toHaveLength(1);
    expect(reload.outboundRequests).toHaveLength(1);
    expect(reload.rateWindows).toHaveLength(1);
  });

  it("detects concurrent transaction commits", async () => {
    const store = createIndexedDbSocialStore("social-idb-concurrent-test", snapshot());
    const first = await store.begin();
    const second = await store.begin();
    await first.commit();
    await expect(second.commit()).rejects.toMatchObject({ code: "conflict" });
  }, 10_000);

  it("uses a consistent snapshot and version when another owner commits between reads", async () => {
    const databaseName = "social-idb-read-version-race-test";
    const store = createIndexedDbSocialStore(databaseName, snapshot());
    const seed = await store.begin();
    await seed.commit();

    const prototype = IDBDatabase.prototype;
    const originalTransaction = prototype.transaction;
    let injected = false;
    prototype.transaction = function (...args: Parameters<typeof originalTransaction>) {
      const tx = originalTransaction.apply(this, args);
      const stores = typeof args[0] === "string" ? [args[0]] : args[0];
      if (!injected && this.name === databaseName &&
          args[1] === "readonly" &&
          stores.includes("social_snapshot") && stores.includes("social_meta")) {
        injected = true;
        const concurrent = originalTransaction.call(
          this,
          ["social_snapshot", "social_meta"],
          "readwrite",
        );
        concurrent.objectStore("social_snapshot").put({
          ...snapshot(),
          rateWindows: [{ peer: localPeer, attempts: [UnixMillisSchema.parse(2)] }],
        });
        concurrent.objectStore("social_meta").put({ localPeer, version: 2 });
      }
      return tx;
    };

    try {
      const stale = await store.begin();
      expect(injected).toBe(true);
      await expect(stale.commit()).rejects.toMatchObject({ code: "conflict" });
      const reload = await store.begin();
      const current = await reload.load({
        localPeer,
        peers: [localPeer],
        recordKinds: [],
        groupIds: [],
      });
      expect(current.rateWindows).toEqual([{ peer: localPeer, attempts: [2] }]);
      await reload.rollback();
    } finally {
      prototype.transaction = originalTransaction;
    }
  });

  it("namespaces claims and target locks by local peer", async () => {
    const secondPeerResult = parsePeerKey(
      "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    if (!secondPeerResult.ok) throw new Error("invalid second test peer key");
    const secondPeer = secondPeerResult.peer_key;
    const storeA = createIndexedDbSocialStore("social-idb-owner-claims-test", snapshot());
    const storeB = createIndexedDbSocialStore(
      "social-idb-owner-claims-test",
      snapshot(secondPeer),
    );
    const makeDecision = (id: string, target: string) => DecisionSchema.parse({
      delta: {
        operations: [],
        claim: { id, target, decision: "accept", decidedAt: 1 },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    });

    const claimA = await storeA.begin();
    const claimB = await storeB.begin();
    expect(await claimA.claimFirstWins(makeDecision("shared-id", "owner-a-target")))
      .toMatchObject({ state: "pending" });
    expect(await claimB.claimFirstWins(makeDecision("shared-id", "owner-b-target")))
      .toMatchObject({ state: "pending" });
    await claimA.rollback();
    await claimB.rollback();

    const ownerA = await storeA.begin();
    const ownerB = await storeB.begin();
    await ownerA.claimFirstWins(makeDecision("owner-a", "another-shared-target"));
    await ownerB.claimFirstWins(makeDecision("owner-b", "another-shared-target"));
    await ownerA.rollback();
    await ownerB.rollback();
  });

  it("claims a target once and atomically finalizes the decision", async () => {
    const store = createIndexedDbSocialStore("social-idb-claims-test", snapshot());
    const makeDecision = (id: string) => DecisionSchema.parse({
      delta: {
        operations: [],
        claim: { id, target: "social/request/shared", decision: "accept", decidedAt: 1 },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    });
    const first = await store.begin();
    const second = await store.begin();
    const results = await Promise.allSettled([
      first.claimFirstWins(makeDecision("claim-a")),
      second.claimFirstWins(makeDecision("claim-b")),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    await first.rollback();
    await second.rollback();

    const claimOwner = results.find((result) => result.status === "fulfilled");
    if (claimOwner?.status !== "fulfilled") throw new Error("expected a winning claim");
    if (claimOwner.value.state !== "pending") throw new Error("expected a pending claim");
    const decision = claimOwner.value.decision;
    const finalizer = await store.begin();
    const finalized = await finalizer.applyAndFinalize(decision.delta.claim!.id, []);
    expect(finalized.decision).toEqual(decision);
    const replay = await store.begin();
    expect(await replay.loadClaim(decision.delta.claim!.id)).toEqual({
      state: "finalized",
      result: finalized,
    });
    await replay.rollback();
  });
});
