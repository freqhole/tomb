import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import type { PeerKey } from "../identity/index.js";
import { inboxItemToWire, type InboxRecordOptions } from "./record.js";
import { compareInboxIds, patchAppEntry, transitionInboxState } from "./state.js";
import {
  inboxDeterministicId,
  immutablePayload,
  InboxRegistry,
  NO_EXPIRY_AT,
  type AppEntry,
  type InboxItem,
  type InboxStore,
  type InsertResult,
} from "./model.js";

export function createMemoryInboxStore(options: InboxRecordOptions = {}): InboxStore {
  const recordOptions: InboxRecordOptions = {
    registry: options.registry,
    limits: options.limits && { ...options.limits },
  };
  const items = new Map<RecordId, InboxItem>();
  const payloads = new Map<RecordId, string>();
  const registry = new InboxRegistry();
  const muted = new Set<string>();

  const ok = <T>(value: T) => ({ ok: true as const, value });

  return {
    async insertReceived(item) {
      try {
        inboxItemToWire(item, recordOptions);
      } catch {
        return { ok: false, error: { kind: "invalid-item" } };
      }
      const existing = items.get(item.id);
      if (existing) {
        if (payloads.get(item.id) !== immutablePayload(item)) {
          return { ok: false, error: { kind: "id-collision" } };
        }
        return ok<InsertResult>("duplicate");
      }
      items.set(item.id, structuredClone(item));
      payloads.set(item.id, immutablePayload(item));
      return ok<InsertResult>("inserted");
    },
    async get(id) {
      return ok(items.get(id) ? structuredClone(items.get(id)!) : null);
    },
    async list(query) {
      if (!Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 0xffff_ffff) {
        return { ok: false, error: { kind: "invalid-item" } };
      }
      const allowedStates = query.states ? new Set(query.states) : null;
      const rows = Array.from(items.values())
        .filter(item => item.deleted_at === null)
        .filter(item => query.app === undefined || item.app === query.app)
        .filter(item => allowedStates === null || allowedStates.has(item.state))
        .sort((left, right) =>
          right.updated_at - left.updated_at || compareInboxIds(left.id, right.id),
        )
        .slice(0, query.limit);
      return ok(rows.map(row => structuredClone(row)));
    },
    async setState(id, expectedRev, state, now) {
      const result = transitionInboxState(items.get(id), expectedRev, state, now);
      if (!result.ok) return result;
      items.set(id, result.value);
      return ok(structuredClone(result.value));
    },
    async expireDue(now) {
      if (!Number.isSafeInteger(now) || now < 0) {
        return { ok: false, error: { kind: "invalid-item" } };
      }
      for (const item of items.values()) {
        if (item.deleted_at === null && item.expiresAt !== NO_EXPIRY_AT &&
            item.expiresAt <= now && item.rev >= Number.MAX_SAFE_INTEGER) {
          return { ok: false, error: { kind: "invalid-item" } };
        }
      }
      const ids: RecordId[] = [];
      for (const item of items.values()) {
        if (item.deleted_at !== null) continue;
        if (item.expiresAt === NO_EXPIRY_AT || item.expiresAt > now) continue;
        item.deleted_at = now;
        item.updated_at = now;
        item.rev += 1;
        ids.push(item.id);
      }
      ids.sort(compareInboxIds);
      return ok(ids);
    },
    async setAppMuted(app, mutedValue) {
      if (mutedValue) muted.add(app);
      else muted.delete(app);
      return ok(undefined);
    },
    async isAppMuted(app) {
      return ok(muted.has(app));
    },
    async registerApp(entry, options) {
      return registry.registerApp(entry, options);
    },
    async updateApp(app, patch) {
      if (typeof app !== "string" || !app) return { ok: false, error: { kind: "invalid-entry" } };
      const existing = registry.apps.get(app);
      return existing ? registry.registerApp(patchAppEntry(existing, patch)) : { ok: false, error: { kind: "not-found" } };
    },
    async removeApp(app) {
      if (typeof app !== "string" || !app) return { ok: false, error: { kind: "invalid-entry" } };
      registry.apps.delete(app);
      return ok(undefined);
    },
    async getApp(app) {
      const entry = registry.apps.get(app);
      return ok(entry ? structuredClone(entry) : null);
    },
    async listApps() {
      return ok(Array.from(registry.apps.values(), entry => structuredClone(entry)));
    },
  };
}

export async function runInboxStoreSuite(store: InboxStore): Promise<void> {
  const peer = "ed25519-v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as PeerKey;
  const id = inboxDeterministicId(peer, "share", "suite-source" as unknown as RecordId);
  if (!id.ok) throw new Error("inbox conformance: invalid deterministic id");
  const item: InboxItem = {
    id: id.value,
    rev: 1,
    updated_at: 100 as UnixMillis,
    deleted_at: null,
    v: 1,
    kind: "share",
    app: "suite",
    from: peer,
    to: [peer],
    summary: { title: "suite item" },
    open: [],
    actions: ["dismiss", "open"],
    state: "new",
    expiresAt: 200 as UnixMillis,
    ext: {},
    extra: {},
  };

  const inserted = await store.insertReceived(item);
  if (!inserted.ok || inserted.value !== "inserted") throw new Error("inbox conformance: first insert");
  const duplicate = await store.insertReceived(item);
  if (!duplicate.ok || duplicate.value !== "duplicate") throw new Error("inbox conformance: duplicate");
  const collision = await store.insertReceived({ ...item, summary: { title: "different" } });
  if (collision.ok || collision.error.kind !== "id-collision") throw new Error("inbox conformance: collision");
  for (const orderingId of ["a", "Z"]) {
    const ordered = await store.insertReceived({
      ...item, id: orderingId as RecordId, updated_at: 110 as UnixMillis,
      app: "ordering", expiresAt: NO_EXPIRY_AT as UnixMillis,
    });
    if (!ordered.ok) throw new Error("inbox conformance: ordered insert");
  }
  const ordering = await store.list({ app: "ordering", limit: 10 });
  if (!ordering.ok || ordering.value.map(row => row.id).join(",") !== "Z,a") {
    throw new Error("inbox conformance: listing order");
  }
  const terminal = await store.setState("Z" as RecordId, 1, "dismissed", 120 as UnixMillis);
  if (!terminal.ok || (await store.setState("Z" as RecordId, 2, "accepted", 121 as UnixMillis)).ok) {
    throw new Error("inbox conformance: terminal state");
  }
  const active = await store.list({ app: "ordering", states: ["new"], limit: 1 });
  if (!active.ok || active.value.length !== 1 || active.value[0]?.id !== "a") {
    throw new Error("inbox conformance: state-filtered listing");
  }

  const seen = await store.setState(id.value, 1, "seen", 150 as UnixMillis);
  if (!seen.ok || seen.value.state !== "seen" || seen.value.rev !== 2) {
    throw new Error("inbox conformance: state revision");
  }
  const conflict = await store.setState(id.value, 1, "dismissed", 151 as UnixMillis);
  if (conflict.ok) throw new Error("inbox conformance: stale revision");
  const replay = await store.insertReceived(item);
  const afterReplay = await store.get(id.value);
  if (!replay.ok || replay.value !== "duplicate" || !afterReplay.ok ||
      afterReplay.value?.state !== "seen" || afterReplay.value.rev !== 2) {
    throw new Error("inbox conformance: duplicate reset local state");
  }

  const early = await store.expireDue(199 as UnixMillis);
  if (!early.ok || early.value.length !== 0) throw new Error("inbox conformance: early expiry");
  const due = await store.expireDue(200 as UnixMillis);
  if (!due.ok || due.value.length !== 1 || due.value[0] !== id.value) {
    throw new Error("inbox conformance: expiry");
  }
  const repeated = await store.expireDue(201 as UnixMillis);
  if (!repeated.ok || repeated.value.length !== 0) throw new Error("inbox conformance: expiry replay");
  const tombstone = await store.get(id.value);
  const sentinel = await store.get("a" as RecordId);
  if (!tombstone.ok || !tombstone.value || tombstone.value.deleted_at !== 200 ||
      tombstone.value.rev !== 3 || tombstone.value.state !== "seen" ||
      tombstone.value.summary.title !== item.summary.title ||
      !sentinel.ok || !sentinel.value || sentinel.value.deleted_at !== null) {
    throw new Error("inbox conformance: expiry preservation");
  }
  const expiredReplay = await store.insertReceived(item);
  const expiredCollision = await store.insertReceived({ ...item, summary: { title: "different" } });
  const afterExpiredReplay = await store.get(id.value);
  if (!expiredReplay.ok || expiredReplay.value !== "duplicate" ||
      expiredCollision.ok || expiredCollision.error.kind !== "id-collision" ||
      !afterExpiredReplay.ok || afterExpiredReplay.value?.deleted_at !== 200 ||
      afterExpiredReplay.value.rev !== 3 || afterExpiredReplay.value.state !== "seen") {
    throw new Error("inbox conformance: replay changed an expired item");
  }

  const entry = { app: "suite", name: "suite", kinds: ["share"], version: 1 };
  const registry = await store.registerApp(entry);
  if (!registry.ok) throw new Error("inbox conformance: app registration");
  if (!(await store.registerApp(entry)).ok) throw new Error("inbox conformance: app replay");
  const appConflict = await store.registerApp({ ...entry, name: "changed" });
  if (appConflict.ok || appConflict.error.kind !== "version-conflict") {
    throw new Error("inbox conformance: app conflict");
  }
  if (!(await store.registerApp({ ...entry, name: "changed", description: "  shared space  ", version: 2 })).ok) {
    throw new Error("inbox conformance: app update");
  }
  const stale = await store.registerApp(entry);
  if (stale.ok || stale.error.kind !== "stale-version") throw new Error("inbox conformance: stale app");
  const registered = await store.getApp("suite");
  const apps = await store.listApps();
  if (!registered.ok || registered.value?.name !== "changed" || registered.value.description !== "shared space" || registered.value.version !== 2 ||
      !apps.ok || !apps.value.some(value => value.app === "suite" && value.version === 2)) {
    throw new Error("inbox conformance: app update not stored");
  }
  const svg = await store.registerApp({ ...entry, icon: "data:image/svg+xml;base64,PHN2Zy8+", version: 3 });
  if (svg.ok || svg.error.kind !== "invalid-display" || svg.error.error.kind !== "icon-mime-not-allowed") {
    throw new Error("inbox conformance: app icon not validated");
  }
  const icon = "data:image/png;base64,iVBORw0KGgo=";
  const withIcon = await store.registerApp({ ...entry, icon, version: 3 });
  const iconRead = await store.getApp("suite");
  if (!withIcon.ok || !iconRead.ok || iconRead.value?.icon !== icon) {
    throw new Error("inbox conformance: app icon not stored");
  }
  const invalidVisibility = await store.updateApp("suite", { visibility: "unknown" as AppEntry["visibility"] });
  if (invalidVisibility.ok || invalidVisibility.error.kind !== "invalid-entry" ||
      !(await store.updateApp("suite", { visibility: "invite_only" })).ok) {
    throw new Error("inbox conformance: app visibility not validated");
  }
  const updates = await Promise.all([
    store.updateApp("suite", { name: "updated" }),
    store.updateApp("suite", { description: "shared space" }),
  ]);
  const updated = await store.getApp("suite");
  if (!updates.every(update => update.ok) || !updated.ok || updated.value?.name !== "updated" ||
      updated.value.description !== "shared space" || updated.value.icon !== icon || updated.value.visibility !== "invite_only") {
    throw new Error("inbox conformance: concurrent app patches lost data");
  }
  await store.setAppMuted("suite", true);
  const removed = await store.removeApp("suite");
  const absent = await store.getApp("suite");
  if (!removed.ok || !absent.ok || absent.value !== null) throw new Error("inbox conformance: app removal");
  const muted = await store.isAppMuted("suite");
  if (!muted.ok || muted.value !== true) throw new Error("inbox conformance: mute");
  if (!(await store.setAppMuted("suite", false)).ok) throw new Error("inbox conformance: clear mute");
  const unmuted = await store.isAppMuted("suite");
  if (!unmuted.ok || unmuted.value) throw new Error("inbox conformance: mute not cleared");

  const concurrent: InboxItem = {
    ...item, id: "concurrent" as RecordId, expiresAt: NO_EXPIRY_AT as UnixMillis,
  };
  const duplicates = await Promise.all([
    store.insertReceived(concurrent), store.insertReceived(concurrent),
  ]);
  if (duplicates.filter(result => result.ok && result.value === "inserted").length !== 1 ||
      duplicates.filter(result => result.ok && result.value === "duplicate").length !== 1) {
    throw new Error("inbox conformance: concurrent duplicate was not atomic");
  }
  const collisionOne = { ...concurrent, id: "concurrent-collision" as RecordId };
  const collisionTwo = { ...collisionOne, summary: { title: "competing payload" } };
  const collisions = await Promise.all([
    store.insertReceived(collisionOne), store.insertReceived(collisionTwo),
  ]);
  if (collisions.filter(result => result.ok && result.value === "inserted").length !== 1 ||
      collisions.filter(result => !result.ok && result.error.kind === "id-collision").length !== 1) {
    throw new Error("inbox conformance: concurrent collision was not atomic");
  }
  const collisionWinner = collisions[0]?.ok ? collisionOne : collisionTwo;
  const storedWinner = await store.get(collisionOne.id);
  if (!storedWinner.ok || storedWinner.value?.summary.title !== collisionWinner.summary.title) {
    throw new Error("inbox conformance: concurrent collision changed the winner");
  }
  const [seenResult, dismissedResult] = await Promise.all([
    store.setState(concurrent.id, 1, "seen", 205 as UnixMillis),
    store.setState(concurrent.id, 1, "dismissed", 205 as UnixMillis),
  ]);
  const expectedState = seenResult.ok && !dismissedResult.ok && dismissedResult.error.kind === "revision-conflict"
    ? "seen" : dismissedResult.ok && !seenResult.ok && seenResult.error.kind === "revision-conflict"
      ? "dismissed" : undefined;
  const changed = await store.get(concurrent.id);
  if (!expectedState || !changed.ok || changed.value?.state !== expectedState || changed.value.rev !== 2) {
    throw new Error("inbox conformance: concurrent state result mismatch");
  }

  const expiring: InboxItem = { ...item, id: "concurrent-expiry" as RecordId, expiresAt: 210 as UnixMillis };
  if (!(await store.insertReceived(expiring)).ok) throw new Error("inbox conformance: expiry setup");
  const [stateResult, expiryResult] = await Promise.all([
    store.setState(expiring.id, 1, "seen", 210 as UnixMillis),
    store.expireDue(210 as UnixMillis),
  ]);
  const expired = await store.get(expiring.id);
  const expectedExpiry = stateResult.ok
    ? { state: "seen", rev: 3 }
    : stateResult.error.kind === "not-found" ? { state: "new", rev: 2 } : undefined;
  if (!expiryResult.ok || expiryResult.value.length !== 1 || expiryResult.value[0] !== expiring.id ||
      !expectedExpiry || !expired.ok || !expired.value ||
      expired.value.deleted_at !== 210 || expired.value.rev !== expectedExpiry.rev ||
      expired.value.state !== expectedExpiry.state) {
    throw new Error("inbox conformance: concurrent expiry lost an update");
  }

  const saturated: InboxItem = {
    ...item, id: "saturated" as RecordId, rev: Number.MAX_SAFE_INTEGER, expiresAt: 210 as UnixMillis,
  };
  const duePeer: InboxItem = { ...item, id: "due-peer" as RecordId, expiresAt: 210 as UnixMillis };
  if (!(await store.insertReceived(saturated)).ok || !(await store.insertReceived(duePeer)).ok) {
    throw new Error("inbox conformance: overflow setup");
  }
  const overflow = await store.setState(saturated.id, saturated.rev, "seen", 205 as UnixMillis);
  const invalidTime = await store.expireDue(-1 as UnixMillis);
  const invalidExpiry = await store.expireDue(210 as UnixMillis);
  const untouched = await store.get(duePeer.id);
  if (overflow.ok || overflow.error.kind !== "invalid-item" ||
      invalidTime.ok || invalidTime.error.kind !== "invalid-item" ||
      invalidExpiry.ok || invalidExpiry.error.kind !== "invalid-item" ||
      !untouched.ok || untouched.value?.deleted_at !== null || untouched.value.rev !== 1) {
    throw new Error("inbox conformance: invalid update changed records");
  }
}
