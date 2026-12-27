import { describe, expect, it } from "vitest";
import type { PeerKey } from "../identity/index.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import { inboxDeterministicId, type InboxItem } from "./model.js";
import { createMemoryInboxStore } from "./memory.js";
import { runInboxStoreSuite } from "../testing/conformance/inbox.js";

const peer = "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as PeerKey;

function item(now: UnixMillis = 100 as UnixMillis): InboxItem {
  const id = inboxDeterministicId(peer, "share", "source-1" as RecordId);
  if (!id.ok) throw new Error("invalid fixture");
  return {
    id: id.value,
    rev: 1,
    updated_at: now,
    deleted_at: null,
    v: 1,
    kind: "share",
    app: "demo",
    from: peer,
    to: [peer],
    summary: { title: "shared item" },
    open: [],
    actions: ["dismiss", "open"],
    state: "new",
    expiresAt: 200 as UnixMillis,
    ext: {},
    extra: {},
  };
}

describe("memory inbox conformance", () => {
  it("rejects malformed unicode when deriving an id", () => {
    expect(inboxDeterministicId(peer, "share", "\ud800" as RecordId))
      .toEqual({ ok: false, error: { kind: "invalid-item" } });
  });

  it("deduplicates, preserves state, and tombstones due items once", async () => {
    const store = createMemoryInboxStore();
    const first = await store.insertReceived(item());
    const duplicate = await store.insertReceived(item());
    expect(first).toEqual({ ok: true, value: "inserted" });
    expect(duplicate).toEqual({ ok: true, value: "duplicate" });

    const seen = await store.setState(item().id, 1, "seen", 150 as UnixMillis);
    expect(seen.ok && seen.value.state).toBe("seen");
    expect(seen.ok && seen.value.rev).toBe(2);

    const due = await store.expireDue(200 as UnixMillis);
    expect(due).toEqual({ ok: true, value: [item().id] });
    const again = await store.expireDue(201 as UnixMillis);
    expect(again).toEqual({ ok: true, value: [] });
  });

  it("keeps app registry versions and muting isolated", async () => {
    const store = createMemoryInboxStore();
    expect(await store.registerApp({
      app: "demo",
      name: "demo app",
      kinds: ["share"],
      version: 1,
    })).toEqual({ ok: true, value: undefined });
    expect(await store.registerApp({
      app: "demo",
      name: "changed",
      kinds: ["share"],
      version: 1,
    })).toMatchObject({ ok: false });
    await store.setAppMuted("demo", true);
    expect(await store.isAppMuted("demo")).toEqual({ ok: true, value: true });
  });

  it("runs the shared conformance suite", async () => {
    await expect(runInboxStoreSuite(createMemoryInboxStore())).resolves.toBeUndefined();
  });

  it("rejects unsafe timestamps and revision overflow without mutation", async () => {
    const store = createMemoryInboxStore();
    const original = { ...item(), rev: Number.MAX_SAFE_INTEGER };
    expect(await store.insertReceived(original)).toEqual({ ok: true, value: "inserted" });
    const invalid = { ok: false, error: { kind: "invalid-item" } };
    expect(await store.setState(original.id, original.rev, "seen", -1 as UnixMillis)).toEqual(invalid);
    expect(await store.setState(original.id, original.rev, "seen", 150 as UnixMillis)).toEqual(invalid);
    expect(await store.expireDue(-1 as UnixMillis)).toEqual(invalid);
    expect(await store.expireDue(200 as UnixMillis)).toEqual(invalid);
    expect(await store.get(original.id)).toEqual({ ok: true, value: original });
  });
});
