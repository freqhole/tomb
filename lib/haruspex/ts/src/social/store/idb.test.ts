import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { createIndexedDbSocialStore } from "./idb.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import { parsePeerKey } from "../../identity/index.js";
import { RecordIdSchema, RequestIdSchema, UnixMillisSchema } from "../core/primitives.js";
import { outboundRequestSchema, pendingRequestSchema } from "../core/model.js";
import {
  DecisionSchema,
  socialSnapshotSchema,
  type OpaqueSocialRecord,
  type SocialSnapshot,
} from "../core/contracts.js";
import {
  createIndexedDbSocialStore as createPreviousReleaseSocialStore,
} from "../../testing/social/idb.v2.fixture.js";
import { appGrantRecordFromWire, grantsFromRecords } from "../access/grant.js";
import type { SocialOwner } from "../core/owner.js";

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

function openLegacyV2Database(name: string, version = 2): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("social_snapshot", { keyPath: "localPeer" });
      db.createObjectStore("social_claims", { keyPath: "id" });
      db.createObjectStore("social_meta", { keyPath: "localPeer" });
      db.createObjectStore("social_claim_targets", { keyPath: "target" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("legacy open failed"));
  });
}

function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("transaction failed"));
  });
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("request failed"));
  });
}

function appGrant() {
  return appGrantRecordFromWire({
    id: "grant-1",
    rev: 0,
    updated_at: 1,
    deleted_at: null,
    v: 1,
    ext: {},
    extra: {},
    app: "calendar",
    scopes: [{ scope: { kind: "dataset", name: "friends" }, verb: "write" }],
    granted_at: 1,
    expires_at: null,
  });
}

describe("IndexedDB social adapter", () => {
  it("preserves opaque rows across the frozen previous-release v2 reader, commit, and finalizer", async () => {
    const databaseName = "social-idb-v2-writer-compatibility-test";
    const limits = { maxBytes: 4096, maxDepth: 8 };
    const stored: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("v2-compatible-item"),
      revision: 1,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { payload: { message: "preserve" }, state: "received" },
    };
    const currentStore = createIndexedDbSocialStore(databaseName, snapshot());
    const insert = await currentStore.begin();
    await insert.compareExchangeOpaque("inbox_item", stored.id, null, stored, limits);
    await insert.commit();
    expect(() => socialSnapshotSchema().parse({
      ...snapshot(),
      opaqueRecords: { version: 1, records: [stored] },
    })).toThrow();

    const previousStore = createPreviousReleaseSocialStore(databaseName, snapshot());
    const previousCommit = await previousStore.begin();
    expect(await previousCommit.load({
      localPeer,
      peers: [],
      recordKinds: [],
      groupIds: [],
    })).toEqual(snapshot());
    await previousCommit.commit();

    const claimId = RecordIdSchema.parse("v2-finalize-claim");
    const decision = DecisionSchema.parse({
      delta: {
        operations: [],
        claim: {
          id: claimId,
          target: "social/request/v2-finalize",
          decision: "accept",
          decidedAt: 2,
        },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    });
    const claimStarter = await previousStore.begin();
    await claimStarter.claimFirstWins(decision);
    await claimStarter.rollback();
    const finalizer = await previousStore.begin();
    await finalizer.applyAndFinalize(claimId, []);

    const reload = await currentStore.begin();
    expect(await reload.loadOpaque("inbox_item", stored.id, limits)).toEqual(stored);
    expect((await reload.loadClaim(claimId))?.state).toBe("finalized");
    await reload.rollback();
  });

  it("uses shared owner metadata to reject a stale previous-release v2 writer", async () => {
    const databaseName = "social-idb-v2-concurrent-writer-test";
    const limits = { maxBytes: 4096, maxDepth: 8 };
    const original: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("v2-concurrent-item"),
      revision: 1,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { state: "received" },
    };
    const store = createIndexedDbSocialStore(databaseName, snapshot());
    const insert = await store.begin();
    await insert.compareExchangeOpaque("inbox_item", original.id, null, original, limits);
    await insert.commit();

    const previousStore = createPreviousReleaseSocialStore(databaseName, snapshot());
    const staleCommit = await previousStore.begin();
    const staleClaimId = RecordIdSchema.parse("v2-stale-finalize-claim");
    const decision = DecisionSchema.parse({
      delta: {
        operations: [],
        claim: {
          id: staleClaimId,
          target: "social/request/v2-stale-finalize",
          decision: "accept",
          decidedAt: 2,
        },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    });
    const claimStarter = await previousStore.begin();
    await claimStarter.claimFirstWins(decision);
    await claimStarter.rollback();
    const staleFinalize = await previousStore.begin();

    const next: OpaqueSocialRecord = {
      ...original,
      revision: 2,
      updatedAt: UnixMillisSchema.parse(2),
      value: { state: "processed" },
    };
    const current = await store.begin();
    await current.compareExchangeOpaque("inbox_item", next.id, original.revision, next, limits);
    await current.commit();

    await expect(staleCommit.commit())
      .rejects.toMatchObject({ code: "conflict" });
    await staleCommit.rollback();
    await expect(staleFinalize.applyAndFinalize(staleClaimId, []))
      .rejects.toMatchObject({ code: "conflict" });
    await staleFinalize.rollback();

    const reload = await store.begin();
    expect(await reload.loadOpaque("inbox_item", next.id, limits)).toEqual(next);
    expect((await reload.loadClaim(staleClaimId))?.state).toBe("pending");
    await reload.rollback();
  });

  it("moves previously stored inline opaque rows without dropping their bodies", async () => {
    const databaseName = "social-idb-inline-opaque-compatibility-test";
    const limits = { maxBytes: 4096, maxDepth: 8 };
    const stored: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("inline-opaque-item"),
      revision: 3,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { payload: { message: "preserve old inline body" }, state: "received" },
    };
    const legacyDatabase = await openLegacyV2Database(databaseName);
    const seed = legacyDatabase.transaction(["social_snapshot", "social_meta"], "readwrite");
    seed.objectStore("social_snapshot").put({
      ...snapshot(),
      opaqueRecords: { version: 1, records: [stored] },
    });
    seed.objectStore("social_meta").put({ localPeer, version: 4 });
    await transactionComplete(seed);
    legacyDatabase.close();

    const store = createIndexedDbSocialStore(databaseName, snapshot());
    const read = await store.begin();
    expect(await read.loadOpaque("inbox_item", stored.id, limits)).toEqual(stored);
    await read.commit();

    const migrated = await store.begin();
    expect(await migrated.loadOpaque("inbox_item", stored.id, limits)).toEqual(stored);
    await migrated.rollback();
  });

  it.each([
    ["future payload version", { payload: { version: 2, records: [] } }],
    ["unknown row field", { future: true }],
  ])("fails closed on a %s reserved opaque row", async (_case, patch) => {
    const databaseName = `social-idb-invalid-opaque-row-${String(_case).replaceAll(" ", "-")}`;
    const stored: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("invalid-reserved-row-item"),
      revision: 1,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { state: "received" },
    };
    const store = createIndexedDbSocialStore(databaseName, snapshot());
    const write = await store.begin();
    await write.compareExchangeOpaque(
      "inbox_item",
      stored.id,
      null,
      stored,
      { maxBytes: 1024, maxDepth: 8 },
    );
    await write.commit();

    const db = await openLegacyV2Database(databaseName, 4);
    const tx = db.transaction("social_snapshot", "readwrite");
    const key = `\u0000freqhole:social:opaque:v1:${localPeer}`;
    const row = await idbRequest(tx.objectStore("social_snapshot").get(key)) as
      Record<string, unknown>;
    tx.objectStore("social_snapshot").put({ ...row, ...patch });
    await transactionComplete(tx);
    db.close();

    await expect(store.begin()).rejects.toMatchObject({ code: "corrupt_record" });
  });

  it("persists opaque records under stable account owners across peer-key rotation", async () => {
    const rotatedPeerResult = parsePeerKey(
      "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    if (!rotatedPeerResult.ok) throw new Error("invalid rotated test peer key");
    const rotatedPeer = rotatedPeerResult.peer_key;
    const owner: SocialOwner = {
      kind: "account",
      accountId: "e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4",
    };
    const databaseName = "social-idb-account-owner-rotation-test";
    const limits = { maxBytes: 4096, maxDepth: 16 };
    const stored: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("inbox-item-1"),
      revision: 3,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { payload: { message: "opaque" }, state: "received" },
    };
    const legacy: OpaqueSocialRecord = {
      ...stored,
      id: RecordIdSchema.parse("legacy-peer-item"),
      value: { payload: { message: "legacy" }, state: "received" },
    };
    const legacyStore = createIndexedDbSocialStore(databaseName, snapshot());
    const legacyWrite = await legacyStore.begin();
    await legacyWrite.compareExchangeOpaque("inbox_item", legacy.id, null, legacy, limits);
    await legacyWrite.commit();

    const accountStore = createIndexedDbSocialStore(
      databaseName,
      snapshot(),
      undefined,
      owner,
    );
    const write = await accountStore.begin();
    await write.compareExchangeOpaque("inbox_item", stored.id, null, stored, limits);
    await write.commit();

    const rotatedStore = createIndexedDbSocialStore(
      databaseName,
      snapshot(rotatedPeer),
      undefined,
      owner,
    );
    const rotatedRead = await rotatedStore.begin();
    const rotatedSnapshot = await rotatedRead.load({
      localPeer: rotatedPeer,
      peers: [],
      recordKinds: [],
      groupIds: [],
    });
    expect(rotatedSnapshot.localPeer).toBe(rotatedPeer);
    expect(await rotatedRead.loadOpaque("inbox_item", stored.id, limits)).toEqual(stored);
    await rotatedRead.commit();

    const anotherAccountStore = createIndexedDbSocialStore(
      databaseName,
      snapshot(),
      undefined,
      {
        kind: "account",
        accountId: "6b1a3b8f-bbba-4af2-8f00-937f4e3a9c11",
      },
    );
    const anotherAccountRead = await anotherAccountStore.begin();
    expect(await anotherAccountRead.loadOpaque("inbox_item", stored.id, limits)).toBeNull();
    await anotherAccountRead.rollback();

    const legacyRead = await legacyStore.begin();
    expect(await legacyRead.loadOpaque("inbox_item", legacy.id, limits)).toEqual(legacy);
    expect(await legacyRead.loadOpaque("inbox_item", stored.id, limits)).toBeNull();
    await legacyRead.rollback();
  });

  it("uses expected revisions for opaque item updates and retains tombstones", async () => {
    const store = createIndexedDbSocialStore("social-idb-opaque-cas-test", snapshot());
    const limits = { maxBytes: 1024, maxDepth: 8 };
    const original: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("item-cas"),
      revision: 1,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { state: "received", immutable: { sender: "peer-a" } },
    };
    const insert = await store.begin();
    await insert.compareExchangeOpaque("inbox_item", original.id, null, original, limits);
    await insert.commit();

    const transition = await store.begin();
    await expect(
      transition.compareExchangeOpaque("inbox_item", original.id, null, original, limits),
    ).rejects.toMatchObject({ code: "conflict" });
    const tombstone: OpaqueSocialRecord = {
      ...original,
      revision: 2,
      updatedAt: UnixMillisSchema.parse(2),
      deletedAt: UnixMillisSchema.parse(2),
    };
    await transition.compareExchangeOpaque(
      "inbox_item",
      original.id,
      original.revision,
      tombstone,
      limits,
    );
    await transition.commit();

    const reload = await store.begin();
    expect(await reload.loadOpaque("inbox_item", original.id, limits)).toEqual(tombstone);
    expect(await reload.listOpaque("inbox_item", limits)).toEqual([tombstone]);
    await reload.rollback();
  });

  it("allows a saturated initial opaque revision but rejects its transition atomically", async () => {
    const store = createIndexedDbSocialStore("social-idb-opaque-overflow-test", snapshot());
    const limits = { maxBytes: 1024, maxDepth: 8 };
    const saturated: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("item-saturated"),
      revision: Number.MAX_SAFE_INTEGER,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { state: "received" },
    };
    const insert = await store.begin();
    await insert.compareExchangeOpaque("inbox_item", saturated.id, null, saturated, limits);
    await insert.commit();

    const transition = await store.begin();
    await expect(
      transition.compareExchangeOpaque(
        "inbox_item",
        saturated.id,
        saturated.revision,
        { ...saturated, deletedAt: UnixMillisSchema.parse(2) },
        limits,
      ),
    ).rejects.toMatchObject({ code: "corrupt_record" });
    await transition.rollback();

    const reload = await store.begin();
    expect(await reload.loadOpaque("inbox_item", saturated.id, limits)).toEqual(saturated);
    await reload.rollback();
  });

  it("preserves persisted opaque rows during finalization and rejects pending opaque drafts", async () => {
    const store = createIndexedDbSocialStore("social-idb-opaque-finalize-test", snapshot());
    const limits = { maxBytes: 1024, maxDepth: 8 };
    const saved: OpaqueSocialRecord = {
      recordKind: "inbox_item",
      id: RecordIdSchema.parse("item-before-finalize"),
      revision: 1,
      updatedAt: UnixMillisSchema.parse(1),
      deletedAt: null,
      version: 1,
      value: { state: "received" },
    };
    const insert = await store.begin();
    await insert.compareExchangeOpaque("inbox_item", saved.id, null, saved, limits);
    await insert.commit();

    const claimId = RecordIdSchema.parse("finalize-opaque-preservation");
    const claim = await store.begin();
    await claim.claimFirstWins(DecisionSchema.parse({
      delta: {
        operations: [],
        claim: {
          id: claimId,
          target: "social/request/finalize-opaque-preservation",
          decision: "accept",
          decidedAt: 2,
        },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    }));
    await claim.commit();

    const finalize = await store.begin();
    await finalize.applyAndFinalize(claimId, []);
    const afterFinalize = await store.begin();
    expect(await afterFinalize.loadOpaque("inbox_item", saved.id, limits)).toEqual(saved);
    await afterFinalize.rollback();

    const pending: OpaqueSocialRecord = {
      ...saved,
      id: RecordIdSchema.parse("item-pending-finalize"),
    };
    const pendingWrite = await store.begin();
    await pendingWrite.compareExchangeOpaque("inbox_item", pending.id, null, pending, limits);
    await expect(pendingWrite.applyAndFinalize(claimId, []))
      .rejects.toMatchObject({ code: "unavailable" });
    await pendingWrite.commit();

    const afterPending = await store.begin();
    expect(await afterPending.loadOpaque("inbox_item", pending.id, limits)).toEqual(pending);
    await afterPending.rollback();
  });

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

  it("loads and revokes owner-scoped grants independently of peer filters", async () => {
    const grant = appGrant();
    const store = createIndexedDbSocialStore("social-idb-grant-scope-test", {
      ...snapshot(),
      appGrants: [grant],
    });
    const load = async (peers: (typeof localPeer)[]) => {
      const transaction = await store.begin();
      const loaded = await transaction.load({
        localPeer,
        peers,
        recordKinds: ["app_grant"],
        groupIds: [],
      });
      await transaction.rollback();
      return loaded.appGrants;
    };

    expect(await load([])).toHaveLength(1);
    expect(await load([localPeer])).toHaveLength(1);

    const revocation = await store.begin();
    await revocation.apply({
      operations: [{
        op: "tombstone",
        record_kind: "app_grant",
        id: RecordIdSchema.parse(grant.id),
        expected_rev: grant.rev,
        deleted_at: 2,
      }],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    });
    await revocation.commit();

    for (const peers of [[], [localPeer]]) {
      const revoked = await load(peers);
      expect(revoked[0]?.deleted_at).toBe(2);
      expect(grantsFromRecords(revoked)).toEqual([]);
    }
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
      peers: [localPeer],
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
