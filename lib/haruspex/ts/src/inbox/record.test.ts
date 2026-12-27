import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InboxItemBodySchema, InboxItemDeliverySchema, InboxItemSchema } from "./codegen/schema.js";
import { createMemoryInboxStore } from "./memory.js";
import { inboxItemBodySpec, inboxItemFromWire, inboxItemToWire } from "./record.js";

const fixture: unknown = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url),
  "utf8",
));

describe("inbox generic record", () => {
  it("uses generated body, record and delivery schemas for the shared wire shape", () => {
    const data = fixture as Record<string, unknown>;
    expect(InboxItemBodySchema.safeParse(data).success).toBe(true);
    expect(InboxItemSchema.safeParse(data).success).toBe(true);
    const delivery = InboxItemDeliverySchema.parse({ ...data, source_item_id: "source-1" });
    expect(delivery.summary.future_summary).toEqual({ v: 2 });
    expect(delivery.offer).toMatchObject({ future_offer: { v: 3 } });
    expect(delivery.open[0]).toMatchObject({ future_link: { v: 4 } });
    expect(InboxItemDeliverySchema.safeParse({
      ...data, source_item_id: "source-1", offer: { kind: "resource", resource: "x", role: "owner" },
    }).success).toBe(false);
    expect(InboxItemDeliverySchema.safeParse({ ...data, source_item_id: "" }).success).toBe(false);
  });

  it("round-trips the shared fixture with unknown fields and extensions", () => {
    const item = inboxItemFromWire(fixture);
    expect(inboxItemBodySpec.kind).toBe("inbox_item");
    expect(inboxItemBodySpec.index(item)).toEqual([["app", "sample"]]);
    expect(item.unknownFields?.future_field).toEqual({ v: 2, text: "preserve" });
    expect(item.summary).toMatchObject({ future_summary: { v: 2 } });
    expect(item.offer).toMatchObject({ future_offer: { v: 3 } });
    expect(item.open[0]).toMatchObject({ future_link: { v: 4 } });
    expect(inboxItemToWire(item)).toEqual(fixture);
  });

  it("rejects unsafe expiry and over-limit unknown fields", () => {
    const data = fixture as Record<string, unknown>;
    expect(() => inboxItemFromWire({ ...data, expires_at: -1 })).toThrow();
    expect(() => inboxItemFromWire({ ...data, from: "invalid" })).toThrow();
    expect(() => inboxItemFromWire({ ...data, from: "ab".repeat(32) })).toThrow();
    expect(() => inboxItemFromWire({
      ...data, offer: { kind: "resource", resource: "x", role: "owner" },
    })).toThrow();
    expect(() => inboxItemFromWire({ ...data, future_field: "x".repeat(70_000) })).toThrow();
    const oversized = "x".repeat(70_000);
    expect(() => inboxItemFromWire({ ...data, summary: { title: "x", future: oversized } })).toThrow();
    expect(() => inboxItemFromWire({ ...data, offer: { kind: "group", group: "x", future: oversized } })).toThrow();
    expect(() => inboxItemFromWire({ ...data, open: [{ target: "web", url: "x", future: oversized }] })).toThrow();
    const item = inboxItemFromWire(fixture);
    const changed = { ...item, summary: { ...item.summary, future: oversized } };
    expect(() => inboxItemBodySpec.validate(changed)).toThrow();
    expect(() => inboxItemToWire(changed)).toThrow();
  });

  it("applies custom limits to nested fields on read and write", () => {
    const data = fixture as Record<string, unknown>;
    const cases = [
      { summary: { title: "x", future: "x".repeat(128) } },
      { offer: { kind: "group", group: "x", future: "x".repeat(128) } },
      { open: [{ target: "web", url: "x", future: "x".repeat(128) }] },
    ];
    for (const change of cases) {
      const wire = { ...data, ...change };
      const item = inboxItemFromWire(wire, { limits: { maxBytes: 1024, maxDepth: 8 } });
      const strict = { limits: { maxBytes: 96, maxDepth: 8 } };
      expect(() => inboxItemFromWire(wire, strict)).toThrow();
      expect(() => inboxItemToWire(item, strict)).toThrow();
    }
  });

  it("rejects invalid limits instead of bypassing bounds", () => {
    const item = inboxItemFromWire(fixture);
    for (const invalid of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      for (const limits of [
        { maxBytes: invalid, maxDepth: 8 },
        { maxBytes: 65536, maxDepth: invalid },
      ]) {
        expect(() => inboxItemFromWire(fixture, { limits })).toThrow();
        expect(() => inboxItemToWire(item, { limits })).toThrow();
      }
    }
  });

  it("preserves bounded __proto__ fields at every unknown-field level", () => {
    const data = structuredClone(fixture) as Record<string, unknown>;
    const proto: unknown = JSON.parse('{"__proto__":{"future":true}}');
    const fields = proto as Record<string, unknown>;
    const wire = {
      ...data,
      ...fields,
      summary: { ...(data.summary as object), ...fields },
      offer: { ...(data.offer as object), ...fields },
      open: [{ ...(data.open as object[])[0], ...fields }],
    };
    const roundTrip = inboxItemToWire(inboxItemFromWire(wire));
    for (const value of [
      roundTrip,
      roundTrip.summary,
      roundTrip.offer,
      (roundTrip.open as unknown[])[0],
    ]) {
      expect(Object.hasOwn(value as object, "__proto__")).toBe(true);
      expect((value as Record<string, unknown>).__proto__).toEqual({ future: true });
    }
    expect(roundTrip).toEqual(wire);

    const oversized: Record<string, unknown> = JSON.parse(
      `{"__proto__":"${"x".repeat(256)}"}`,
    );
    const limits = { maxBytes: 128, maxDepth: 8 };
    for (const change of [
      oversized,
      { summary: { title: "x", ...oversized } },
      { offer: { kind: "group", group: "x", ...oversized } },
      { open: [{ target: "web", url: "x", ...oversized }] },
    ]) {
      expect(() => inboxItemFromWire({ ...data, ...change }, { limits })).toThrow();
    }
  });

  it("rejects non-JSON and invalid Unicode even in known fields", () => {
    const data = fixture as Record<string, unknown>;
    for (const change of [
      { id: "\ud800" },
      { kind: "\udfff" },
      { summary: { title: "\ud800" } },
      { open: [{ target: "web", url: "\udfff" }] },
      { summary: { title: "x", subtitle: undefined } },
    ]) {
      expect(() => inboxItemFromWire({ ...data, ...change })).toThrow();
    }
    const item = inboxItemFromWire(data);
    expect(() => inboxItemToWire({ ...item, id: "\ud800" as typeof item.id })).toThrow();
  });

  it("preserves unknown fields in memory and rejects collisions", async () => {
    const item = inboxItemFromWire(fixture);
    const store = createMemoryInboxStore();
    expect(await store.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const loaded = await store.get(item.id);
    expect(loaded.ok && loaded.value?.unknownFields).toEqual(item.unknownFields);
    expect(loaded.ok && loaded.value && inboxItemToWire(loaded.value)).toEqual(fixture);
    const changed = { ...item, unknownFields: { future_field: { v: 3 } } };
    expect(await store.insertReceived(changed)).toEqual({
      ok: false,
      error: { kind: "id-collision" },
    });
    const changedNested = { ...item, summary: { ...item.summary, future_summary: { v: 9 } } };
    expect(await store.insertReceived(changedNested)).toEqual({
      ok: false,
      error: { kind: "id-collision" },
    });
  });
});
