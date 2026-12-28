import { describe, expect, it } from "vitest";
import { bridgeAppRelaySchema } from "../peer/schema.js";
import { storedAppRelaySchema } from "./schema.js";

describe("app relay compatibility", () => {
  const key = `ed25519-v1:${"ab".repeat(32)}`;
  const relay = { key, provides: true, checkedAt: 1 };

  it("rejects unknown fields for stored registrations and strips them from bridge replies", () => {
    const extended = { ...relay, future: true };
    expect(storedAppRelaySchema.safeParse(extended).success).toBe(false);
    expect(bridgeAppRelaySchema.parse(extended)).toEqual(relay);
  });

  it("preserves relay key normalization and timestamp bounds", () => {
    const bare = { ...relay, key: "AB".repeat(32) };
    expect(storedAppRelaySchema.parse(bare).key).toBe(key);
    expect(bridgeAppRelaySchema.parse(bare).key).toBe(key);
    for (const checkedAt of [-1, null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(storedAppRelaySchema.safeParse({ ...relay, checkedAt }).success).toBe(false);
      expect(bridgeAppRelaySchema.safeParse({ ...relay, checkedAt }).success).toBe(false);
    }
  });
});
