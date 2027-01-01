import { describe, expect, it, vi } from "vitest";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import { createMemoryInboxStore } from "./memory.js";
import { dispatchAction, InboxRegistry } from "./model.js";

describe("inbox action dispatch", () => {
  it("fails closed without reading or invoking a handler until authorized claims exist", async () => {
    const handler = { handle: vi.fn().mockResolvedValue({ kind: "done" }) };
    const registry = new InboxRegistry();
    registry.registerHandler("group-invite", handler);
    const store = createMemoryInboxStore();
    const get = vi.spyOn(store, "get");
    const setState = vi.spyOn(store, "setState");
    for (const action of ["accept", "decline", "open", "dismiss"] as const) {
      expect(await dispatchAction(
        "invite-1" as RecordId, 1, action, 100 as UnixMillis, store, registry,
      )).toEqual({ ok: true, value: { kind: "failed", error: { kind: "unavailable" } } });
    }
    expect(handler.handle).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(setState).not.toHaveBeenCalled();
  });
});
