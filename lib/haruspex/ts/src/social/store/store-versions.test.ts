import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import type { PeerKey } from "../../identity/index.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { SocialDelta, SocialSnapshot, SocialStore } from "../core/contracts.js";
import { createIndexedDbSocialStore } from "./idb.js";
import { createMemorySocialStore } from "./memory.js";
import { defaultSocialPolicy } from "../policy/validate.js";
import { RecordIdSchema, UnixMillisSchema } from "../core/primitives.js";

// a build must not rewrite a record whose `v` is above what it supports: it reads the record as
// unsupported, refuses to write it, and never deletes it. the rust conformance suite runs the
// same cases against its stores.

const owner = `ed25519-v1:${"a".repeat(64)}` as PeerKey;
const currentPeer = `ed25519-v1:${"1".repeat(64)}` as PeerKey;
const futurePeer = `ed25519-v1:${"2".repeat(64)}` as PeerKey;
let databaseCount = 0;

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

function snapshotWith(edges: SocialSnapshot["edges"]): SocialSnapshot {
  return {
    localPeer: owner,
    policy: defaultSocialPolicy(),
    edges,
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

const stores: readonly { name: string; create: (snapshot: SocialSnapshot) => SocialStore }[] = [
  { name: "memory", create: (snapshot) => createMemorySocialStore(snapshot) },
  {
    name: "indexeddb",
    create: (snapshot) => createIndexedDbSocialStore(`social-store-versions-${databaseCount++}`, snapshot),
  },
];

type Operation = SocialDelta["operations"][number];

function upsert(record: ReturnType<typeof edge>): Operation {
  return { op: "upsert", record: { kind: "friend_edge", record } };
}

async function apply(store: SocialStore, operations: Operation[]): Promise<void> {
  const transaction = await store.begin();
  try {
    await transaction.apply({ operations, claim: null, rateWindows: [], policyTrace: [] });
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
  await transaction.commit();
}

async function load(store: SocialStore, peer: PeerKey) {
  const transaction = await store.begin();
  try {
    return await transaction.load({ localPeer: owner, peers: [owner, peer], recordKinds: ["friend_edge"], groupIds: [] });
  } finally {
    await transaction.rollback();
  }
}

const unsupported = { code: "unsupported_version" };

describe.each(stores)("record versions: $name store", ({ create }) => {
  it("refuses to write a record above the supported version", async () => {
    const store = create(snapshotWith([]));
    await expect(apply(store, [upsert(edge("future-new", currentPeer, { v: 2 }))])).rejects.toMatchObject(unsupported);
    expect((await load(store, currentPeer)).edges).toEqual([]);

    await apply(store, [upsert(edge("current", currentPeer))]);
    expect((await load(store, currentPeer)).edges.map((row) => row.id)).toEqual(["current"]);
  });

  it("reads a stored record above the supported version as unsupported and leaves it alone", async () => {
    const store = create(snapshotWith([edge("future-row", futurePeer, { v: 2, rev: 3 })]));
    await expect(load(store, futurePeer)).rejects.toMatchObject(unsupported);
    expect((await load(store, currentPeer)).edges).toEqual([]);

    await expect(apply(store, [upsert(edge("future-row", futurePeer, { v: 1, rev: 4, updated_at: 9 }))]))
      .rejects.toMatchObject(unsupported);
    await expect(apply(store, [{
      op: "tombstone",
      record_kind: "friend_edge",
      id: RecordIdSchema.parse("future-row"),
      expected_rev: 3,
      deleted_at: UnixMillisSchema.parse(9),
    }])).rejects.toMatchObject(unsupported);

    await apply(store, [upsert(edge("unrelated", currentPeer))]);
    await expect(load(store, futurePeer)).rejects.toMatchObject(unsupported);
    expect((await load(store, currentPeer)).edges.map((row) => row.id)).toEqual(["unrelated"]);
  });
});
