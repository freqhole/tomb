import type { RecordId } from "../social/core/primitives.js";
import { inboxItemToWire, type InboxRecordOptions } from "./record.js";
import { compareInboxIds, patchAppEntry, transitionInboxState } from "./state.js";
import {
  immutablePayload,
  InboxRegistry,
  NO_EXPIRY_AT,
  type AppRelay,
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
    async refreshAppRelay(app, expectedKey, relay: AppRelay) {
      if (typeof app !== "string" || !app) return { ok: false, error: { kind: "invalid-entry" } };
      const existing = registry.apps.get(app);
      if (!existing) return { ok: false, error: { kind: "not-found" } };
      if (existing.relay?.key !== expectedKey) return ok(false);
      if (existing.version >= Number.MAX_SAFE_INTEGER) return { ok: false, error: { kind: "invalid-entry" } };
      const updated = registry.registerApp({ ...existing, relay, version: existing.version + 1 });
      return updated.ok ? ok(true) : updated;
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
