import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { ExtRegistry } from "../../record/ext_registry.js";
import {
  contactSnapshotFromIntroduction,
  ContactSnapshotSchema,
} from "../profile/contact.js";
import {
  DecisionSchema,
  SocialDeltaSchema,
  SocialScopeSchema,
  SocialRecordSchema,
  socialRecordSchema,
  socialSnapshotSchema,
  SocialSnapshotSchema,
  type SocialScope,
} from "./contracts.js";
import { createMemorySocialStore } from "../store/memory.js";
import { appGrantRecordFromWire, grantsFromRecords } from "../access/grant.js";
import {
  pendingRequestFromWire,
  relayedOutcomeFromWire,
  relayedRequestFromWire,
} from "./model.js";
import { defaultSocialPolicy } from "../policy/validate.js";

const peer = `ed25519-v1:${"a".repeat(64)}` as PeerKey;
const peer2 = `p256-v1:04${"b".repeat(128)}` as PeerKey;

function scope(overrides: Partial<SocialScope> = {}): SocialScope {
  return {
    localPeer: peer,
    peers: [peer, peer2],
    recordKinds: [
      "friend_edge", "pending_request", "outbound_request", "relayed_request",
      "relayed_outcome", "relay_queue_item", "social_policy",
    ],
    groupIds: [],
    ...overrides,
  };
}

function snapshot() {
  return SocialSnapshotSchema.parse({
    localPeer: peer,
    policy: defaultSocialPolicy(),
    edges: [],
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    groupMemberships: null,
  });
}

function pendingRequest(rev = 0) {
  return pendingRequestFromWire({
    id: "pending-1",
    rev,
    updated_at: 1,
    deleted_at: null,
    v: 1,
    request_id: "request-1",
    from_node_id: peer2,
    from_username: "alice",
    from_bio: "music",
    from_avatar_data_url: "",
    received_at: 1,
    status: "pending",
    ext: { app: { value: 1 } },
    extra: { future: true },
    future_field: "preserved",
  });
}

function appGrantWire(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  };
}

describe("portable social contracts", () => {
  it("preserves unknown social record kinds and opaque values", () => {
    const wire = {
      kind: "unknown",
      recordKind: "future.social.kind",
      record: {
        id: "future-record",
        rev: 2,
        updated_at: 7,
        deleted_at: null,
        v: 3,
        value: { opaque: ["kept", 4] },
      },
    };
    expect(SocialRecordSchema.parse(wire)).toEqual(wire);
  });
  const envelope = { id: "record-1", rev: 2, updated_at: 1, deleted_at: null, v: 1, ext: {}, extra: {} };
  const records = [
    {
      kind: "friend_edge",
      record: {
        ...envelope, peer_key: peer2, peer_key_status: "resolved", iroh_node_id: null,
        status: "pending", direction: "inbound", alias: null, tags: [], card: null, last_seen_at: null, created_at: 1,
      },
    },
    { kind: "pending_request", record: pendingRequest(2) },
    {
      kind: "outbound_request",
      record: {
        ...envelope, to: { key: peer2, card: { display_name: "", bio: "", ext: {} } },
        sent_at: 1, status: "pending",
      },
    },
    {
      kind: "relayed_request",
      record: {
        ...envelope, request_id: "request-1", from: { key: peer2 }, to: { key: peer },
        requested_at: 1, expires_at: 100,
      },
    },
    {
      kind: "relayed_outcome",
      record: {
        ...envelope, request_id: "request-1", from: { key: peer2 }, resolver: { key: peer },
        outcome: "rejected", resolved_at: 1, expires_at: 100,
      },
    },
    {
      kind: "relay_queue_item",
      record: { ...envelope, sender: peer2, target: peer, item: { namespace: "app", kind: "pointer" } },
    },
    { kind: "social_policy", record: { ...defaultSocialPolicy(), rev: 2 } },
  ].map((record) => SocialRecordSchema.parse(record));

  it.each(records)("rejects stale and equal-different $kind upserts but permits replay and higher revisions", async (record) => {
    const deltaFor = (value: unknown) => SocialDeltaSchema.parse({
      operations: [{ op: "upsert", record: value }],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    });
    const store = createMemorySocialStore(snapshot());
    const transaction = await store.begin();
    await transaction.apply(deltaFor(record));
    const before = await transaction.load(scope());
    await transaction.apply(deltaFor(structuredClone(record)));
    expect(await transaction.load(scope())).toEqual(before);

    for (const rev of [record.record.rev - 1, record.record.rev]) {
      await expect(transaction.apply(deltaFor({
        ...record,
        record: { ...record.record, rev, ext: { changed: true } },
      }))).rejects.toMatchObject({ code: "conflict", recordId: record.record.id });
      expect(await transaction.load(scope())).toEqual(before);
    }
    await transaction.commit();
    const reader = await store.begin();
    expect(await reader.load(scope())).toEqual(before);
    const newer = {
      ...record,
      record: { ...record.record, rev: record.record.rev + 1, ext: { changed: true } },
    };
    await reader.apply(deltaFor(newer));
    const after = await reader.load(scope());
    expect(after).not.toEqual(before);
    await reader.commit();
    const reread = await store.begin();
    expect(await reread.load(scope())).toEqual(after);
    await reread.rollback();
  });

  it("does not persist an earlier upsert when a later upsert has a revision conflict", async () => {
    const store = createMemorySocialStore({ ...snapshot(), pendingRequests: [pendingRequest(2)] });
    const transaction = await store.begin();
    const before = await transaction.load(scope());
    await expect(transaction.apply(SocialDeltaSchema.parse({
      operations: [
        {
          op: "upsert",
          record: { kind: "social_policy", record: { ...before.policy, rev: before.policy.rev + 1 } },
        },
        {
          op: "upsert",
          record: {
            kind: "pending_request",
            record: {
              ...pendingRequest(2),
              from: {
                key: peer2,
                card: { display_name: "replacement", bio: "music", ext: {} },
              },
            },
          },
        },
      ],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    }))).rejects.toMatchObject({ code: "conflict" });
    expect(await transaction.load(scope())).toEqual(before);
    await transaction.commit();
    const reader = await store.begin();
    expect(await reader.load(scope())).toEqual(before);
    await reader.rollback();
  });

  it("projects request introductions into contact profile snapshots without claims", () => {
    const contact = contactSnapshotFromIntroduction(peer, {
      name: "alice",
      bio: "music",
      avatar: null,
      accent: 123,
      message: "please add me",
      via: "relay",
      vouchedBy: [peer2],
    });

    expect(contact).toEqual({
      peer,
      profile: { name: "alice", bio: "music", avatar: null, accent: 123 },
    });
    expect(ContactSnapshotSchema.safeParse({
      ...contact,
      profile: { ...contact.profile, vouchedBy: [peer2] },
    }).success).toBe(false);
  });

  it("requires complete snapshot state and preserves mandatory policy context", async () => {
    const initial = snapshot();
    expect(SocialSnapshotSchema.safeParse({ ...initial, groupMemberships: undefined }).success)
      .toBe(false);

    const store = createMemorySocialStore(initial);
    const transaction = await store.begin();
    const loaded = await transaction.load(scope({ recordKinds: ["friend_edge"] }));
    expect(loaded.localPeer).toBe(peer);
    expect(loaded.policy).toEqual(initial.policy);
    expect(loaded.pendingRequests).toEqual([]);
    await transaction.rollback();
  });

  it("requires explicit scope filters and treats empty filters as no requested records", async () => {
    for (const field of ["peers", "recordKinds", "groupIds"]) {
      const incomplete: Record<string, unknown> = { ...scope() };
      delete incomplete[field];
      expect(SocialScopeSchema.safeParse(incomplete).success).toBe(false);
    }
    const initial = {
      ...snapshot(),
      pendingRequests: [pendingRequest()],
      rateWindows: [{ peer: peer2, attempts: [] }],
    };
    const store = createMemorySocialStore(initial);
    const transaction = await store.begin();
    const empty = await transaction.load(scope({ peers: [], recordKinds: [], groupIds: [] }));
    expect(empty.policy).toEqual(initial.policy);
    expect(empty.localPeer).toBe(peer);
    expect(empty.pendingRequests).toEqual([]);
    expect(empty.rateWindows).toEqual([]);
    const unrequestedPeer = await transaction.load(scope({ peers: [peer] }));
    expect(unrequestedPeer.pendingRequests).toEqual([]);
    await transaction.rollback();
  });

  it("loads relay records involving either requested endpoint without implicitly selecting the local peer", async () => {
    const other = `ed25519-v1:${"c".repeat(64)}` as PeerKey;
    const routes = [
      { id: "incoming", sender: peer2, target: peer },
      { id: "outgoing", sender: peer, target: peer2 },
      { id: "third-party", sender: peer2, target: other },
      { id: "unrequested-local", sender: other, target: peer },
      { id: "unrelated", sender: other, target: other },
    ];
    const envelope = { rev: 0, updated_at: 1, deleted_at: null, v: 1, ext: {}, extra: {} };
    const initial = SocialSnapshotSchema.parse({
      ...snapshot(),
      relayedRequests: routes.map(({ id, sender, target }) => relayedRequestFromWire({
        ...envelope, id, request_id: `request-${id}`,
        from_node_id: sender, to_node_id: target, from_username: "", from_bio: "",
        from_avatar_data_url: "", requested_at: 1, expires_at: 100,
      })),
      relayedOutcomes: routes.map(({ id, sender, target }) => relayedOutcomeFromWire({
        ...envelope, id, request_id: `request-${id}`,
        from_node_id: sender, resolver_node_id: target, outcome: "rejected",
        resolver_username: "", resolver_bio: "", resolver_avatar_data_url: "",
        resolved_at: 1, expires_at: 100,
      })),
      relayItems: routes.map(({ id, sender, target }) => ({
        ...envelope, id, sender, target, item: { namespace: "app", kind: "pointer" },
      })),
    });
    const store = createMemorySocialStore(initial);
    const transaction = await store.begin();
    const remoteScope = scope({
      peers: [peer2],
      recordKinds: ["relayed_request", "relayed_outcome", "relay_queue_item"],
    });
    const loaded = await transaction.load(remoteScope);
    const expectedIds = ["incoming", "outgoing", "third-party"];
    expect(loaded.relayedRequests.map((row) => row.id)).toEqual(expectedIds);
    expect(loaded.relayedOutcomes.map((row) => row.id)).toEqual(expectedIds);
    expect(loaded.relayItems.map((row) => row.id)).toEqual(expectedIds);

    const queueOnly = await transaction.load({ ...remoteScope, recordKinds: ["relay_queue_item"] });
    expect(queueOnly.relayItems.map((row) => row.id)).toEqual(expectedIds);
    expect(queueOnly.relayedRequests).toEqual([]);
    expect(queueOnly.relayedOutcomes).toEqual([]);
    const empty = await transaction.load({ ...remoteScope, peers: [] });
    expect(empty.relayedRequests).toEqual([]);
    expect(empty.relayedOutcomes).toEqual([]);
    expect(empty.relayItems).toEqual([]);
    await transaction.rollback();
  });

  it.each(["apply", "applyAndFinalize"] as const)(
    "keeps %s atomic after a later operation conflicts, even if the transaction commits",
    async (method) => {
      const store = createMemorySocialStore({
        ...snapshot(),
        pendingRequests: [pendingRequest()],
      });
      const transaction = await store.begin();
      const before = await transaction.load(scope());
      const delta = SocialDeltaSchema.parse({
        operations: [
          {
            op: "tombstone",
            record_kind: "pending_request",
            id: "pending-1",
            expected_rev: 0,
            deleted_at: 10,
          },
          {
            op: "tombstone",
            record_kind: "pending_request",
            id: "missing",
            expected_rev: 0,
            deleted_at: 10,
          },
        ],
        claim: null,
        rateWindows: [{ peer: peer2, attempts: [10] }],
        policyTrace: [],
      });
      let decision;
      if (method === "apply") {
        await expect(transaction.apply(delta)).rejects.toMatchObject({ code: "conflict" });
      } else {
        decision = DecisionSchema.parse({
          delta: {
            ...delta,
            claim: { id: "claim-atomic", target: "social/request/atomic", decision: "prune", decidedAt: 10 },
          },
          effects: [],
        });
        await transaction.claimFirstWins(decision);
        await expect(transaction.applyAndFinalize(decision.delta.claim!.id, []))
          .rejects.toMatchObject({ code: "conflict" });
      }
      expect(await transaction.load(scope())).toEqual(before);
      await transaction.commit();
      const reader = await store.begin();
      expect(await reader.load(scope())).toEqual(before);
      if (decision) {
        expect(await reader.loadClaim(decision.delta.claim!.id)).toEqual({
          state: "pending",
          decision,
        });
      }
      await reader.rollback();
    },
  );

  it("increments a tombstone revision and preserves all stored data", async () => {
    const store = createMemorySocialStore({
      ...snapshot(),
      pendingRequests: [pendingRequest()],
    });
    const transaction = await store.begin();
    const before = (await transaction.load(scope())).pendingRequests[0];
    await transaction.apply(SocialDeltaSchema.parse({
      operations: [{
        op: "tombstone", record_kind: "pending_request", id: before.id,
        expected_rev: before.rev, deleted_at: 10,
      }],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    }));
    expect((await transaction.load(scope())).pendingRequests[0])
      .toEqual({ ...before, rev: before.rev + 1, updated_at: 10, deleted_at: 10 });
    await transaction.commit();
    const reader = await store.begin();
    expect((await reader.load(scope())).pendingRequests[0])
      .toEqual({ ...before, rev: before.rev + 1, updated_at: 10, deleted_at: 10 });
    await reader.rollback();
  });

  it("rejects tombstone revision overflow without changing the committed record", async () => {
    const store = createMemorySocialStore({
      ...snapshot(),
      pendingRequests: [pendingRequest(Number.MAX_SAFE_INTEGER)],
    });
    const transaction = await store.begin();
    const before = await transaction.load(scope());
    await expect(transaction.apply(SocialDeltaSchema.parse({
      operations: [{
        op: "tombstone", record_kind: "pending_request", id: "pending-1",
        expected_rev: Number.MAX_SAFE_INTEGER, deleted_at: 10,
      }],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    }))).rejects.toMatchObject({ code: "corrupt_record" });
    await transaction.commit();
    const reader = await store.begin();
    expect(await reader.load(scope())).toEqual(before);
    await reader.rollback();
  });

  it("isolates updates until commit and discards them on rollback", async () => {
    const store = createMemorySocialStore(snapshot());
    const delta = SocialDeltaSchema.parse({
      operations: [],
      claim: null,
      rateWindows: [{ peer: peer2, attempts: [10] }],
      policyTrace: [],
    });

    const rolledBack = await store.begin();
    await rolledBack.apply(delta);
    await rolledBack.rollback();
    const readAfterRollback = await store.begin();
    expect((await readAfterRollback.load(scope())).rateWindows).toEqual([]);
    await readAfterRollback.rollback();

    const committed = await store.begin();
    await committed.apply(delta);
    await committed.commit();
    const readAfterCommit = await store.begin();
    expect((await readAfterCommit.load(scope({ peers: [peer2] }))).rateWindows)
      .toEqual([{ peer: peer2, attempts: [10] }]);
    await readAfterCommit.rollback();
  });

  it("passes app-selected social record bounds through snapshot validation and memory storage", async () => {
    const options = { maxBytes: 65_540 };
    const request = pendingRequestFromWire({
      id: "pending-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from_node_id: peer,
      from_username: "alice",
      from_bio: "",
      from_avatar_data_url: "",
      received_at: 1,
      status: "pending",
      ext: { pad: "x".repeat(65_530) },
      extra: {},
    }, options);
    const initial = { ...snapshot(), pendingRequests: [request] };
    expect(SocialSnapshotSchema.safeParse(initial).success).toBe(false);

    const store = createMemorySocialStore(initial, options);
    const transaction = await store.begin();
    const loaded = await transaction.load(scope());
    expect(loaded.pendingRequests).toHaveLength(1);
    expect(loaded.pendingRequests[0].ext).toEqual(request.ext);
    await transaction.rollback();
  });

  it("keeps first-wins decisions immutable and replays finalized results", async () => {
    const store = createMemorySocialStore(snapshot());
    const decision = DecisionSchema.parse({
      delta: {
        operations: [],
        claim: { id: "claim-1", target: "social/request/x", decision: "accept", decidedAt: 1 },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    });

    const first = await store.begin();
    expect(await first.claimFirstWins(decision)).toEqual({ state: "pending", decision });
    await first.commit();

    const replay = await store.begin();
    expect(await replay.claimFirstWins(decision)).toEqual({ state: "pending", decision });
    const claimId = decision.delta.claim!.id;
    const result = await replay.applyAndFinalize(claimId, []);
    await replay.commit();
    expect(result).toEqual({ decision, effectReports: [] });

    const finalizedReplay = await store.begin();
    expect(await finalizedReplay.loadClaim(claimId)).toEqual({
      state: "finalized",
      result,
    });
    expect(await finalizedReplay.applyAndFinalize(claimId, [])).toEqual(result);
    await finalizedReplay.rollback();
  });

  it("requires a durable claim before a decision can carry effects", () => {
    const effect = { id: "effect-1", kind: { type: "notify_user" } };
    const delta = {
      operations: [],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    };
    expect(() => DecisionSchema.parse({ delta, effects: [effect] })).toThrow();
    expect(DecisionSchema.parse({
      delta: {
        ...delta,
        claim: { id: "claim-1", target: "social/request/x", decision: "notify", decidedAt: 1 },
      },
      effects: [effect],
    }).effects).toEqual([effect]);
  });

  it("loads and revokes owner-scoped grants independently of peer filters", async () => {
    const grant = appGrantRecordFromWire(appGrantWire());
    const store = createMemorySocialStore({ ...snapshot(), appGrants: [grant] });
    const load = async (peers: PeerKey[]) => {
      const transaction = await store.begin();
      const loaded = await transaction.load({
        localPeer: peer,
        peers,
        recordKinds: ["app_grant"],
        groupIds: [],
      });
      await transaction.rollback();
      return loaded.appGrants;
    };

    expect(await load([])).toHaveLength(1);
    expect(await load([peer2])).toHaveLength(1);
    const excluded = await (async () => {
      const transaction = await store.begin();
      const loaded = await transaction.load({ ...scope(), recordKinds: [] });
      await transaction.rollback();
      return loaded.appGrants;
    })();
    expect(excluded).toEqual([]);

    const revocation = await store.begin();
    await revocation.apply(SocialDeltaSchema.parse({
      operations: [{
        op: "tombstone",
        record_kind: "app_grant",
        id: grant.id,
        expected_rev: grant.rev,
        deleted_at: 2,
      }],
      claim: null,
      rateWindows: [],
      policyTrace: [],
    }));
    await revocation.commit();

    for (const peers of [[], [peer2]]) {
      const revoked = await load(peers);
      expect(revoked[0]?.deleted_at).toBe(2);
      expect(grantsFromRecords(revoked)).toEqual([]);
    }
  });

  it("passes extension registries and record limits to app grant validation", () => {
    const registry = new ExtRegistry();
    registry.register({
      namespace: "calendar",
      owner: "calendar",
      version: 1,
      carriageKinds: ["social.app_grant"],
      maxBytes: 128,
      validateV1: (value) => (value as Record<string, unknown>).enabled === true,
    });
    const valid = appGrantWire({ ext: { calendar: { v: 1, enabled: true } } });
    const invalid = appGrantWire({ ext: { calendar: { v: 1, enabled: false } } });
    const options = { registry };
    expect(socialRecordSchema(options).parse({ kind: "app_grant", record: valid })).toMatchObject({
      kind: "app_grant",
    });
    expect(socialRecordSchema(options).safeParse({ kind: "app_grant", record: invalid }).success)
      .toBe(false);
    expect(socialSnapshotSchema(options).safeParse({
      ...snapshot(),
      appGrants: [valid],
    }).success).toBe(true);
    expect(socialSnapshotSchema({ ...options, maxBytes: 4 }).safeParse({
      ...snapshot(),
      appGrants: [valid],
    }).success).toBe(false);
  });

  it("rejects a competing target claim and stale memory transaction", async () => {
    const store = createMemorySocialStore(snapshot());
    const decision = (id: string) => DecisionSchema.parse({
      delta: {
        operations: [],
        claim: { id, target: "social/request/x", decision: "accept", decidedAt: 1 },
        rateWindows: [],
        policyTrace: [],
      },
      effects: [],
    });
    const first = await store.begin();
    await first.claimFirstWins(decision("claim-1"));
    await first.commit();
    const competitor = await store.begin();
    await expect(competitor.claimFirstWins(decision("claim-2"))).rejects.toMatchObject({
      code: "claim_conflict",
    });
    await competitor.rollback();

    const stale = await store.begin();
    const winner = await store.begin();
    await winner.apply(SocialDeltaSchema.parse({
      operations: [],
      claim: null,
      rateWindows: [{ peer: peer2, attempts: [1] }],
      policyTrace: [],
    }));
    await winner.commit();
    await stale.apply(SocialDeltaSchema.parse({
      operations: [],
      claim: null,
      rateWindows: [{ peer, attempts: [2] }],
      policyTrace: [],
    }));
    await expect(stale.commit()).rejects.toMatchObject({ code: "conflict" });
    await stale.rollback();
  });
});
