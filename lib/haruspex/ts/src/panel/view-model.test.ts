import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMemoryInboxStore } from "../inbox/memory.js";
import { inboxItemFromWire } from "../inbox/record.js";
import { DEFAULT_RECORD_LIMITS } from "../record/extra.js";
import { createExtRegistry } from "../record/ext_registry.js";
import type { UnixMillis } from "../social/core/primitives.js";
import type { AppGrantBody } from "../social/access/scope.js";
import { loadInboxPanel } from "./store.js";
import { createPanelViewModel, unknownKindSummary } from "./view-model.js";

describe("panel view model", () => {
  it("projects one tab and keeps unknown kinds generic", () => {
    const unknown = unknownKindSummary("app:future", "future item");
    const view = createPanelViewModel("shares", { shares: [unknown] });
    expect(view.cards).toEqual([{ id: "app:future", title: "future item", kind: "app:future", safe: false }]);
  });

  it("reports the active tab when empty", () => {
    expect(createPanelViewModel("requests", {}).emptyText).toBe("no requests");
  });

  it("uses the supplied record limits when loading a panel", async () => {
    const raw: Record<string, unknown> = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
    ));
    raw.future_field = { payload: "x".repeat(70_000) };
    const limits = { maxBytes: 80_000, maxDepth: 8 };
    const registry = createExtRegistry();
    const item = inboxItemFromWire(raw, { limits, registry });
    const store = createMemoryInboxStore({ limits, registry });
    expect(await store.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const grants: AppGrantBody[] = [{
      app: "reader", granted_at: 1, expires_at: null,
      scopes: [
        { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
      ],
    }];
    const args = [{ app: "reader" }, 100 as UnixMillis, { unlisted: "deny" } as const, grants, registry] as const;
    const allowed = await loadInboxPanel(...args, limits, store, 10);
    expect(allowed.ok && allowed.value.shares?.[0]?.id).toBe(item.id);
    expect(await loadInboxPanel(...args, DEFAULT_RECORD_LIMITS, store, 10))
      .toEqual({ ok: false, error: { kind: "store", error: { kind: "invalid-item" } } });
    expect(await store.setState(item.id, item.rev, "dismissed", 100 as UnixMillis)).toMatchObject({ ok: true });
    expect(await loadInboxPanel(...args, limits, store, 10)).toMatchObject({ ok: true, value: { shares: [] } });
    expect(await loadInboxPanel(...args, limits, store, 10, true)).toMatchObject({
      ok: true, value: { shares: [{ id: item.id }] },
    });
  });
});
