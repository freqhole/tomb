import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createExtraCounter, ext, measureJson, withExtra } from "./extra.js";

type BoundCase = {
  name: string;
  target: "extra" | "ext";
  kind: "bytes" | "depth";
  padding?: number;
  layers?: number;
  dropped: boolean;
};
const fixture: { base: Record<string, unknown>; cases: BoundCase[] } = JSON.parse(
  readFileSync(new URL("../../../rust/fixtures/record/bounds.json", import.meta.url), "utf8"),
);

const shape = Object.fromEntries(Object.entries(fixture.base).filter(([key]) => key !== "ext").map(
  ([key, value]) => [key, value === null ? z.null() : typeof value === "number" ? z.number() : z.string()],
));
const schema = z.object(shape);

function bagFor(vector: BoundCase): Record<string, unknown> {
  if (vector.kind === "bytes") return { pad: "x".repeat(vector.padding!) };
  let value: unknown = 0;
  for (let i = 0; i < vector.layers!; i++) value = [value];
  return { pad: value };
}

describe("bounded record extensions", () => {
  it("uses shared canonical bytes and depth at exact limits", () => {
    const cases: Array<{
      name: string;
      value: Record<string, unknown>;
      canonical: string;
      depth: number;
    }> = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/record/limit-parity.json", import.meta.url), "utf8",
    ));
    for (const { value, canonical, depth } of cases) {
      const bytes = new TextEncoder().encode(canonical).byteLength;
      expect(measureJson(value)).toEqual({ bytes, depth });
      expect(withExtra(z.object({}), { maxBytes: bytes, maxDepth: depth }).parse({ ext: value }).ext)
        .toEqual(value);
      expect(() => withExtra(z.object({}), { maxBytes: bytes - 1, maxDepth: depth })
        .parse({ ext: value })).toThrow();
      expect(() => withExtra(z.object({}), { maxBytes: bytes, maxDepth: depth - 1 })
        .parse({ ext: value })).toThrow();
    }
  });

  it("measures scalars, containers, and UTF-8 bytes", () => {
    expect(measureJson(null)).toEqual({ bytes: 4, depth: 0 });
    expect(measureJson("é")).toEqual({ bytes: 4, depth: 0 });
    expect(measureJson([])).toEqual({ bytes: 2, depth: 1 });
    expect(measureJson({ a: [1, {}] })).toEqual({ bytes: 12, depth: 3 });
  });

  it("includes the required fixture base and cases", () => {
    expect(Object.keys(fixture.base)).toEqual(expect.arrayContaining([
      "id", "rev", "updated_at", "deleted_at", "v", "node_id", "status",
      "direction", "alias", "group_name", "created_at", "ext",
    ]));
    expect(fixture.cases.map(vector => vector.name)).toEqual(expect.arrayContaining([
      "extra-bytes-kept", "extra-bytes-dropped", "extra-depth-kept", "extra-depth-dropped",
      "ext-bytes-kept", "ext-bytes-dropped", "ext-depth-kept", "ext-depth-dropped",
    ]));
    for (const target of ["extra", "ext"]) {
      expect(fixture.cases.find(vector => vector.name === `${target}-bytes-kept`))
        .toMatchObject({ target, kind: "bytes", padding: 65526, dropped: false });
      expect(fixture.cases.find(vector => vector.name === `${target}-bytes-dropped`))
        .toMatchObject({ target, kind: "bytes", padding: 65527, dropped: true });
      expect(fixture.cases.find(vector => vector.name === `${target}-depth-kept`))
        .toMatchObject({ target, kind: "depth", layers: 7, dropped: false });
      expect(fixture.cases.find(vector => vector.name === `${target}-depth-dropped`))
        .toMatchObject({ target, kind: "depth", layers: 8, dropped: true });
    }
  });

  it.each(fixture.cases)("$name", vector => {
    const bag = bagFor(vector);
    const counter = createExtraCounter();
    const input = vector.target === "extra"
      ? { ...fixture.base, ...bag }
      : { ...fixture.base, ext: bag };
    const parsed = withExtra(schema, counter).parse(input);
    if (vector.target === "extra") {
      expect(Object.hasOwn(parsed, "pad")).toBe(!vector.dropped);
      expect(parsed.ext).toEqual(fixture.base.ext);
    } else {
      expect(parsed.ext).toEqual(vector.dropped ? {} : bag);
    }
    expect(counter.dropped).toBe(vector.dropped ? 1 : 0);
    expect(counter.reports).toEqual(vector.dropped ? [{
      target: vector.target, reason: vector.kind, ...measureJson(bag),
    }] : []);
  });

  it("preserves unknown fields, defaults ext, and validates known fields", () => {
    const { ext: _ext, ...base } = fixture.base;
    expect(withExtra(schema).parse({ ...base, future: { hello: "world" } })).toMatchObject({
      future: { hello: "world" }, ext: {},
    });
    expect(() => withExtra(schema).parse({ ...base, id: 1 })).toThrow(z.ZodError);
  });

  it("supports app-selected byte limits without silently dropping data", () => {
    const input = { ...fixture.base, ext: {}, pad: "xxx" };
    const bytes = measureJson({ pad: "xxx" }).bytes;
    expect(withExtra(schema, { maxBytes: bytes }).parse(input)).toMatchObject({ pad: "xxx" });
    expect(() => withExtra(schema, { maxBytes: bytes - 1 }).parse(input)).toThrow(z.ZodError);
    expect(() => withExtra(schema, { maxBytes: 16 }).parse({
      ...fixture.base, ext: { pad: "x".repeat(16) },
    })).toThrow(z.ZodError);
    expect(() => withExtra(schema, { maxBytes: 16 }).parse({
      ...fixture.base, ext: [],
    })).toThrow(z.ZodError);

    const counter = createExtraCounter();
    const parsed = withExtra(schema, { ...counter, maxBytes: bytes - 1 }).parse(input);
    expect(Object.hasOwn(parsed, "pad")).toBe(false);
    expect(counter.reports).toMatchObject([{ target: "extra", reason: "bytes" }]);
  });

  it.each([-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects an invalid byte limit: %s",
    maxBytes => {
      expect(() => withExtra(schema, { maxBytes })).toThrow(RangeError);
    },
  );

  it("drops non-JSON bags without throwing and keeps the other bag", () => {
    const counter = createExtraCounter();
    const parsed = withExtra(schema, counter).parse({
      ...fixture.base, ext: { invalid: NaN }, future: undefined,
    });
    expect(parsed.ext).toEqual({});
    expect(Object.hasOwn(parsed, "future")).toBe(false);
    expect(counter.reports.map(report => report.target)).toEqual(["extra", "ext"]);
    expect(withExtra(schema).parse({ ...fixture.base, ext: [] }).ext).toEqual({});
  });

  it("safely accesses own namespaced entries", () => {
    const get = ext("skein", z.object({ v: z.number() }));
    expect(get(fixture.base)).toEqual({ v: 1 });
    expect(get({ ext: {} })).toBeUndefined();
    expect(get({ ext: { skein: { v: "1" } } })).toBeUndefined();
    expect(ext("constructor", z.unknown())({ ext: {} })).toBeUndefined();
    expect(ext("__proto__", z.unknown())({ ext: {} })).toBeUndefined();
    expect(ext("__proto__", z.string())({ ext: JSON.parse('{"__proto__":"own"}') })).toBe("own");
    expect(get(null)).toBeUndefined();
  });
});
