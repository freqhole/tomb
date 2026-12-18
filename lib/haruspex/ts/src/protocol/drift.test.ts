import { describe, expect, it } from "vitest";

import { decodeFriendzMessage, encodeFriendzMessageToJson } from "./codec.js";
import {
  CoreMessageSchema,
  WireKnockScopeSchema,
} from "./messages.js";

describe("protocol drift characterization", () => {
  it("strips unknown fields from a known core message", () => {
    const decoded = decodeFriendzMessage({
      type: "heartbeat",
      v: 1,
      nodeId: "node-abc",
      username: "alice",
      future: 1,
    });

    expect(decoded).toEqual({
      kind: "core",
      message: { type: "heartbeat", v: 1, nodeId: "node-abc", username: "alice" },
    });
  });

  it("rejects an unknown unnamespaced core message type", () => {
    expect(() => decodeFriendzMessage({ type: "teleport" })).toThrow(
      'unknown friendz message type "teleport"',
    );
  });

  it("rejects unknown status, scope-kind, and browse-capability values", () => {
    expect(() =>
      CoreMessageSchema.parse({ type: "knock-outcome", status: "future-status" }),
    ).toThrow();
    expect(() =>
      WireKnockScopeSchema.parse({ kind: "future-scope" }),
    ).toThrow();
    expect(() =>
      CoreMessageSchema.parse({
        type: "hello",
        nodeId: "node-abc",
        capabilities: { browse: "future-capability" },
      }),
    ).toThrow();
  });

  it("defaults a missing version and accepts the largest safe integer only", () => {
    expect(CoreMessageSchema.parse({ type: "profile-request" })).toEqual({
      type: "profile-request",
      v: 1,
    });
    expect(
      CoreMessageSchema.parse({ type: "profile-request", v: Number.MAX_SAFE_INTEGER }).v,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(
      CoreMessageSchema.safeParse({
        type: "profile-request",
        v: Number.MAX_SAFE_INTEGER + 1,
      }).success,
    ).toBe(false);
  });

  it("passes through a valid namespaced extension and rejects non-object input", () => {
    const extension = {
      type: "other:thing",
      v: 1,
      payload: { future: true },
    };

    expect(decodeFriendzMessage(extension)).toEqual({
      kind: "app-extension",
      messageType: "other:thing",
      payload: extension,
    });
    expect(() => decodeFriendzMessage("not an object")).toThrow(
      "friendz message must be a json object",
    );
  });

  it("drops an unknown core field when the message is re-encoded", () => {
    const decoded = decodeFriendzMessage({
      type: "heartbeat",
      v: 1,
      nodeId: "node-abc",
      username: "alice",
      future: 1,
    });

    expect(encodeFriendzMessageToJson(decoded)).toEqual({
      type: "heartbeat",
      v: 1,
      nodeId: "node-abc",
      username: "alice",
    });
  });

  it("drops an unknown pending-knock field when the digest is re-encoded", () => {
    const decoded = decodeFriendzMessage({
      type: "gossip-digest",
      v: 1,
      pendingKnocks: [
        {
          knockId: "knock-1",
          nodeId: "node-abc",
          message: "hello",
          scope: { kind: "browse" },
          knockedAt: "2026-01-01T00:00:00Z",
          future: 1,
        },
      ],
    });

    expect(encodeFriendzMessageToJson(decoded)).toEqual({
      type: "gossip-digest",
      v: 1,
      pendingKnocks: [
        {
          knockId: "knock-1",
          nodeId: "node-abc",
          message: "hello",
          scope: { kind: "browse" },
          knockedAt: "2026-01-01T00:00:00Z",
        },
      ],
      profiles: [],
    });
  });
});
