import "fake-indexeddb/auto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parsePeerKey, type PeerKey } from "../identity/index.js";
import { createExtRegistry } from "../record/ext_registry.js";
import { SocialStoreError, type SocialSnapshot } from "../social/core/contracts.js";
import { createIndexedDbSocialStore } from "../social/store/idb.js";
import { createMemorySocialStore } from "../social/store/memory.js";
import { defaultSocialPolicy } from "../social/policy/validate.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import type { AppGrantBody } from "../social/access/scope.js";
import { dispatchInboxAuthorized, listInboxAuthorized } from "./access.js";
import { runInboxStoreSuite } from "../testing/conformance/inbox.js";
import { inboxItemFromWire, inboxItemToWire } from "./record.js";
import { createSocialInboxStore } from "./social-store.js";

const peer = parsePeerKey("ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const otherPeer = parsePeerKey("ed25519-v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
if (!peer.ok || !otherPeer.ok) throw new Error("invalid test peer");

const fixture = JSON.parse(readFileSync(
  new URL("../../../rust/fixtures/inbox/item-record.json", import.meta.url), "utf8",
)) as Record<string, unknown>;

const options = {
  record: { limits: { maxBytes: 80_000, maxDepth: 8 } },
  opaqueLimits: { maxBytes: 160_000, maxDepth: 20 },
};

function snapshot(localPeer: PeerKey): SocialSnapshot {
  return {
    localPeer,
    policy: defaultSocialPolicy(),
    edges: [],
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [],
    groupMemberships: null,
  };
}

describe("social-backed inbox", () => {
  it("persists one authorized dismissal when two callers race", async () => {
    const name = "inbox-authorized-dismiss";
    const make = () => createSocialInboxStore(
      createIndexedDbSocialStore(name, snapshot(peer.peer_key)), options,
    );
    const first = make();
    const second = make();
    const item = inboxItemFromWire(fixture, options.record);
    expect(await first.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const grants: AppGrantBody[] = [{
      app: "reader", granted_at: 1, expires_at: null,
      scopes: [
        { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
        { scope: { kind: "dataset", name: "inbox" }, verb: "write" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "write" },
      ],
    }];
    const args = [
      { app: "reader" }, item.id, item.rev, "dismiss" as const, 100 as UnixMillis,
      { unlisted: "deny" } as const, grants, createExtRegistry(), options.record.limits,
    ] as const;
    const results = await Promise.all([
      dispatchInboxAuthorized(...args, first),
      dispatchInboxAuthorized(...args, second),
    ]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok)).toEqual([{
      ok: false, error: { kind: "store", error: { kind: "revision-conflict" } },
    }]);
    expect(await make().get(item.id)).toMatchObject({
      ok: true, value: { state: "dismissed", rev: item.rev + 1 },
    });
  });

  it("runs shared conformance over the social memory store", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    await expect(runInboxStoreSuite(createSocialInboxStore(social, options))).resolves.toBeUndefined();
  });

  it("runs shared conformance over IndexedDB", async () => {
    const social = createIndexedDbSocialStore("inbox-social-conformance", snapshot(peer.peer_key));
    await expect(runInboxStoreSuite(createSocialInboxStore(social, options))).resolves.toBeUndefined();
  });

  it("persists tombstones, registry data and muted apps without crossing owners", async () => {
    const name = "inbox-social-persistence";
    const social = createIndexedDbSocialStore(name, snapshot(peer.peer_key));
    const store = createSocialInboxStore(social, options);
    const item = inboxItemFromWire(fixture, options.record);
    expect(await store.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    expect(await store.registerApp({ app: "demo", name: "demo", description: "  a place to share  ", kinds: ["share"], version: 1 }))
      .toEqual({ ok: true, value: undefined });
    expect(await store.setAppMuted("demo", true)).toEqual({ ok: true, value: undefined });
    expect(await store.expireDue(item.expiresAt)).toEqual({ ok: true, value: [item.id] });
    const socialWrite = await social.begin();
    await socialWrite.commit();

    const reopened = createSocialInboxStore(
      createIndexedDbSocialStore(name, snapshot(peer.peer_key)), options,
    );
    const stored = await reopened.get(item.id);
    expect(stored.ok && stored.value?.deleted_at).toBe(item.expiresAt);
    expect(await reopened.insertReceived(item)).toEqual({ ok: true, value: "duplicate" });
    expect(await reopened.isAppMuted("demo")).toEqual({ ok: true, value: true });
    expect(await reopened.getApp("demo")).toMatchObject({ ok: true, value: { name: "demo", description: "a place to share" } });

    const other = createSocialInboxStore(
      createIndexedDbSocialStore(name, snapshot(otherPeer.peer_key)), options,
    );
    expect(await other.get(item.id)).toEqual({ ok: true, value: null });
    expect(await other.isAppMuted("demo")).toEqual({ ok: true, value: false });
    expect(await other.getApp("demo")).toEqual({ ok: true, value: null });
  });

  it("keeps an account inbox across peer changes without adopting a peer partition", async () => {
    const name = "inbox-social-account-owner";
    const owner = { kind: "account" as const, accountId: "e10b3e4c-9e2d-49a2-8ab3-8783c60c25b4" };
    const first = createSocialInboxStore(
      createIndexedDbSocialStore(name, snapshot(peer.peer_key), undefined, owner), options,
    );
    const item = inboxItemFromWire(fixture, options.record);
    expect(await first.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const rotated = createSocialInboxStore(
      createIndexedDbSocialStore(name, snapshot(otherPeer.peer_key), undefined, owner), options,
    );
    expect(await rotated.get(item.id)).toMatchObject({ ok: true, value: { id: item.id } });
    const peerPartition = createSocialInboxStore(
      createIndexedDbSocialStore(name, snapshot(peer.peer_key)), options,
    );
    expect(await peerPartition.get(item.id)).toEqual({ ok: true, value: null });
  });

  it("stores app registrations in the shared wire shape", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    const store = createSocialInboxStore(social, options);
    const fixture = JSON.parse(readFileSync(
      new URL("../../../rust/fixtures/inbox/app-record.json", import.meta.url), "utf8",
    ));
    const entry = {
      app: "demo", name: "demo", kinds: ["share"], version: 1,
      webUrlTemplate: "https://example.test/{id}", description: "  a place to share  ",
    };
    expect(await store.registerApp(entry)).toEqual({ ok: true, value: undefined });
    const tx = await social.begin();
    const row = await tx.loadOpaque("inbox_app", "app:demo" as RecordId, options.opaqueLimits);
    expect(row?.value).toEqual(fixture);
    if (!row) throw new Error("app record missing");
    await tx.compareExchangeOpaque("inbox_app", row.id, row.revision, {
      ...row, revision: row.revision + 1, value: { ...fixture, future: { label: "ignored" } },
    }, options.opaqueLimits);
    await tx.commit();
    const reopened = createSocialInboxStore(social, options);
    expect(await reopened.listApps()).toEqual({
      ok: true, value: [expect.objectContaining({ description: "a place to share" })],
    });
    expect(await reopened.registerApp(entry)).toEqual({ ok: true, value: undefined });
    expect(await reopened.registerApp({ ...entry, description: " ", version: 2 })).toEqual({ ok: true, value: undefined });
    const read = await social.begin();
    const cleared = await read.loadOpaque("inbox_app", row.id, options.opaqueLimits);
    await read.rollback();
    expect(cleared?.value).not.toHaveProperty("description");
    expect(await reopened.getApp(entry.app)).toEqual({ ok: true, value: expect.not.objectContaining({ description: expect.anything() }) });
  });

  it("authorizes dataset and extension reads from IndexedDB", async () => {
    const store = createSocialInboxStore(
      createIndexedDbSocialStore("inbox-social-authorized", snapshot(peer.peer_key)), options,
    );
    const item = inboxItemFromWire(fixture, options.record);
    expect(await store.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const caller = { app: "reader" };
    const grants: AppGrantBody[] = [{
      app: caller.app,
      granted_at: 1,
      expires_at: null,
      scopes: [
        { scope: { kind: "dataset", name: "inbox" }, verb: "read" },
        { scope: { kind: "ext_namespace", namespace: "app.future" }, verb: "read" },
      ],
    }];
    const args = [caller, { limit: 10 }, 100 as UnixMillis, { unlisted: "deny" } as const] as const;
    const registry = createExtRegistry();
    expect(await listInboxAuthorized(...args, [], registry, options.record.limits, store))
      .toEqual({ ok: false, error: { kind: "denied" } });
    expect(await listInboxAuthorized(...args, grants, registry, options.record.limits, store))
      .toEqual({ ok: true, value: [item] });
  });

  it("preserves caller-selected bounds and unknown fields across updates", async () => {
    const wire = {
      ...fixture,
      future_field: { large: "x".repeat(70_000) },
      summary: { ...(fixture.summary as object), ...JSON.parse('{"__proto__":{"future":true}}') },
    };
    const item = inboxItemFromWire(wire, options.record);
    const store = createSocialInboxStore(createMemorySocialStore(snapshot(peer.peer_key)), options);
    expect(await store.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    expect(await store.setState(item.id, item.rev, "seen", 150 as UnixMillis)).toMatchObject({ ok: true });
    const read = await store.get(item.id);
    expect(read.ok && read.value && inboxItemToWire(read.value, options.record)).toEqual({
      ...wire, state: "seen", rev: item.rev + 1, updated_at: 150,
    });

    const strict = createSocialInboxStore(
      createMemorySocialStore(snapshot(peer.peer_key)),
      { ...options, record: { limits: { maxBytes: 65_536, maxDepth: 8 } } },
    );
    expect(await strict.insertReceived(item)).toEqual({ ok: false, error: { kind: "invalid-item" } });
  });

  it("snapshots an incoming payload before waiting for a transaction", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    const original = createSocialInboxStore(social, options);
    const item = inboxItemFromWire(fixture, options.record);
    expect(await original.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const delayed = createSocialInboxStore({
      async begin() {
        await gate;
        return social.begin();
      },
    }, options);
    const replay = delayed.insertReceived(item);
    item.summary.title = "changed after dispatch";
    release();
    expect(await replay).toEqual({ ok: true, value: "duplicate" });
    const stored = await original.get(item.id);
    expect(stored.ok && stored.value?.summary.title).toBe("a shared item");
  });

  it("uses the selected extension registry on reads", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    const regular = createSocialInboxStore(social, options);
    const item = inboxItemFromWire(fixture, options.record);
    expect(await regular.insertReceived(item)).toEqual({ ok: true, value: "inserted" });
    const registry = createExtRegistry();
    registry.register({
      namespace: "app.future",
      owner: "future",
      version: 99,
      carriageKinds: ["inbox_item"],
      maxBytes: 80_000,
      validateV1: () => false,
    });
    const restricted = createSocialInboxStore(social, {
      ...options, record: { ...options.record, registry },
    });
    expect(await restricted.get(item.id)).toEqual({ ok: false, error: { kind: "invalid-item" } });
  });

  it("does not persist an item rejected by the separate opaque bound", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    const item = inboxItemFromWire(fixture, options.record);
    const bounded = createSocialInboxStore(social, {
      ...options, opaqueLimits: { maxBytes: 16, maxDepth: 20 },
    });
    expect((await bounded.insertReceived(item)).ok).toBe(false);
    const regular = createSocialInboxStore(social, options);
    expect(await regular.get(item.id)).toEqual({ ok: true, value: null });
  });

  it("rejects an opaque body that tries to override its envelope", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    const item = inboxItemFromWire(fixture, options.record);
    const tx = await social.begin();
    await tx.compareExchangeOpaque("inbox_item", item.id, null, {
      recordKind: "inbox_item",
      id: item.id,
      revision: 1,
      updatedAt: 100 as UnixMillis,
      deletedAt: null,
      version: 1,
      value: { id: "another-item" },
    }, options.opaqueLimits);
    await tx.commit();
    const store = createSocialInboxStore(social, options);
    expect(await store.get(item.id)).toEqual({ ok: false, error: { kind: "invalid-item" } });
  });

  it.each(["rollback failure", "already closed"])(
    "does not retry a conflict after %s",
    async mode => {
      const social = createMemorySocialStore(snapshot(peer.peer_key));
      const item = inboxItemFromWire(fixture, options.record);
      let attempts = 0;
      let rollbacks = 0;
      const wrapped = createSocialInboxStore({
        async begin() {
          attempts++;
          const tx = await social.begin();
          return new Proxy(tx, {
            get(target, property) {
              if (property === "commit") return async () => {
                if (mode === "already closed") await target.rollback();
                throw new SocialStoreError("conflict", "injected conflict");
              };
              if (property === "rollback") return async () => {
                rollbacks++;
                await target.rollback();
                throw new Error("injected rollback failure");
              };
              const value: unknown = Reflect.get(target, property, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      }, options);
      expect(await wrapped.insertReceived(item)).toEqual({ ok: false, error: { kind: "unavailable" } });
      expect(attempts).toBe(1);
      expect(rollbacks).toBe(1);
      expect(await createSocialInboxStore(social, options).get(item.id))
        .toEqual({ ok: true, value: null });
    },
  );

  it("does not return a read result if transaction cleanup fails", async () => {
    const social = createMemorySocialStore(snapshot(peer.peer_key));
    const item = inboxItemFromWire(fixture, options.record);
    expect(await createSocialInboxStore(social, options).insertReceived(item))
      .toEqual({ ok: true, value: "inserted" });
    let attempts = 0;
    const wrapped = createSocialInboxStore({
      async begin() {
        attempts++;
        const tx = await social.begin();
        return new Proxy(tx, {
          get(target, property) {
            if (property === "rollback") return async () => {
              await target.rollback();
              throw new Error("injected rollback failure");
            };
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    }, options);
    expect(await wrapped.get(item.id)).toEqual({ ok: false, error: { kind: "unavailable" } });
    expect(attempts).toBe(1);
  });
});
