import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { SocialDelta, SocialSnapshot, SocialStore } from "../core/contracts.js";
import { createIndexedDbSocialStore } from "./idb.js";
import { createMemorySocialStore } from "./memory.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import { RecordIdSchema, UnixMillisSchema } from "../core/primitives.js";

// friend-edge removal is soft deletion in every store: an upsert with deleted_at set and the
// revision bumped, or the equivalent tombstone operation; the row stays and reads show it.
// the rust conformance suite runs the same cases against its stores.

const owner = `ed25519-v1:${"a".repeat(64)}` as PeerKey;
let databaseCount = 0;

function emptySnapshot(): SocialSnapshot {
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

const stores: readonly { name: string; create: () => SocialStore }[] = [
  { name: "memory", create: () => createMemorySocialStore(emptySnapshot()) },
  {
    name: "indexeddb",
    create: () => createIndexedDbSocialStore(`social-store-edges-${databaseCount++}`, emptySnapshot()),
  },
];

function edge(id: string, peer: PeerKey, patch: Record<string, unknown> = {}) {
  return friendEdgeSchema().parse({
    id,
    rev: 0,
    updated_at: 1,
    deleted_at: null,
    v: 1,
    peer_key: peer,
    peer_key_status: "resolved",
    iroh_node_id: null,
    status: "accepted",
    direction: "inbound",
    alias: null,
    tags: [],
    card: null,
    last_seen_at: null,
    created_at: 1,
    ext: {},
    ...patch,
  });
}

type EdgeRecord = ReturnType<typeof edge>;

function upsert(record: EdgeRecord): SocialDelta["operations"][number] {
  return { op: "upsert", record: { kind: "friend_edge", record } };
}

function tombstone(id: string, expectedRev: number, deletedAt: number): SocialDelta["operations"][number] {
  return {
    op: "tombstone",
    record_kind: "friend_edge",
    id: RecordIdSchema.parse(id),
    expected_rev: expectedRev,
    deleted_at: UnixMillisSchema.parse(deletedAt),
  };
}

async function apply(store: SocialStore, operations: SocialDelta["operations"][number][]): Promise<void> {
  const transaction = await store.begin();
  try {
    await transaction.apply({ operations, claim: null, rateWindows: [], policyTrace: [] });
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
  await transaction.commit();
}

async function load(store: SocialStore, peer: PeerKey, id: string) {
  const transaction = await store.begin();
  const snapshot = await transaction.load({
    localPeer: owner,
    peers: [owner, peer],
    recordKinds: ["friend_edge"],
    groupIds: [],
  });
  await transaction.rollback();
  const found = snapshot.edges.find((row) => row.id === id);
  if (found === undefined) throw new Error(`edge ${id} should stay readable after removal`);
  return found;
}

describe.each(stores)("friend edge soft deletion: $name store", ({ create }) => {
  it("keeps a removed edge as an upsert with deleted_at set and the revision bumped", async () => {
    const store = create();
    const peer = `ed25519-v1:${"e".repeat(64)}` as PeerKey;
    const live = edge("edge-upsert", peer);
    await apply(store, [upsert(live)]);
    const removed = edge("edge-upsert", peer, { rev: 1, updated_at: 5, deleted_at: 5 });
    await apply(store, [upsert(removed)]);
    const stored = await load(store, peer, "edge-upsert");
    expect([stored.rev, stored.updated_at, stored.deleted_at]).toEqual([1, 5, 5]);
    expect(stored.status).toBe("accepted");

    await apply(store, [upsert(removed)]);
    await expect(apply(store, [upsert(edge("edge-upsert", peer, {
      rev: 1, updated_at: 9, deleted_at: 9,
    }))])).rejects.toMatchObject({ code: "conflict" });
  });

  it("applies an explicit friend_edge tombstone with the same result", async () => {
    const store = create();
    const peer = `ed25519-v1:${"f".repeat(64)}` as PeerKey;
    await apply(store, [upsert(edge("edge-tombstone", peer))]);
    await apply(store, [tombstone("edge-tombstone", 0, 6)]);
    const stored = await load(store, peer, "edge-tombstone");
    expect([stored.rev, stored.updated_at, stored.deleted_at]).toEqual([1, 6, 6]);
    await expect(apply(store, [tombstone("edge-tombstone", 0, 7)]))
      .rejects.toMatchObject({ code: "conflict" });

    await apply(store, [upsert(edge("edge-tombstone", peer, { rev: 2, updated_at: 8 }))]);
    const revived = await load(store, peer, "edge-tombstone");
    expect([revived.rev, revived.deleted_at]).toEqual([2, null]);
  });
});
