import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";

import { parsePeerKey } from "../../identity/index.js";
import type { SocialSnapshot } from "../core/contracts.js";
import { createIndexedDbSocialStore } from "./idb.js";
import { upgradeSocialSnapshotRow } from "./idb-upgrade.js";
import { defaultSocialPolicy } from "../policy/validate.js";

const parsed = parsePeerKey("ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
if (!parsed.ok) throw new Error("invalid test peer key");
const local = parsed.peer_key;
const friend = "ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function oldEdge(groupName: string | null) {
  return {
    id: "edge-1", rev: 2, updated_at: 5, deleted_at: null, v: 1, peer_key: friend,
    peer_key_status: "resolved", iroh_node_id: null, status: "accepted", direction: "inbound",
    alias: "pal", group_name: groupName, created_at: 1, ext: {},
  };
}

function oldSnapshot(edges: unknown[]) {
  return {
    localPeer: local, policy: defaultSocialPolicy(), edges, pendingRequests: [], outboundRequests: [],
    relayedRequests: [], relayedOutcomes: [], rateWindows: [], relayItems: [], appGrants: [],
    groupMemberships: null,
  };
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("request failed"));
  });
}

describe("friend edge shape upgrade (social database version 3)", () => {
  it("turns a group name into one tag and adds the empty card and last-seen fields", () => {
    const row = upgradeSocialSnapshotRow(oldSnapshot([oldEdge("book club"), oldEdge(null), oldEdge("   ")])) as {
      edges: Record<string, unknown>[];
    };
    expect(row.edges.map((edge) => edge.tags)).toEqual([["book club"], [], []]);
    expect(row.edges.every((edge) => !("group_name" in edge) && edge.card === null && edge.last_seen_at === null))
      .toBe(true);
  });

  it("adds a default clock without disturbing tags or opaque storage", () => {
    const edge = { ...oldEdge(null), tags: ["a"], card: null, last_seen_at: 9 };
    expect(upgradeSocialSnapshotRow({ edges: [edge] })).toMatchObject({ edges: [{ ...edge, hlc: "", origin: null }] });
    const opaque = { localPeer: "key", ownerKey: "owner", payload: { version: 1, records: [] } };
    expect(upgradeSocialSnapshotRow(opaque)).toEqual(opaque);
  });

  it("upgrades a version 2 database in place when the store opens it", async () => {
    const databaseName = "social-idb-edge-shape-upgrade-test";
    const legacy = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("social_snapshot", { keyPath: "localPeer" });
        db.createObjectStore("social_claims", { keyPath: "id" });
        db.createObjectStore("social_meta", { keyPath: "localPeer" });
        db.createObjectStore("social_claim_targets", { keyPath: "target" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const seed = legacy.transaction("social_snapshot", "readwrite");
    await idbRequest(seed.objectStore("social_snapshot").put(oldSnapshot([oldEdge("book club")])));
    legacy.close();

    const store = createIndexedDbSocialStore(databaseName, oldSnapshot([]) as unknown as SocialSnapshot);
    const tx = await store.begin();
    const loaded = await tx.load({ localPeer: local, peers: [parsePeerKeyText(friend)], recordKinds: ["friend_edge"], groupIds: [] });
    await tx.rollback();
    expect(loaded.edges).toHaveLength(1);
    expect(loaded.edges[0]).toMatchObject({
      alias: "pal", tags: ["book club"], card: null, last_seen_at: null, hlc: "", origin: null,
    });
  });
});

function parsePeerKeyText(text: string) {
  const key = parsePeerKey(text);
  if (!key.ok) throw new Error("invalid peer key");
  return key.peer_key;
}
