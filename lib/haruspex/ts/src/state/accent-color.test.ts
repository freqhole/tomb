import { describe, expect, it } from "vitest";

import { accentFromHex, accentToHex } from "./accent-color.js";

describe("accent color conversion", () => {
  it("round-trips an rgb integer through the stored hex form", () => {
    expect(accentToHex(0x12abef)).toBe("#12abef");
    expect(accentFromHex("#12abef")).toBe(0x12abef);
  });

  it("preserves the zero means no accent convention", () => {
    expect(accentToHex(0)).toBe("#000000");
    expect(accentFromHex("#000000")).toBe(0);
  });

  it("preserves the Rust parser's short, long, and repeated-prefix forms", () => {
    expect(accentFromHex("#f")).toBe(0xf);
    expect(accentFromHex("1234567890")).toBe(0x1234567890);
    expect(accentFromHex("###ff")).toBe(0xff);
  });

  it("rejects malformed or out-of-range values", () => {
    expect(accentFromHex("abcdef")).toBe(0xabcdef);
    expect(accentFromHex("#12xzef")).toBeUndefined();
    expect(accentFromHex(" #12abef")).toBeUndefined();
    expect(accentFromHex("8000000000000000")).toBeUndefined();
    expect(accentFromHex("-8000000000000000")).toBe(-0x8000000000000000);
  });

  it("rejects integers that cannot be represented exactly as a JavaScript number", () => {
    expect(accentFromHex("20000000000000")).toBe(0x20000000000000);
    expect(accentFromHex("20000000000001")).toBeUndefined();
  });

  it("keeps the rgb portion of values outside the 24-bit range", () => {
    expect(accentToHex(0x12345678)).toBe("#345678");
  });
});
