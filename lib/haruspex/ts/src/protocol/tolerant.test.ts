import { describe, expect, it } from "vitest";

import {
  dropUnsupportedDigestEntries,
  findUnknownAuthorizingValue,
  isRequestType,
  buildUnsupportedReply,
  describeUnsupported,
} from "./tolerant.js";
import { MAX_V } from "./versions.js";

describe("findUnknownAuthorizingValue", () => {
  it.each([
    ["knock-outcome", { status: "future" }, "status"],
    ["knock-outcome", { status: "accepted", grantedRole: "owner" }, "grantedRole"],
    ["acl-change", { newRole: "owner" }, "newRole"],
    ["knock-request", { scope: { kind: "future" } }, "scope.kind"],
    [
      "knock-request",
      { scope: { kind: "resource", resourceId: "r1", requestedRole: "owner" } },
      "scope.requestedRole",
    ],
  ] as const)("returns the unsupported field for %s", (messageType, fields, expected) => {
    expect(findUnknownAuthorizingValue(messageType, fields)).toBe(expected);
  });

  it.each([
    ["knock-outcome", { status: "accepted", grantedRole: "member" }],
    ["knock-outcome", { status: "accepted", grantedRole: 1 }],
    ["acl-change", { newRole: "admin" }],
    ["acl-change", { newRole: null }],
    ["knock-request", { scope: { kind: "browse" } }],
    ["knock-request", { scope: { kind: "resource", resourceId: "r1" } }],
    ["knock-request", { scope: { kind: "resource", requestedRole: 1 } }],
    ["gossip-digest", { pendingKnocks: [] }],
    ["heartbeat", {}],
  ] as const)("does not classify a valid, missing, or non-string value as unknown", (type, fields) => {
    expect(findUnknownAuthorizingValue(type, fields)).toBeNull();
  });

  it("does not classify gossip-digest outcome entries as direct authorizing values", () => {
    expect(
      findUnknownAuthorizingValue("gossip-digest", {
        friendRequestOutcomes: [{ outcome: "expired" }],
      }),
    ).toBeNull();
  });
});

describe("dropUnsupportedDigestEntries", () => {
  it("drops only unsupported access values, preserves order, and does not mutate", () => {
    const first = { scope: { kind: "future" }, marker: 1 };
    const good = { scope: { kind: "browse" }, marker: 2 };
    const third = {
      scope: { kind: "resource", resourceId: "r1", requestedRole: "owner" },
      marker: 3,
    };
    const malformed = { scope: { kind: "resource", requestedRole: 1 }, marker: 4 };
    const noScope = { marker: 5 };
    const notObject = "entry";
    const input = {
      type: "gossip-digest",
      pendingKnocks: [first, good, third, malformed, noScope, notObject],
    };
    const result = dropUnsupportedDigestEntries(input);
    expect(result.dropped).toBe(2);
    expect(result.obj).toEqual({
      type: "gossip-digest",
      pendingKnocks: [good, malformed, noScope, notObject],
    });
    expect(input.pendingKnocks).toEqual([first, good, third, malformed, noScope, notObject]);
    expect(result.obj).not.toBe(input);
    expect(result.obj.pendingKnocks).not.toBe(input.pendingKnocks);
  });

  it("copies without changing a missing or non-array pendingKnocks value", () => {
    const missing = { type: "gossip-digest" };
    const malformed = { type: "gossip-digest", pendingKnocks: "bad" };
    expect(dropUnsupportedDigestEntries(missing)).toEqual({ obj: missing, dropped: 0 });
    expect(dropUnsupportedDigestEntries(missing).obj).not.toBe(missing);
    expect(dropUnsupportedDigestEntries(malformed)).toEqual({ obj: malformed, dropped: 0 });
  });

  it("drops unknown friend-request outcomes but keeps known outcomes", () => {
    const input = {
      type: "gossip-digest",
      friendRequestOutcomes: [{ outcome: "accepted" }, { outcome: "expired" }],
    };
    expect(dropUnsupportedDigestEntries(input)).toEqual({
      obj: {
        type: "gossip-digest",
        friendRequestOutcomes: [{ outcome: "accepted" }],
      },
      dropped: 1,
    });
    expect(dropUnsupportedDigestEntries({
      type: "gossip-digest",
      friendRequestOutcomes: [{ outcome: "accepted" }, { outcome: "rejected" }],
    }).dropped).toBe(0);
  });

  it("leaves non-string outcome values for strict parsing", () => {
    const input = {
      type: "gossip-digest",
      friendRequestOutcomes: [{ outcome: 5 }],
    };
    expect(dropUnsupportedDigestEntries(input)).toEqual({ obj: input, dropped: 0 });
  });

  it("counts unknown pending-knock and friend-request outcome entries together", () => {
    const input = {
      type: "gossip-digest",
      pendingKnocks: [{ scope: { kind: "future" } }],
      friendRequestOutcomes: [{ outcome: "expired" }],
    };
    expect(dropUnsupportedDigestEntries(input).dropped).toBe(2);
  });
});

describe("unsupported replies and descriptions", () => {
  it("uses the exact request predicate", () => {
    expect(isRequestType("hello")).toBe(true);
    expect(isRequestType("hello-ok")).toBe(false);
    expect(isRequestType("profile-request")).toBe(true);
    expect(isRequestType("teleport-request")).toBe(true);
    expect(isRequestType("request-profile")).toBe(false);
  });

  it("builds exact unsupported replies for requests and none for notifications", () => {
    const request = { messageType: "teleport-request", reason: "unknown-type" } as const;
    expect(buildUnsupportedReply(request)).toEqual({
      type: "error",
      v: 1,
      code: "unsupported",
      message: 'unknown friendz message type "teleport-request"',
    });
    expect(buildUnsupportedReply({ messageType: "heartbeat", reason: "version", v: 2 })).toBeNull();
    expect(
      buildUnsupportedReply({
        messageType: "hello",
        reason: "authorizing-value",
        field: "scope.kind",
      }),
    ).toEqual({
      type: "error",
      v: 1,
      code: "unsupported",
      message: 'unsupported value in "scope.kind" of friendz message type "hello"',
    });
  });

  it("describes every unsupported reason exactly", () => {
    expect(describeUnsupported({ messageType: "new-kind", reason: "unknown-type" })).toBe(
      'unknown friendz message type "new-kind"',
    );
    expect(describeUnsupported({ messageType: "heartbeat", reason: "version", v: 2 })).toBe(
      'unsupported version 2 of friendz message type "heartbeat"',
    );
    expect(
      describeUnsupported({
        messageType: "acl-change",
        reason: "authorizing-value",
        field: "newRole",
      }),
    ).toBe('unsupported value in "newRole" of friendz message type "acl-change"');
  });

  it("keeps the max-version registry in the agreed core-kind order", () => {
    expect(Object.keys(MAX_V)).toEqual([
      "profile-request",
      "profile-response",
      "friend-request",
      "friend-accept",
      "friend-accept-ack",
      "friend-reject",
      "friend-remove",
      "heartbeat",
      "offline-announcement",
      "hello",
      "hello-ok",
      "knock-request",
      "knock-ack",
      "knock-outcome",
      "invite-request",
      "invite-reply",
      "identity-update",
      "acl-change",
      "gossip-digest",
      "blob-seek",
      "blob-offer",
      "error",
    ]);
  });
});
