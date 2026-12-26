import { describe, expect, it } from "vitest";

import {
  CoreMessageSchema,
  GossipDigestProfileEntrySchema,
  WireKnockScopeSchema,
  isCoreMessageType,
} from "./messages.js";
import {
  BlobOfferSchema,
  BlobSeekSchema,
  ErrorMessageSchema,
  FriendAcceptAckSchema,
  FriendRejectSchema,
  GossipDigestProfileEntrySchema as GeneratedProfileEntrySchema,
  HeartbeatSchema,
  KnockAckSchema,
  OfflineAnnouncementSchema,
  ProfileRequestSchema,
} from "./codegen/schema.js";

describe("CoreMessageSchema", () => {
  it("defaults a missing v to 1", () => {
    const parsed = CoreMessageSchema.parse({ type: "profile-request" });
    expect(parsed).toEqual({ type: "profile-request", v: 1 });
  });

  it("accepts the maximum supported v and rejects a future one", () => {
    const parsed = CoreMessageSchema.parse({ type: "profile-request", v: 1 });
    expect(parsed.v).toBe(1);
    expect(() => CoreMessageSchema.parse({ type: "profile-request", v: 2 })).toThrow();
  });

  it("rejects a type with no matching variant", () => {
    expect(() => CoreMessageSchema.parse({ type: "not-a-real-type" })).toThrow();
  });

  it("defaults missing array fields to []", () => {
    const parsed = CoreMessageSchema.parse({ type: "blob-seek" });
    expect(parsed).toMatchObject({ type: "blob-seek", needed: [] });
  });

  it("uses generated control and blob schemas in the core union", () => {
    for (const schema of [
      BlobOfferSchema,
      BlobSeekSchema,
      ErrorMessageSchema,
      FriendAcceptAckSchema,
      FriendRejectSchema,
      HeartbeatSchema,
      KnockAckSchema,
      OfflineAnnouncementSchema,
      ProfileRequestSchema,
    ]) {
      expect(CoreMessageSchema.options).toContain(schema);
    }
  });

  it.each([
    [{ type: "profile-request" }, {}],
    [{ type: "friend-accept-ack", fromNodeId: "peer" }, { fromNodeId: "peer" }],
    [{ type: "friend-reject", fromNodeId: "peer" }, { fromNodeId: "peer" }],
    [{ type: "heartbeat", nodeId: "peer", username: "user", appPayload: { nested: [1, null] } },
      { nodeId: "peer", username: "user", appPayload: { nested: [1, null] } }],
    [{ type: "offline-announcement", nodeId: "peer" }, { nodeId: "peer" }],
    [{ type: "knock-ack", knockId: "knock", ackerNodeId: "peer", resourceId: "doc" },
      { knockId: "knock", ackerNodeId: "peer", resourceId: "doc" }],
    [{ type: "blob-seek" }, { needed: [] }],
    [{ type: "blob-offer" }, { available: [] }],
    [{ type: "error", code: "unsupported", message: "no" },
      { code: "unsupported", message: "no" }],
  ])("preserves control and blob wire behavior for $type", (input, fields) => {
    expect(CoreMessageSchema.parse({ ...input, ignored: true })).toEqual({
      type: input.type,
      v: 1,
      ...fields,
    });
    expect(() => CoreMessageSchema.parse({ ...input, v: 2 })).toThrow();
  });

  it.each([
    { type: "friend-accept-ack" },
    { type: "friend-reject" },
    { type: "heartbeat", nodeId: "peer" },
    { type: "offline-announcement" },
    { type: "knock-ack", knockId: "knock" },
    { type: "blob-seek", needed: [1] },
    { type: "blob-offer", available: [1] },
    { type: "error", code: "unsupported" },
  ])("rejects malformed control and blob body $type", input => {
    expect(() => CoreMessageSchema.parse(input)).toThrow();
  });

  it("uses the generated profile entry schema inside gossip messages", () => {
    expect(GossipDigestProfileEntrySchema).toBe(GeneratedProfileEntrySchema);
    const profile = { peerNodeId: "peer", profileDocId: "doc", updatedAt: "time" };
    const parsed = CoreMessageSchema.parse({ type: "gossip-digest", profiles: [profile] });
    expect(parsed).toMatchObject({ profiles: [profile] });
    expect(() => CoreMessageSchema.parse({
      type: "gossip-digest", profiles: [{ peerNodeId: "peer" }],
    })).toThrow();
  });

  it("parses a full hello handshake with capabilities", () => {
    const parsed = CoreMessageSchema.parse({
      type: "hello",
      v: 1,
      nodeId: "node-abc123",
      username: "alice",
      capabilities: { browse: "knock" },
    });
    expect(parsed).toMatchObject({
      type: "hello",
      nodeId: "node-abc123",
      capabilities: { browse: "knock" },
    });
  });

  it("normalizes an unknown browse capability to knock", () => {
    const parsed = CoreMessageSchema.parse({
      type: "hello",
      nodeId: "node-abc123",
      capabilities: { browse: "sometimes" },
    });
    expect(parsed).toMatchObject({ capabilities: { browse: "knock" } });
  });

  it("rejects hello with a missing or non-string browse capability", () => {
    expect(() =>
      CoreMessageSchema.parse({
        type: "hello",
        nodeId: "node-abc123",
        capabilities: {},
      }),
    ).toThrow();
    expect(() =>
      CoreMessageSchema.parse({
        type: "hello",
        nodeId: "node-abc123",
        capabilities: { browse: 1 },
      }),
    ).toThrow();
  });
});

describe("WireKnockScopeSchema", () => {
  it("parses an account scope with an optional requestedUsername", () => {
    expect(WireKnockScopeSchema.parse({ kind: "account" })).toEqual({ kind: "account" });
    expect(
      WireKnockScopeSchema.parse({ kind: "account", requestedUsername: "bob" }),
    ).toEqual({ kind: "account", requestedUsername: "bob" });
  });

  it("parses a bare browse scope", () => {
    expect(WireKnockScopeSchema.parse({ kind: "browse" })).toEqual({ kind: "browse" });
  });

  it("parses a resource scope with a resourceId and optional requestedRole", () => {
    const parsed = WireKnockScopeSchema.parse({
      kind: "resource",
      resourceId: "doc-1",
      requestedRole: "member",
    });
    expect(parsed).toEqual({ kind: "resource", resourceId: "doc-1", requestedRole: "member" });
  });

  it("rejects an unknown scope kind", () => {
    expect(() => WireKnockScopeSchema.parse({ kind: "everyone" })).toThrow();
  });

  it("rejects an invalid role value", () => {
    expect(() =>
      WireKnockScopeSchema.parse({ kind: "resource", resourceId: "doc-1", requestedRole: "owner" }),
    ).toThrow();
  });
});

describe("isCoreMessageType", () => {
  it("is true for every core type", () => {
    expect(isCoreMessageType("hello")).toBe(true);
    expect(isCoreMessageType("knock-outcome")).toBe(true);
  });

  it("is false for a namespaced app-extension type", () => {
    expect(isCoreMessageType("skein:canvas-invite")).toBe(false);
  });

  it("is false for an unknown type", () => {
    expect(isCoreMessageType("not-a-real-type")).toBe(false);
  });
});
