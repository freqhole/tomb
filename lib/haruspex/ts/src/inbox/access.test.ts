import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createExtRegistry } from "../record/ext_registry.js";
import { DEFAULT_RECORD_LIMITS } from "../record/extra.js";
import type { AppGrantBody, ScopedVerb } from "../social/access/scope.js";
import type { UnixMillis } from "../social/core/primitives.js";
import { dispatchInboxAuthorized, listInboxAuthorized } from "./access.js";
import { createMemoryInboxStore } from "./memory.js";
import { inboxItemFromWire } from "./record.js";

describe("authorized inbox read", () => {
  it("checks the dataset before storage and every returned extension namespace", async () => {
    const raw: unknown = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
    ));
    const item = inboxItemFromWire(raw);
    const store = createMemoryInboxStore();
    await store.insertReceived(item);
    const list = vi.spyOn(store, "list");
    const caller = { app: "reader" };
    const policy = { unlisted: "deny" } as const;
    const registry = createExtRegistry();
    const query = { limit: 10 };
    const now = 100 as UnixMillis;
    const dataset: AppGrantBody = {
      app: caller.app, granted_at: 1, expires_at: null,
      scopes: [{ scope: { kind: "dataset", name: "inbox" }, verb: "read" }],
    };
    const namespace: AppGrantBody = {
      app: caller.app, granted_at: 1, expires_at: null,
      scopes: [{ scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" }],
    };
    expect(await listInboxAuthorized(caller, query, now, policy, [], registry, DEFAULT_RECORD_LIMITS, store))
      .toEqual({ ok: false, error: { kind: "denied" } });
    expect(list).not.toHaveBeenCalled();
    expect(await listInboxAuthorized(caller, query, now, policy, [dataset], registry, DEFAULT_RECORD_LIMITS, store))
      .toEqual({ ok: false, error: { kind: "denied" } });
    expect(await listInboxAuthorized(caller, query, now, policy, [dataset, namespace], registry, DEFAULT_RECORD_LIMITS, store))
      .toEqual({ ok: true, value: [item] });
  });

  describe("authorized local dismissal", () => {
    it("uses the trusted authorization snapshot across asynchronous storage reads", async () => {
      const raw: unknown = JSON.parse(readFileSync(
        new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
      ));
      for (const change of ["grant", "registry"] as const) {
        const item = inboxItemFromWire(raw);
        const store = createMemoryInboxStore();
        await store.insertReceived(item);
        const registry = createExtRegistry();
        const scopes: ScopedVerb[] = [
          { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
          { scope: { kind: "dataset", name: "inbox" }, verb: "write" },
          { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
        ];
        const grants: AppGrantBody[] = [{ app: "reader", granted_at: 1, expires_at: null, scopes }];
        const originalGet = store.get.bind(store);
        vi.spyOn(store, "get").mockImplementation(async id => {
          if (change === "grant") {
            scopes.push({ scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "write" });
          } else {
            registry.register({
              namespace: "app.future", owner: "reader", version: 1,
              carriageKinds: ["inbox_item"], maxBytes: 65536, validateV1: () => true,
            });
          }
          return originalGet(id);
        });
        expect(await dispatchInboxAuthorized(
          { app: "reader" }, item.id, item.rev, "dismiss", 100 as UnixMillis,
          { unlisted: "deny" }, grants, registry, DEFAULT_RECORD_LIMITS, store,
        )).toEqual({ ok: false, error: { kind: "denied" } });
        expect(await originalGet(item.id)).toMatchObject({ ok: true, value: { state: "new", rev: 1 } });
      }
    });

    it("requires dataset and namespace read and write before changing state", async () => {
      const raw: unknown = JSON.parse(readFileSync(
        new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
      ));
      const item = inboxItemFromWire(raw);
      const store = createMemoryInboxStore();
      await store.insertReceived(item);
      const get = vi.spyOn(store, "get");
      const setState = vi.spyOn(store, "setState");
      const caller = { app: "reader" };
      const policy = { unlisted: "deny" } as const;
      const registry = createExtRegistry();
      const grants: AppGrantBody[] = [{
        app: caller.app, granted_at: 1, expires_at: null,
        scopes: [
          { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
          { scope: { kind: "dataset", name: "inbox" }, verb: "write" },
          { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
          { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "write" },
        ],
      }];
      const call = (selected: AppGrantBody[], now = 100 as UnixMillis, rev = 1) =>
        dispatchInboxAuthorized(caller, item.id, rev, "dismiss", now, policy, selected, registry, DEFAULT_RECORD_LIMITS, store);
      const denied = { ok: false, error: { kind: "denied" } };
      expect(await call([])).toEqual(denied);
      expect(get).not.toHaveBeenCalled();
      for (const action of ["accept", "decline", "open"] as const) {
        expect(await dispatchInboxAuthorized(
          caller, item.id, 1, action, 100 as UnixMillis, policy, grants,
          registry, DEFAULT_RECORD_LIMITS, store,
        )).toEqual({ ok: false, error: { kind: "unavailable" } });
      }
      expect(get).not.toHaveBeenCalled();
      for (let index = 0; index < grants[0]!.scopes.length; index++) {
        expect(await call([{ ...grants[0]!, scopes: grants[0]!.scopes.filter((_, n) => n !== index) }]))
          .toEqual(denied);
      }
      expect(setState).not.toHaveBeenCalled();
      expect(await call(grants, 200 as UnixMillis)).toEqual({ ok: false, error: { kind: "invalid-action" } });
      expect(await call(grants, 100 as UnixMillis, 2)).toEqual({
        ok: false, error: { kind: "store", error: { kind: "revision-conflict" } },
      });
      expect(await call(grants)).toEqual({ ok: true, value: undefined });
      expect(await store.get(item.id)).toMatchObject({ ok: true, value: { state: "dismissed", rev: 2 } });
      expect(await call(grants)).toEqual({
        ok: false, error: { kind: "store", error: { kind: "revision-conflict" } },
      });
      expect(setState).toHaveBeenCalledTimes(1);
    });

    it("does not dismiss an item that did not offer the action", async () => {
      const raw: Record<string, unknown> = JSON.parse(readFileSync(
        new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
      ));
      raw.actions = ["open"];
      const item = inboxItemFromWire(raw);
      const store = createMemoryInboxStore();
      await store.insertReceived(item);
      const grants: AppGrantBody[] = [{
        app: "reader", granted_at: 1, expires_at: null,
        scopes: [
          { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
          { scope: { kind: "dataset", name: "inbox" }, verb: "write" },
          { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
          { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "write" },
        ],
      }];
      expect(await dispatchInboxAuthorized(
        { app: "reader" }, item.id, 1, "dismiss", 100 as UnixMillis,
        { unlisted: "deny" }, grants, createExtRegistry(), DEFAULT_RECORD_LIMITS, store,
      )).toEqual({ ok: false, error: { kind: "invalid-action" } });
      expect(await store.get(item.id)).toEqual({ ok: true, value: item });
    });
  });

  it("uses the supplied limits without dropping data above the default", async () => {
    const raw: Record<string, unknown> = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
    ));
    raw.future_field = { payload: "x".repeat(70_000) };
    const registry = createExtRegistry();
    const limits = { maxBytes: 80_000, maxDepth: 8 };
    const item = inboxItemFromWire(raw, { registry, limits });
    const store = createMemoryInboxStore({ registry, limits });
    expect(await store.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const caller = { app: "reader" };
    const policy = { unlisted: "deny" } as const;
    const grants: AppGrantBody[] = [{
      app: caller.app, granted_at: 1, expires_at: null,
      scopes: [
        { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
      ],
    }];
    const args = [caller, { limit: 10 }, 100 as UnixMillis, policy, grants, registry] as const;
    expect(await listInboxAuthorized(...args, limits, store)).toEqual({ ok: true, value: [item] });
    const invalid = { ok: false, error: { kind: "store", error: { kind: "invalid-item" } } };
    expect(await listInboxAuthorized(...args, DEFAULT_RECORD_LIMITS, store)).toEqual(invalid);
    expect(await listInboxAuthorized(...args, { maxBytes: 69_000, maxDepth: 8 }, store)).toEqual(invalid);
    expect(await listInboxAuthorized(...args, { maxBytes: NaN, maxDepth: 8 }, store)).toEqual(invalid);
    const selected = { ...limits };
    const originalList = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementation(async query => {
      selected.maxBytes = 1;
      return originalList(query);
    });
    expect(await listInboxAuthorized(...args, selected, store)).toEqual({ ok: true, value: [item] });
  });
});
