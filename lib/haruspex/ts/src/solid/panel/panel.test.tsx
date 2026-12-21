// @vitest-environment jsdom

import { render } from "solid-js/web";
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createMemoryInboxStore } from "../../inbox/memory.js";
import { inboxItemFromWire } from "../../inbox/record.js";
import { loadInboxPanel } from "../../panel/store.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import type { RecordId, UnixMillis } from "../../social/core/primitives.js";
import type { AppGrantBody } from "../../social/access/scope.js";
import { InboxPanel } from "./panel.js";

describe("InboxPanel", () => {
  it("does not render a permission action before fenced dispatch exists", () => {
    const action = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <InboxPanel
        initialTab="requests"
        onAction={action}
        input={{
          requests: [
            { id: "known-1", title: "friend request", kind: "friend-request", safe: true, action: "accept" },
            { id: "unknown-1", title: "future app item", kind: "app:future", safe: false },
          ],
        }}
      />
    ), host);

    expect(host.textContent).toContain("friend request");
    expect(host.textContent).toContain("future app item");
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.some(button => button.textContent === "accept")).toBe(false);
    expect(buttons.some(button => button.textContent === "open")).toBe(false);
    expect(action).not.toHaveBeenCalled();
    dispose();
  });

  it("renders authorized stored items and routes only a known open action", async () => {
    const raw: Record<string, unknown> = JSON.parse(readFileSync(
      new NodeURL("../../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
    ));
    const known = inboxItemFromWire({ ...raw, kind: "friend-request" });
    const unknown = {
      ...known, id: "future-1" as RecordId, kind: "app:future",
      summary: { title: "future item" },
    };
    const store = createMemoryInboxStore();
    expect(await store.insertReceived(known)).toEqual({ ok: true, value: "inserted" });
    expect(await store.insertReceived(unknown)).toEqual({ ok: true, value: "inserted" });
    const grants: AppGrantBody[] = [{
      app: "reader", granted_at: 1, expires_at: null,
      scopes: [
        { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
      ],
    }];
    const args = [{ app: "reader" }, 100 as UnixMillis, { unlisted: "deny" } as const,
      grants, createExtRegistry(), DEFAULT_RECORD_LIMITS, store, 10] as const;
    const loaded = await loadInboxPanel(...args);
    if (!loaded.ok) throw new Error("panel read failed");
    const action = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = render(() => (
      <InboxPanel input={loaded.value} initialTab="requests" onAction={action} />
    ), host);
    expect(host.textContent).toContain(known.summary.title);
    Array.from(host.querySelectorAll("button")).find(button => button.textContent === "open")?.click();
    expect(action).toHaveBeenCalledWith(known.id, "open", known.rev);
    Array.from(host.querySelectorAll("button")).find(button => button.textContent === "shares")?.click();
    expect(host.textContent).toContain("future item");
    expect(Array.from(host.querySelectorAll("button")).some(button => button.textContent === "open")).toBe(false);
    dispose();
    await store.setAppMuted(known.app, true);
    const muted = await loadInboxPanel(...args);
    expect(muted.ok && muted.value.requests).toEqual([]);
    expect(muted.ok && muted.value.shares).toEqual([]);
    const denied = await loadInboxPanel(args[0], args[1], args[2], [], args[4], args[5], store, 10);
    expect(denied).toEqual({ ok: false, error: { kind: "denied" } });
  });
});
