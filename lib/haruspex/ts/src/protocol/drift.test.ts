import { describe, expect, it } from "vitest";

import {
  decodeFriendzMessage,
  decodeFriendzMessageTolerant,
  encodeFriendzMessageToJson,
} from "./codec.js";
import { CoreMessageSchema, WireKnockScopeSchema } from "./messages.js";
import { MAX_V } from "./versions.js";
import { UnsupportedMessageError } from "./tolerant.js";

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

  it("returns an unknown unnamespaced core message as unsupported", () => {
    const raw = { type: "teleport" };
    expect(() => decodeFriendzMessage(raw)).toThrow(UnsupportedMessageError);
    expect(() => decodeFriendzMessage(raw)).toThrow(
      'unknown friendz message type "teleport"',
    );
    expect(decodeFriendzMessageTolerant(raw)).toEqual({
      kind: "unsupported",
      unsupported: { messageType: "teleport", reason: "unknown-type" },
    });
  });

  it("denies unknown authorizing values but normalizes unknown browse capabilities", () => {
    const unknownRole = {
      type: "knock-outcome",
      v: 1,
      status: "accepted",
      grantedRole: "owner",
    };
    expect(decodeFriendzMessageTolerant(unknownRole)).toEqual({
      kind: "unsupported",
      unsupported: {
        messageType: "knock-outcome",
        reason: "authorizing-value",
        field: "grantedRole",
      },
    });
    expect(
      decodeFriendzMessage({
        type: "hello",
        nodeId: "node-abc",
        capabilities: { browse: "future-capability" },
      }),
    ).toMatchObject({
      kind: "core",
      message: { capabilities: { browse: "knock" } },
    });
    expect(() => WireKnockScopeSchema.parse({ kind: "future-scope" })).toThrow();
  });

  it("defaults a missing version, accepts one, and reports future versions as unsupported", () => {
    expect(CoreMessageSchema.parse({ type: "profile-request" })).toEqual({
      type: "profile-request",
      v: 1,
    });
    expect(CoreMessageSchema.parse({ type: "profile-request", v: 1 }).v).toBe(1);
    expect(decodeFriendzMessageTolerant({ type: "profile-request", v: 2 })).toEqual({
      kind: "unsupported",
      unsupported: { messageType: "profile-request", reason: "version", v: 2 },
    });
    expect(
      decodeFriendzMessageTolerant({
        type: "profile-request",
        v: Number.MAX_SAFE_INTEGER,
      }),
    ).toEqual({
      kind: "unsupported",
      unsupported: {
        messageType: "profile-request",
        reason: "version",
        v: Number.MAX_SAFE_INTEGER,
      },
    });
    expect(Object.values(MAX_V).every((version) => version === 1)).toBe(true);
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
