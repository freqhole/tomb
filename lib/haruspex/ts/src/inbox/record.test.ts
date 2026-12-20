import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMemoryInboxStore } from "./memory.js";
import { inboxItemBodySpec, inboxItemFromWire, inboxItemToWire } from "./record.js";

const fixture: unknown = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url),
  "utf8",
));

describe("inbox generic record", () => {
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
