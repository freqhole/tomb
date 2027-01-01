import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { decodeFriendzMessageTolerant } from "../../protocol/index.js";
import { createExtRegistry, ExtRegistry } from "../../record/ext_registry.js";
import { TEST_EXTENSION } from "../../testing/record/test-extension.fixture.js";
import {
  ProfileRules,
  normalizeProfileCardWithRules,
  outboundRequestFromWire,
  outboundRequestToWire,
  pendingRequestFromWire,
  pendingRequestSchema,
  pendingRequestToWire,
  relayedOutcomeFromWire,
  relayedOutcomeToWire,
  relayedRequestFromWire,
  relayedRequestToWire,
  type SocialRecordOptions,
} from "../index.js";

const peer = `ed25519-v1:${"a".repeat(64)}`;
const peer2 = `ed25519-v1:${"b".repeat(64)}`;
const fixture = <T>(name: string): T => JSON.parse(readFileSync(
  new URL(name, import.meta.url),
  "utf8",
)) as T;

describe("social request and relay records", () => {
  it("normalizes profile cards under effective rules without mutating extensions", () => {
    const card = {
      display_name: "  Alice  ",
      bio: "  hi\nx  ",
      avatar: { kind: "data_url" as const, value: "data:image/png;base64,AA==" },
      ext: { future: { v: 2, kept: true } },
    };
    const rules = new ProfileRules(5, 6, 2, 100);
    const normalized = normalizeProfileCardWithRules(card, rules);
    expect(normalized).toEqual({
      ok: true,
      value: { ...card, display_name: "Alice", bio: "hi\nx" },
    });
    expect(card.display_name).toBe("  Alice  ");
    expect(card.bio).toBe("  hi\nx  ");
    expect(normalizeProfileCardWithRules(card, rules.intersect(new ProfileRules(3, 6, 2, 100))))
      .toEqual({ ok: false, error: "display_name_too_long" });
    expect(normalizeProfileCardWithRules({ ...card, bio: "a\nb\nc" }, rules))
      .toEqual({ ok: false, error: "bio_too_many_lines" });
    expect(normalizeProfileCardWithRules(card, new ProfileRules(5, 6, 2, 5)))
      .toEqual({ ok: false, error: "avatar_too_large" });
    const hashed = { ...card, avatar: { kind: "blake3" as const, value: "a".repeat(64) } };
    expect(normalizeProfileCardWithRules(hashed, new ProfileRules(5, 6, 2, 71)).ok).toBe(true);
    expect(normalizeProfileCardWithRules(hashed, new ProfileRules(5, 6, 2, 70)))
      .toEqual({ ok: false, error: "avatar_too_large" });
    expect(normalizeProfileCardWithRules({ ext: {} }, new ProfileRules(0, 0, 0, 0)))
      .toEqual({ ok: true, value: { ext: {} } });
  });

  it("round trips all canonical party records", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/social/party-records.json",
    );
    expect(pendingRequestToWire(pendingRequestFromWire(records.pending))).toEqual(records.pending);
    expect(outboundRequestToWire(outboundRequestFromWire(records.outbound))).toEqual(records.outbound);
    expect(relayedRequestToWire(relayedRequestFromWire(records.relayed_request)))
      .toEqual(records.relayed_request);
    expect(relayedOutcomeToWire(relayedOutcomeFromWire(records.relayed_outcome)))
      .toEqual(records.relayed_outcome);
  });

  it("converts shipped flat records through PartyRef and presentation v1", () => {
    const legacy = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/record/social-records.json",
    );
    const pending = pendingRequestFromWire(legacy.pending);
    expect(pending.from).toEqual({
      key: peer,
      card: {
        display_name: "a",
        bio: "",
        ext: { presentation: { v: 1, accent: null } },
      },
    });
    expect(pendingRequestToWire(pending)).toMatchObject({
      from: pending.from,
      ext: { other: { x: 1 } },
      extra: { future: true },
    });
    expect(pendingRequestToWire(pending)).not.toHaveProperty("from_accent_color");

    const outbound = outboundRequestFromWire(legacy.outbound);
    expect(outbound.to.card?.display_name).toBe("b");
    const relayed = relayedRequestFromWire(legacy.relayed_request);
    expect(relayed.from.card?.ext).toEqual({ presentation: { v: 1, accent: -1 } });
    const outcome = relayedOutcomeFromWire(legacy.relayed_outcome);
    expect(outcome.resolver.card?.display_name).toBe("b");
    expect(outcome.resolver.card?.ext).toEqual({ presentation: { v: 1, accent: null } });

    const mixed = pendingRequestFromWire({
      ...legacy.pending,
      from: { key: peer2, card: { ext: {} } },
    });
    expect(mixed.from.key).toBe(peer2);
    expect(mixed.unknownFields).not.toHaveProperty("from_username");
  });

  it("preserves unknown fields, unknown namespaces, and higher extension versions", () => {
    const record = pendingRequestFromWire({
      id: "request-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from: { key: peer },
      received_at: 1,
      status: "pending",
      ext: {
        future_owner: { v: 1, kept: true },
        loam: { v: 1, opaque: { keep: true } },
        presentation: { v: 2, future: true },
      },
      extra: {},
      future_field: { kept: true },
    });
    expect(record.unknownFields).toEqual({ future_field: { kept: true } });
    const wire = pendingRequestToWire(record);
    expect(wire.ext).toEqual({
      future_owner: { v: 1, kept: true },
      loam: { v: 1, opaque: { keep: true } },
      presentation: { v: 2, future: true },
    });
    expect(wire.future_field).toEqual({ kept: true });
  });

  it("rejects malformed peer keys and invalid presentation v1 values", () => {
    const wire = {
      id: "request-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from: { key: peer, card: { ext: { presentation: { v: 1, accent: 1.5 } } } },
      received_at: 1,
      status: "pending",
      ext: {},
      extra: {},
    };
    expect(pendingRequestSchema().safeParse(wire).success).toBe(false);
    expect(pendingRequestSchema().safeParse({
      ...wire,
      from: { key: "not-a-peer-key" },
    }).success).toBe(false);
    expect(pendingRequestSchema().safeParse({
      ...wire,
      from: { key: peer, card: { display_name: "\u202e" } },
    }).success).toBe(false);
  });

  it("applies explicit custom limits to record and profile extension bags", () => {
    const large = { pad: "x".repeat(65_527) };
    const wire = {
      id: "request-1",
      rev: 0,
      updated_at: 1,
      deleted_at: null,
      v: 1,
      request_id: "request-1",
      from: { key: peer, card: { ext: large } },
      received_at: 1,
      status: "pending",
      ext: {},
      extra: large,
      future_body: "x".repeat(65_527),
    };
    const dropped = pendingRequestFromWire(wire);
    expect(dropped.from.card?.ext).toEqual({});
    expect(dropped.extra).toEqual({});
    expect(dropped.unknownFields).toEqual({});
    const decoded = pendingRequestFromWire(wire, { maxBytes: 70_000 });
    expect(decoded.from.card?.ext).toEqual(large);
    expect(decoded.extra).toEqual(large);
    expect(decoded.unknownFields).toEqual({ future_body: "x".repeat(65_527) });
    expect(pendingRequestToWire(decoded, { maxBytes: 70_000 })).toMatchObject({
      from: { card: { ext: large } },
      extra: large,
      future_body: "x".repeat(65_527),
    });
  });

  it("uses the supplied registry for record and nested profile parsing and serialization", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/social/party-records.json",
    );
    const registry = createExtRegistry();
    registry.register(TEST_EXTENSION);
    const options: SocialRecordOptions = { registry };
    const wire = structuredClone(records.pending);
    const from = wire.from as { card: { ext: Record<string, unknown> } };
    wire.ext = {
      "test-extension": { v: 1, label: "record" },
      unknown: { anything: true },
    };
    from.card.ext["test-extension"] = { v: 1, label: "profile" };
    const record = pendingRequestFromWire(wire, options);
    expect(pendingRequestToWire(record, options)).toEqual(wire);

    record.ext["test-extension"] = { v: 1, label: 3 };
    expect(() => pendingRequestToWire(record, options)).toThrow();
    expect(() => pendingRequestToWire(record)).not.toThrow();
    (wire.ext as Record<string, unknown>)["test-extension"] = { v: 1, label: 3 };
    expect(() => pendingRequestFromWire(wire, options)).toThrow();
    expect(() => pendingRequestFromWire(wire)).not.toThrow();
    (wire.ext as Record<string, unknown>)["test-extension"] = { v: 2, future: true };
    from.card.ext["test-extension"] = { v: 1, label: 3 };
    expect(() => pendingRequestFromWire(wire, options)).toThrow();
    from.card.ext["test-extension"] = { v: 2, future: true };
    expect(pendingRequestToWire(pendingRequestFromWire(wire, options), options)).toEqual(wire);

    const outbound = { ...records.outbound, ext: { "test-extension": { v: 1, label: "wrong kind" } } };
    expect(() => outboundRequestFromWire(outbound, options)).toThrow();
  });

  it("round trips loam and future extensions in record and profile bags under custom limits", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/social/party-records.json",
    );
    const wire = structuredClone(records.pending);
    const ext = {
      loam: { v: 1, opaque: { keep: true } },
      presentation: { v: 4294967296, future: true },
      unknown: { v: 1, kept: true },
    };
    wire.ext = structuredClone(ext);
    (wire.from as { card: { ext: unknown } }).card.ext = structuredClone(ext);
    const options = { maxBytes: 1000, maxDepth: 3 };
    const record = pendingRequestFromWire(wire, options);
    expect(pendingRequestToWire(record, options)).toEqual(wire);
    expect(() => pendingRequestFromWire(wire, { ...options, maxDepth: 2 })).toThrow();
    expect(() => pendingRequestToWire(record, { ...options, maxDepth: 2 })).toThrow();
    expect(() => pendingRequestFromWire(wire, { ...options, maxBytes: 20 })).toThrow();
  });

  it("uses the same explicit registry and limits when decoding and encoding", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/social/party-records.json",
    );
    const wire = structuredClone(records.pending);
    const from = wire.from as { card: { ext: Record<string, unknown> } };
    from.card.ext.presentation = { v: 1, accent: "application-defined" };
    wire.ext = { unknown: { deep: { value: true } } };
    const options = { registry: new ExtRegistry(), maxBytes: 1000, maxDepth: 4 };
    const record = pendingRequestFromWire(wire, options);
    expect(pendingRequestToWire(record, options)).toEqual(wire);
    expect(() => pendingRequestToWire(record)).toThrow();
    expect(() => pendingRequestFromWire(wire)).toThrow();
    expect(() => pendingRequestFromWire(wire, { ...options, maxDepth: 2 })).toThrow();
    expect(() => pendingRequestToWire(record, { ...options, maxDepth: 2 })).toThrow();
    expect(() => pendingRequestFromWire(wire, { ...options, maxBytes: 4 })).toThrow();
  });

  it("applies the custom registry to every party in each social body", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/social/party-records.json",
    );
    const registry = createExtRegistry();
    registry.register(TEST_EXTENSION);
    const cases = [
      [records.pending, "from", pendingRequestFromWire],
      [records.outbound, "to", outboundRequestFromWire],
      [records.relayed_request, "from", relayedRequestFromWire],
      [records.relayed_request, "to", relayedRequestFromWire],
      [records.relayed_outcome, "from", relayedOutcomeFromWire],
      [records.relayed_outcome, "resolver", relayedOutcomeFromWire],
    ] as const;
    for (const [source, party, parse] of cases) {
      const wire = structuredClone(source);
      const ref = wire[party] as { card: unknown };
      ref.card = { ext: { "test-extension": { v: 1, label: "ok" } } };
      expect(() => parse(wire, { registry })).not.toThrow();
      ref.card = { ext: { "test-extension": { v: 1, label: 3 } } };
      expect(() => parse(wire, { registry })).toThrow();
    }
  });

  it("accepts exact byte and depth limits and rejects values just beyond them", () => {
    const records = fixture<Record<string, Record<string, unknown>>>(
      "../../../../rust/fixtures/social/party-records.json",
    );
    const wire = structuredClone(records.pending);
    (wire.from as { card: { ext: unknown } }).card.ext = {};
    wire.ext = { unknown: { deep: { value: true } } };
    const maxBytes = new TextEncoder().encode(JSON.stringify(wire.ext)).length;
    const options = { maxBytes, maxDepth: 3 };
    const record = pendingRequestFromWire(wire, options);
    expect(pendingRequestToWire(record, options)).toEqual(wire);
    expect(() => pendingRequestToWire(record, { ...options, maxBytes: maxBytes - 1 })).toThrow();
    expect(() => pendingRequestToWire(record, { ...options, maxDepth: 2 })).toThrow();
  });

  it("converts frozen gossip requests and outcomes through the public record codecs", () => {
    const fixture = fixtureForGossip();
    const resolvePeer = (node: string) => {
      if (node === "node-alice") return peer;
      if (node === "node-bob") return peer2;
      throw new Error("unknown node");
    };
    const nodeId = (key: string) => {
      if (key === peer) return "node-alice";
      if (key === peer2) return "node-bob";
      throw new Error("unknown peer");
    };
    const options: SocialRecordOptions = {
      gossip: {
        read: {
          envelope: { id: "relay-1", rev: 0, updated_at: 1, deleted_at: null, v: 1 },
          requestId: "request-1",
          resolvePeer,
          parseTimestamp: value => Date.parse(value),
        },
        write: {
          nodeId,
          formatTimestamp: value => new Date(value).toISOString().replace(".000Z", "Z"),
        },
      },
    };
    const request = relayedRequestFromWire(fixture.pendingFriendRequests[0], options);
    expect(request.request_id).toBe("request-1");
    expect(request.from.key).toBe(peer);
    expect(request.from.card?.ext.presentation).toEqual({ v: 1, accent: 16711680 });
    expect(relayedRequestToWire(request, options)).toEqual(fixture.pendingFriendRequests[0]);
    const outcome = relayedOutcomeFromWire(fixture.friendRequestOutcomes[0], options);
    expect(outcome.resolver.key).toBe(peer2);
    expect(outcome.resolver.card?.ext.presentation).toEqual({ v: 1, accent: 255 });
    expect(relayedOutcomeToWire(outcome, options)).toEqual(fixture.friendRequestOutcomes[0]);
    expect(() => relayedRequestFromWire(fixture.pendingFriendRequests[1], options)).toThrow();
    expect(() => relayedRequestFromWire({
      ...fixture.pendingFriendRequests[0], requestedAt: "",
    }, options)).toThrow();
    expect(() => relayedRequestToWire(request, { gossip: { read: options.gossip!.read } })).toThrow();

    const strictRegistry = new ExtRegistry();
    strictRegistry.register({
      namespace: "presentation",
      owner: "application",
      version: 1,
      carriageKinds: ["social.profile_card"],
      maxBytes: 4096,
      validateV1: () => false,
    });
    expect(() => relayedRequestFromWire(fixture.pendingFriendRequests[0], {
      ...options, registry: strictRegistry,
    })).toThrow();
    expect(() => relayedRequestToWire(request, {
      ...options, registry: strictRegistry,
    })).toThrow();

    const unknown = fixtureForGossipUnknown();
    const futureWire = { ...fixture.pendingFriendRequests[0], ...unknown.request };
    const future = relayedRequestFromWire(futureWire, options);
    expect(() => relayedRequestFromWire(futureWire, { ...options, maxDepth: 3 })).toThrow(/limits/);
    expect(future.extra["haruspex.legacy_gossip"]).toEqual({
      v: 1,
      fields: unknown.request,
    });
    expect(relayedRequestToWire(future, options)).toEqual(futureWire);
    const stored = relayedRequestToWire(future);
    expect(stored.extra).toEqual(future.extra);
    expect(relayedRequestToWire(relayedRequestFromWire(stored), options)).toEqual(futureWire);
    const typed = decodeFriendzMessageTolerant({
      ...fixture,
      pendingFriendRequests: [futureWire],
    });
    expect(typed.kind).toBe("message");
    if (typed.kind !== "message" || typed.message.kind !== "core" ||
        typed.message.message.type !== "gossip-digest") throw new Error("invalid digest fixture");
    const typedEntry = typed.message.message.pendingFriendRequests![0];
    expect(typedEntry).not.toHaveProperty("future");
    expect(relayedRequestFromWire(typedEntry, options).extra).toEqual({});
    future.extra["haruspex.legacy_gossip"] = { v: 1, fields: { toUsername: "conflict" } };
    expect(() => relayedRequestToWire(future, options)).toThrow(/conflicts/);
    const futureOutcomeWire = { ...fixture.friendRequestOutcomes[0], ...unknown.outcome };
    expect(relayedOutcomeToWire(relayedOutcomeFromWire(futureOutcomeWire, options), options))
      .toEqual(futureOutcomeWire);
    const oversized = { ...futureWire, future: "x".repeat(1_000) };
    expect(() => relayedRequestFromWire(oversized, {
      ...options, maxBytes: 100, onDrop: () => {},
    })).toThrow(/limits/);
    const large = relayedRequestFromWire(oversized, { ...options, maxBytes: 2_000 });
    expect(() => relayedRequestToWire(large, {
      ...options, maxBytes: 100, onDrop: () => {},
    })).toThrow(/limit/);

    request.message = "not in gossip";
    expect(() => relayedRequestToWire(request, options)).toThrow(/cannot carry/);
    request.message = null;
    request.unknownFields = { future: true };
    expect(() => relayedRequestToWire(request, options)).toThrow(/cannot carry/);
    request.unknownFields = {};
    outcome.from.card = request.from.card;
    expect(() => relayedOutcomeToWire(outcome, options)).toThrow(/cannot carry/);
    delete outcome.from.card;
    const toCard = request.to.card!;
    request.to.card = { ext: {} };
    expect(() => relayedRequestToWire(request, options)).toThrow(/cannot carry/);
    request.to.card = toCard;
    const presentation = toCard.ext.presentation;
    toCard.ext.presentation = { v: 1, accent: null };
    expect(() => relayedRequestToWire(request, options)).toThrow(/cannot carry/);
    toCard.ext.presentation = presentation;

    request.ext.loam = { v: 1, kept: true };
    expect(() => relayedRequestToWire(request, options)).toThrow(/cannot carry/);
    expect(relayedRequestToWire(request).ext).toEqual({ loam: { v: 1, kept: true } });
    delete request.ext.loam;
    request.to.card!.ext.future = { v: 1, kept: true };
    expect(() => relayedRequestToWire(request, options)).toThrow(/cannot carry/);
    expect(relayedRequestToWire(request).to).toMatchObject({
      card: { ext: { future: { v: 1, kept: true } } },
    });
  });
});

function fixtureForGossip() {
  return fixture<{
    input: {
      pendingFriendRequests: Record<string, unknown>[];
      friendRequestOutcomes: Record<string, unknown>[];
    };
  }>("../../../../rust/fixtures/protocol/relay/gossip-digest-relay.json").input;
}

function fixtureForGossipUnknown() {
  return fixture<{ request: Record<string, unknown>; outcome: Record<string, unknown> }>(
    "../../../../rust/fixtures/social/gossip-legacy-fields.json",
  );
}
