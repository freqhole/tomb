import { describe, expect, it } from "vitest";
import {
  EffectIdSchema,
  RecordIdSchema,
  RequestIdSchema,
  UnixMillisSchema,
} from "../index.js";

const idSchemas = [
  ["record id", RecordIdSchema],
  ["request id", RequestIdSchema],
  ["effect id", EffectIdSchema],
] as const;

describe("social primitives", () => {
  it.each(idSchemas)("rejects an empty %s", (_name, schema) => {
    expect(schema.safeParse("").success).toBe(false);
  });

  it.each(idSchemas)("preserves opaque nonempty %s values", (_name, schema) => {
    for (const value of ["  ", "雪", " A "]) {
      const parsed = schema.parse(value);
      expect(parsed).toBe(value);
      expect(JSON.stringify(parsed)).toBe(JSON.stringify(value));
    }
  });

  it.each(idSchemas)("rejects nonstring %s values", (_name, schema) => {
    for (const value of [null, 1, {}, []]) {
      expect(schema.safeParse(value).success).toBe(false);
    }
  });

  it("accepts zero and the maximum safe unix millisecond value", () => {
    expect(UnixMillisSchema.parse(0)).toBe(0);
    expect(UnixMillisSchema.parse(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(JSON.stringify(UnixMillisSchema.parse(0))).toBe("0");
    expect(JSON.stringify(UnixMillisSchema.parse(Number.MAX_SAFE_INTEGER)))
      .toBe(String(Number.MAX_SAFE_INTEGER));
  });

  it("accepts integral JSON numbers with decimal or exponent notation", () => {
    for (const value of ["0.0", "-0.0", "1e3", "9007199254740991.0"]) {
      expect(UnixMillisSchema.parse(JSON.parse(value))).toBe(Number(value));
    }
  });

  it.each([
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ])("rejects invalid unix millisecond value %s", value => {
    expect(UnixMillisSchema.safeParse(value).success).toBe(false);
  });

  it("rejects nonnumber unix millisecond values", () => {
    for (const value of [null, "0", {}, []]) {
      expect(UnixMillisSchema.safeParse(value).success).toBe(false);
    }
  });
});
