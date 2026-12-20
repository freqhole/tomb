import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GossipDigestPendingKnockSchema,
  type GossipDigestPendingKnock,
} from "../protocol/messages.js";
import { isKnockRelayEligible, mergeRelayedKnock, type KnockRelayFacts } from "./relay.js";
import { createIdbKnockStore } from "./store.js";

const id = "550e8400-e29b-41d4-a716-446655440000";
const entry: GossipDigestPendingKnock = {
  knockId: id,
  nodeId: "requester",
  username: "alice",
  message: "please",
  scope: { kind: "resource", resourceId: "doc-1", requestedRole: "viewer" },
  knockedAt: "2026-12-18T12:34:56.123456789+02:30",
};
const facts: KnockRelayFacts = {
  receivedFrom: "friend",
  isFriend: true,
  membership: { resourceId: "doc-1", role: "member" },
};

function makeStore() {
  return createIdbKnockStore({ databaseName: "relay-test", storeName: "knocks" });
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  globalThis.IDBKeyRange = IDBKeyRange;
});

describe("resource knock relay", () => {
  it("merges an inbound pending record, preserving wire data and the authenticated immediate hop", async () => {
    const store = makeStore();
    const wire = { ...entry, relayedBy: "untrusted", receivedFrom: "untrusted" };
    const result = await mergeRelayedKnock(store, wire, facts);
    expect(result).toEqual({
      receivedFrom: "friend",
      record: {
        id,
        nodeId: "requester",
        direction: "inbound",
        scope: entry.scope,
        message: "please",
        status: "pending",
        createdAt: Date.parse(entry.knockedAt),
        decisions: [],
        metadata: { username: "alice", relayedBy: "friend", knockedAt: entry.knockedAt },
      },
    });
    expect(await store.getKnock(id)).toEqual(result?.record);
  });

  it("preserves absent usernames and accepts admin membership and a lowercase timestamp", async () => {
    const store = makeStore();
    const result = await mergeRelayedKnock(store, {
      ...entry, username: undefined, knockedAt: "1970-01-01t00:00:00z",
    }, { ...facts, membership: { resourceId: "doc-1", role: "admin" } });
    expect(result?.record.createdAt).toBe(0);
    expect(result?.record.metadata).toEqual({
      relayedBy: "friend", knockedAt: "1970-01-01t00:00:00z",
    });
  });

  it("accepts a null username only after protocol normalization", async () => {
    const store = makeStore();
    const raw = { ...entry, username: null };
    const merge = vi.spyOn(store, "mergeKnock");

    await expect(mergeRelayedKnock(store, raw as unknown as GossipDigestPendingKnock, facts))
      .rejects.toThrow("invalid knock username");
    expect(merge).not.toHaveBeenCalled();

    const decoded = GossipDigestPendingKnockSchema.parse(raw);
    const result = await mergeRelayedKnock(store, decoded, facts);
    expect(result?.record.metadata).not.toHaveProperty("username");
    expect(merge).toHaveBeenCalledOnce();
  });

  it.each([
    {
      scope: { kind: "resource", resourceId: "doc-1", requestedRole: null },
      field: "requestedRole",
      eligible: true,
    },
    {
      scope: { kind: "account", requestedUsername: null },
      field: "requestedUsername",
      eligible: false,
    },
  ])("accepts null scope option $field only after protocol normalization", async ({ scope, field, eligible }) => {
    const store = makeStore();
    const raw = { ...entry, scope };
    const merge = vi.spyOn(store, "mergeKnock");

    await expect(mergeRelayedKnock(store, raw as unknown as GossipDigestPendingKnock, facts))
      .rejects.toThrow();
    expect(merge).not.toHaveBeenCalled();

    const decoded = GossipDigestPendingKnockSchema.parse(raw);
    expect(Reflect.get(decoded.scope, field)).toBeUndefined();
    const result = await mergeRelayedKnock(store, decoded, facts);
    expect(Boolean(result)).toBe(eligible);
    expect(merge).toHaveBeenCalledTimes(eligible ? 1 : 0);
  });

  it("preserves a leap second while matching Rust's preceding-millisecond representation", async () => {
    const knockedAt = "2017-01-01T00:59:60.123+01:00";
    const result = await mergeRelayedKnock(makeStore(), { ...entry, knockedAt }, facts);
    expect(result?.record.createdAt).toBe(Date.parse("2016-12-31T23:59:59.999Z"));
    expect(result?.record.metadata?.knockedAt).toBe(knockedAt);
  });

  it("does not overwrite duplicates and reports only one concurrent insertion", async () => {
    const store = makeStore();
    const [first, second] = await Promise.all([
      mergeRelayedKnock(store, entry, facts),
      mergeRelayedKnock(store, { ...entry, message: "changed" }, { ...facts, receivedFrom: "other" }),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const inserted = first ?? second;
    expect(await store.getKnock(id)).toEqual(inserted?.record);
    expect(await mergeRelayedKnock(store, { ...entry, message: "replacement" }, facts)).toBeNull();
    expect(await store.getKnock(id)).toEqual(inserted?.record);
    expect(await mergeRelayedKnock(store, {
      ...entry, knockId: "550e8400-e29b-41d4-a716-446655440001",
    }, facts)).toBeNull();
  });

  it.each([
    ["not a friend", entry, { ...facts, isFriend: false }],
    ["requester self", entry, { ...facts, receivedFrom: "requester" }],
    ["empty sender", entry, { ...facts, receivedFrom: "  " }],
    ["empty requester", { ...entry, nodeId: "" }, facts],
    ["empty resource", { ...entry, scope: { kind: "resource", resourceId: "" } }, facts],
    ["wrong resource", entry, { ...facts, membership: { resourceId: "doc-2", role: "admin" } }],
    ["empty membership resource", entry, { ...facts, membership: { resourceId: "", role: "admin" } }],
    ["no membership", entry, { ...facts, membership: null }],
    ["viewer", entry, { ...facts, membership: { resourceId: "doc-1", role: "viewer" } }],
    ["root", entry, { ...facts, membership: { resourceId: "doc-1", role: "root" } }],
    ["unknown role", entry, { ...facts, membership: { resourceId: "doc-1", role: "future" } }],
    ["account", { ...entry, scope: { kind: "account" } }, facts],
    ["browse", { ...entry, scope: { kind: "browse" } }, facts],
  ] satisfies Array<[string, GossipDigestPendingKnock, KnockRelayFacts]>)(
    "rejects %s without writing",
    async (_name, wire, auth) => {
      const store = makeStore();
      const merge = vi.spyOn(store, "mergeKnock");
      expect(isKnockRelayEligible(wire, auth)).toBe(false);
      expect(await mergeRelayedKnock(store, wire, auth)).toBeNull();
      expect(merge).not.toHaveBeenCalled();
      expect(await store.listAll()).toEqual([]);
    },
  );

  it.each([
    { ...entry, knockId: "not-a-uuid" },
    { ...entry, knockId: "550e8400-e29b-41d4-a716-44665544000z" },
    { ...entry, knockId: `${id}\n` },
    { ...entry, message: 1 },
    { ...entry, username: null },
    { ...entry, scope: { kind: "resource", resourceId: "doc-1", requestedRole: "owner" } },
    { ...entry, scope: { kind: "unknown" } },
    ...[
      "2026-02-29T00:00:00Z", "2026-01-01", "2026-01-01T00:00:00",
      "2026-01-01T00:00:00+00:60", "1969-12-31T23:59:59.999Z",
      "2026-01-01T00:00:60Z", "2016-12-31T23:59:60Z\n",
    ].map((knockedAt) => ({ ...entry, knockedAt })),
  ])("rejects malformed entries before writing: %#", async (wire) => {
    const store = makeStore();
    const merge = vi.spyOn(store, "mergeKnock");
    await expect(mergeRelayedKnock(store, wire as GossipDigestPendingKnock, facts)).rejects.toThrow();
    expect(merge).not.toHaveBeenCalled();
  });

  it.each([
    ["550e8400e29b41d4a716446655440000", id],
    ["{550e8400-e29b-41d4-a716-446655440000}", id],
    ["urn:uuid:550e8400-e29b-41d4-a716-446655440000", id],
    ["URN:UUID:550e8400-e29b-41d4-a716-446655440000", id],
    ["550E8400-E29B-41D4-A716-446655440000", id],
    ["00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000"],
  ])("canonicalizes Rust UUID form %s", async (knockId, expected) => {
    const result = await mergeRelayedKnock(makeStore(), { ...entry, knockId }, facts);
    expect(result?.record.id).toBe(expected);
  });

  it("atomically deduplicates concurrent and successive UUID aliases", async () => {
    const store = makeStore();
    const [first, second] = await Promise.all([
      mergeRelayedKnock(store, { ...entry, knockId: "550e8400e29b41d4a716446655440000" }, facts),
      mergeRelayedKnock(store, { ...entry, knockId: `{${id.toUpperCase()}}` }, facts),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect((first ?? second)?.record.id).toBe(id);
    expect(await mergeRelayedKnock(store, { ...entry, knockId: `urn:uuid:${id}` }, facts)).toBeNull();
    expect(await store.listAll()).toHaveLength(1);
    await expect(mergeRelayedKnock(store, {
      ...entry, nodeId: "other-requester", knockId: id.toUpperCase(),
    }, facts)).rejects.toThrow(/conflict/);
  });

  it("fences deleted canonical IDs against all UUID aliases", async () => {
    const store = makeStore();
    await mergeRelayedKnock(store, { ...entry, knockId: id.toUpperCase() }, facts);
    await store.deleteKnock(id);
    for (const knockId of [id, id.replace(/-/g, ""), `{${id}}`, `URN:UUID:${id}`]) {
      await expect(mergeRelayedKnock(store, { ...entry, knockId }, facts)).rejects.toThrow(/deleted/);
    }
    expect(await store.listAll()).toEqual([]);
  });

  it("propagates store errors and conflicting identities", async () => {
    const store = makeStore();
    await mergeRelayedKnock(store, entry, facts);
    await expect(mergeRelayedKnock(store, { ...entry, nodeId: "someone-else" }, facts)).rejects.toThrow(/conflict/);
    const failure = new Error("storage failed");
    vi.spyOn(store, "mergeKnock").mockRejectedValue(failure);
    await expect(mergeRelayedKnock(store, entry, facts)).rejects.toBe(failure);
  });
});
