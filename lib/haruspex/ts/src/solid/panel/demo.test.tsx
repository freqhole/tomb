// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createMemoryInboxStore } from "../../inbox/memory.js";
import { inboxItemFromWire } from "../../inbox/record.js";
import { loadInboxPanel } from "../../panel/store.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import { friendEdgeSchema } from "../../record/friend-edge.js";
import type { AppGrantBody } from "../../social/access/scope.js";
import type { RecordId, UnixMillis } from "../../social/core/primitives.js";
import { mountInboxPanelDemo } from "./demo.js";

describe("panel mounting demo", () => {
  it("mounts authorized inbox data alongside independent people projections", async () => {
    const raw: Record<string, unknown> = JSON.parse(readFileSync(
      new NodeURL("../../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
    ));
    const known = inboxItemFromWire(raw);
    const unknown = {
      ...known, id: "future-1" as RecordId, kind: "app:future", summary: { title: "future item" },
    };
    const store = createMemoryInboxStore();
    expect(await store.insertReceived(known)).toEqual({ ok: true, value: "inserted" });
    expect(await store.insertReceived(unknown)).toEqual({ ok: true, value: "inserted" });
    const grants: AppGrantBody[] = [{
      app: "demo", granted_at: 1, expires_at: null,
      scopes: [
        { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
      ],
    }];
    const inbox = await loadInboxPanel(
      { app: "demo" }, 100 as UnixMillis, { unlisted: "deny" }, grants,
      createExtRegistry(), DEFAULT_RECORD_LIMITS, store, 10,
    );
    if (!inbox.ok) throw new Error("demo inbox read failed");
    const edge = friendEdgeSchema().parse({
      id: "friend-1", rev: 1, updated_at: 1, deleted_at: null, v: 1,
      peer_key: known.from, peer_key_status: "resolved", iroh_node_id: null,
      status: "accepted", direction: "inbound", alias: null, tags: [], card: null, last_seen_at: null,
      created_at: 1, ext: {},
    });
    const action = vi.fn();
    const host = document.createElement("div");
    document.body.appendChild(host);
    const dispose = mountInboxPanelDemo(host, {
      inbox: inbox.value,
      friends: [edge],
      contacts: [{
        peer: known.from,
        profile: { name: "friend name", bio: null, avatar: null, accent: null },
      }],
      profile: { display_name: "my profile", ext: {} },
      onAction: action,
    });
    const click = (label: string) => {
      const button = Array.from(host.querySelectorAll("button")).find(node => node.textContent === label);
      if (!button) throw new Error(`missing ${label} button`);
      button.click();
    };
    expect(host.textContent).toContain("friend name");
    click("profile");
    expect(host.textContent).toContain("my profile");
    click("shares");
    expect(host.textContent).toContain("a shared item");
    expect(host.textContent).toContain("future item");
    expect(Array.from(host.querySelectorAll("button")).filter(button => button.textContent === "open")).toHaveLength(1);
    click("open");
    expect(action).toHaveBeenCalledWith(known.id, "open", known.rev);
    dispose();
    host.remove();
  });
});
