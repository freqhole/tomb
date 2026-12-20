import type { RecordId, UnixMillis } from "../social/primitives.js";
import type { PeerKey } from "../identity/index.js";
import { inboxItemToWire } from "./record.js";
import {
  inboxDeterministicId,
  immutablePayload,
  NO_EXPIRY_AT,
  type AppEntry,
  type InboxItem,
  type InboxStore,
  type InboxStoreError,
  type InsertResult,
  type RegistryError,
  type Result,
} from "./model.js";

export function createMemoryInboxStore(): InboxStore {
  const items = new Map<RecordId, InboxItem>();
  const payloads = new Map<RecordId, string>();
  const apps = new Map<string, AppEntry>();
  const muted = new Set<string>();

  const ok = <T>(value: T): Result<T, InboxStoreError> =>
    ({ ok: true, value });
  const registryOk = <T>(value: T): Result<T, RegistryError> =>
    ({ ok: true, value });

  return {
    async insertReceived(item) {
      try {
        inboxItemToWire(item);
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
      const allowedStates = query.states ? new Set(query.states) : null;
      const rows = Array.from(items.values())
        .filter(item => item.deleted_at === null)
        .filter(item => query.app === undefined || item.app === query.app)
        .filter(item => allowedStates === null || allowedStates.has(item.state))
        .sort((left, right) =>
          right.updated_at - left.updated_at || left.id.localeCompare(right.id),
        )
        .slice(0, query.limit);
      return ok(rows.map(row => structuredClone(row)));
    },
    async setState(id, expectedRev, state, now) {
      const item = items.get(id);
      if (!item) return { ok: false, error: { kind: "not-found" } };
      if (item.deleted_at !== null) return { ok: false, error: { kind: "not-found" } };
      if (item.rev !== expectedRev) {
        return { ok: false, error: { kind: "revision-conflict" } };
      }
      if (item.state === "accepted" || item.state === "declined" || item.state === "dismissed") {
        return { ok: false, error: { kind: "revision-conflict" } };
      }
      if (item.state === "new" && state === "accepted") {
        item.state = "accepted";
      } else if (item.state === "new" && state === "seen") {
        item.state = "seen";
      } else if (item.state === "seen" && ["accepted", "declined", "dismissed"].includes(state)) {
        item.state = state;
      } else if (item.state === "new" && ["declined", "dismissed"].includes(state)) {
        item.state = state;
      } else {
        return { ok: false, error: { kind: "revision-conflict" } };
      }
      item.rev += 1;
      item.updated_at = now;
      return ok(structuredClone(item));
    },
    async expireDue(now) {
      const ids: RecordId[] = [];
      for (const item of items.values()) {
        if (item.deleted_at !== null) continue;
        if (item.expiresAt === NO_EXPIRY_AT || item.expiresAt > now) continue;
        item.deleted_at = now;
        item.updated_at = now;
        item.rev += 1;
        ids.push(item.id);
      }
      ids.sort((left, right) => left.localeCompare(right));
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
    async registerApp(entry) {
      if (!entry.app || !entry.name || !Number.isSafeInteger(entry.version) || entry.version < 1) {
        return { ok: false, error: { kind: "invalid-entry" } };
      }
      const existing = apps.get(entry.app);
      if (!existing) {
        apps.set(entry.app, structuredClone(entry));
        return registryOk(undefined);
      }
      if (entry.version < existing.version) {
        return { ok: false, error: { kind: "stale-version" } };
      }
      if (entry.version === existing.version) {
        if (JSON.stringify(existing) === JSON.stringify(entry)) return registryOk(undefined);
        return { ok: false, error: { kind: "version-conflict" } };
      }
      apps.set(entry.app, structuredClone(entry));
      return registryOk(undefined);
    },
    async getApp(app) {
      const entry = apps.get(app);
      return ok(entry ? structuredClone(entry) : null);
    },
    async listApps() {
      return ok(Array.from(apps.values()).map(entry => structuredClone(entry)));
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

  const seen = await store.setState(id.value, 1, "seen", 150 as UnixMillis);
  if (!seen.ok || seen.value.state !== "seen" || seen.value.rev !== 2) {
    throw new Error("inbox conformance: state revision");
  }
  const conflict = await store.setState(id.value, 1, "dismissed", 151 as UnixMillis);
  if (conflict.ok) throw new Error("inbox conformance: stale revision");

  const due = await store.expireDue(200 as UnixMillis);
  if (!due.ok || due.value.length !== 1 || due.value[0] !== id.value) {
    throw new Error("inbox conformance: expiry");
  }
  const repeated = await store.expireDue(201 as UnixMillis);
  if (!repeated.ok || repeated.value.length !== 0) throw new Error("inbox conformance: expiry replay");

  const registry = await store.registerApp({ app: "suite", name: "suite", kinds: ["share"], version: 1 });
  if (!registry.ok) throw new Error("inbox conformance: app registration");
  await store.setAppMuted("suite", true);
  const muted = await store.isAppMuted("suite");
  if (!muted.ok || muted.value !== true) throw new Error("inbox conformance: mute");
}
