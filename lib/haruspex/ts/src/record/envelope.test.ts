import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EnvelopeSchema, bumpRev } from "./envelope.js";

const fixture: {
  valid: Array<{ name: string; value: Record<string, unknown> }>;
  invalid: Array<{ name: string; value: Record<string, unknown> }>;
} = JSON.parse(readFileSync(new URL("../../../rust/fixtures/record/envelope.json", import.meta.url), "utf8"));

describe("record envelope", () => {
  it("includes required vectors", () => {
    expect(fixture.valid.map(vector => vector.name)).toEqual(expect.arrayContaining([
      "active", "deleted", "omitted-deleted-at",
    ]));
    expect(fixture.invalid.map(vector => vector.name)).toEqual(expect.arrayContaining([
      "missing-id", "empty-id", "negative-rev", "fractional-rev", "string-rev",
      "zero-v", "missing-v", "missing-updated-at", "string-deleted-at",
    ]));
  });

  it.each(fixture.valid)("accepts $name", ({ value }) => {
    const parsed = EnvelopeSchema.safeParse(value);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.deleted_at).toBe(value.deleted_at ?? null);
  });

  it.each(fixture.invalid)("rejects $name", ({ value }) => {
    expect(EnvelopeSchema.safeParse(value).success).toBe(false);
  });

  it("bumps a copy with the supplied time and preserves a tombstone", () => {
    const original = EnvelopeSchema.parse(fixture.valid.find(vector => vector.name === "deleted")!.value);
    const bumped = bumpRev(original, -1);
    expect(bumped).not.toBe(original);
    expect(bumped).toEqual({ ...original, rev: original.rev + 1, updated_at: -1 });
    expect(original.rev).toBe(7);
    expect(bumped.deleted_at).toBe(original.deleted_at);
    expect(EnvelopeSchema.parse(fixture.valid.find(vector => vector.name === "omitted-deleted-at")!.value).deleted_at).toBeNull();
  });
});
