import { describe, expect, it } from "vitest";

import type { PeerKey } from "../identity/index.js";
import { decodeFriendzMessage, encodeFriendzMessageToJson } from "../protocol/codec.js";
import { friendOutcomeBody, friendRequestBody } from "./wire-messages.js";

const from = `ed25519-v1:${"a".repeat(64)}` as PeerKey;

describe("direct friend message bodies", () => {
  it("decode through the codec and round-trip unchanged", () => {
    const bodies = [
      friendRequestBody({
        from,
        introduction: {
          name: "n", bio: "b", avatar: "data:image/png;base64,AA", accent: 3, message: "hi", via: null, vouchedBy: null,
        },
        requestId: "r1",
        sentAt: 10,
        expiresAt: 20,
      }),
      friendOutcomeBody({
        from, outcome: "accepted", profile: { name: "n", bio: "b" }, requestId: "r1", resolvedAt: 12, requestDeadline: 20,
      }),
      friendOutcomeBody({
        from, outcome: "rejected", profile: null, requestId: "r1", resolvedAt: 12, requestDeadline: null,
      }),
    ];
    for (const body of bodies) {
      expect(encodeFriendzMessageToJson(decodeFriendzMessage(body))).toEqual(body);
    }
  });

  it("does not send a content-addressed avatar on the inline wire", () => {
    const body = friendRequestBody({
      from,
      introduction: { name: "n", bio: null, avatar: "blake3:abc", accent: null, message: null, via: null, vouchedBy: null },
      requestId: "r1", sentAt: 1, expiresAt: 2,
    });
    expect(body).not.toHaveProperty("avatarDataUrl");
  });
});
