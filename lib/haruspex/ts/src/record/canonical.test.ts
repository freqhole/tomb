import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CanonicalJsonError, canonicalJson } from "./canonical.js";

const vectors: Array<{ name: string; input: string; canonical: string }> = JSON.parse(
  readFileSync(new URL("../../../rust/fixtures/record/canonical.json", import.meta.url), "utf8"),
);
const decode = (value: Uint8Array) => new TextDecoder().decode(value);

describe("canonical JSON", () => {
  it("includes the required vectors", () => {
    const names = vectors.map(vector => vector.name);
    for (const name of [
      "sorted-keys", "nested-sort", "no-whitespace", "array-order", "empty-containers",
      "literals", "integers", "fractions", "large-exponent", "small-exponent",
      "string-escapes", "unicode-raw", "utf16-key-order",
    ]) expect(names).toContain(name);
  });

  it.each(vectors)("$name", ({ input, canonical }) => {
    expect(decode(canonicalJson(JSON.parse(input)))).toBe(canonical);
    expect(decode(canonicalJson(JSON.parse(canonical)))).toBe(canonical);
  });

  it.each([
    undefined, () => {}, Symbol("x"), 1n, NaN, Infinity, -Infinity,
    { bad: undefined }, new Date(), new Map(), "\ud800", { "\udfff": 1 },
  ])("rejects non-JSON values", value => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
  });

  it("rejects sparse arrays and cycles", () => {
    const cycle: unknown[] = [];
    cycle.push(cycle);
    expect(() => canonicalJson(new Array(1))).toThrow(CanonicalJsonError);
    expect(() => canonicalJson(cycle)).toThrow(CanonicalJsonError);
  });
});
