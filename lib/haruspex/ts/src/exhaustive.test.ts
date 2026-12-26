import { describe, expect, it } from "vitest";

import { assertUnreachable, denyUnknown } from "./exhaustive.js";

describe("exhaustive helpers", () => {
  it("reports unreachable values with and without context", () => {
    expect(() => assertUnreachable("x" as never, "demo")).toThrow(
      'unreachable (demo): "x"',
    );
    expect(() => assertUnreachable("x" as never)).toThrow('unreachable: "x"');
  });

  it("falls back when JSON cannot serialize a value", () => {
    expect(() => assertUnreachable(1n as never, "demo")).toThrow(
      /^unreachable/,
    );
  });

  it("denies unknown access values", () => {
    expect(denyUnknown("x" as never)).toBe(false);
  });

  it("enforces a compile-time exhaustiveness guarantee", () => {
    function handled(value: "a" | "b"): "a" {
      switch (value) {
        case "a":
          return value;
        default:
          // @ts-expect-error value must be never in the default branch
          return assertUnreachable(value);
      }
    }

    expect(handled("a")).toBe("a");
  });
});
