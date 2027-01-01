import { describe, expect, it } from "vitest";
import { peerKeyCanonical, peerKeyInput } from "./schema.js";

const bare = "ab".repeat(32);
const canonical = `ed25519-v1:${bare}`;

describe("peer key schema policies", () => {
  it("normalizes input while preserving unknown versioned schemes", () => {
    for (const text of [bare, canonical, `ed25519-v1:${bare.toUpperCase()}`, `  ${canonical}  `]) {
      expect(peerKeyInput.parse(text)).toBe(canonical);
    }
    expect(peerKeyInput.parse("future-v1:ABCD")).toBe("future-v1:abcd");
    expect(peerKeyInput.safeParse("ed25519-v1:aa").success).toBe(false);
    expect(peerKeyInput.safeParse("unknown:abcd").success).toBe(false);
  });

  it("accepts only canonical text, including unknown versioned schemes", () => {
    expect(peerKeyCanonical.parse(canonical)).toBe(canonical);
    expect(peerKeyCanonical.parse("future-v1:abcd")).toBe("future-v1:abcd");
    for (const text of [bare, `ed25519-v1:${bare.toUpperCase()}`, ` ${canonical} `, "ed25519-v1:aa", "unknown:abcd"]) {
      expect(peerKeyCanonical.safeParse(text).success).toBe(false);
    }
  });
});
