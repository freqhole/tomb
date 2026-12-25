import { z } from "zod";
import type { RecordLimits } from "../record/extra.js";
import {
  SocialStoreError,
  type OpaqueSocialRecord,
  type SocialStore,
  type SocialTransaction,
} from "../social/core/contracts.js";
import type { JsonValue } from "../social/policy/types.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import {
  immutablePayload,
  NO_EXPIRY_AT,
  type AppEntry,
  type InboxItem,
  type InboxStore,
  type InboxStoreError,
  type RegistryError,
  type Result,
} from "./model.js";
import { inboxItemFromWire, inboxItemToWire, type InboxRecordOptions } from "./record.js";
import { validateAppDisplay } from "./app-display.js";
import { compareInboxIds, transitionInboxState } from "./state.js";

const ITEM = "inbox_item";
const APP = "inbox_app";
const MUTE = "inbox_mute";
const MAX_ATTEMPTS = 16;
const envelopeKeys = ["id", "rev", "updated_at", "deleted_at", "v"] as const;
const appSchema = z.object({
  app: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().optional(),
  scheme: z.string().optional(),
  webUrlTemplate: z.string().optional(),
  kinds: z.array(z.string()),
  version: z.number().int().positive().safe(),
}).strict();
const appWireSchema = z.object({
  app: z.string().min(1),
  name: z.string().min(1),
  icon: z.string().nullable(),
  scheme: z.string().nullable(),
  web_url_template: z.string().nullable(),
  kinds: z.array(z.string()),
  version: z.number().int().positive().safe(),
}).strict();

export interface SocialInboxStoreOptions {
  record: InboxRecordOptions;
  opaqueLimits: RecordLimits;
}

class InvalidItem extends Error {}

type Outcome<T> = { value: T; changed: boolean };
type ItemResult<T> = Result<T, InboxStoreError>;

const ok = <T>(value: T): ItemResult<T> => ({ ok: true, value });
const failed = <T>(kind: InboxStoreError["kind"]): ItemResult<T> =>
  ({ ok: false, error: { kind } });
const result = <T>(value: T, changed = false): Outcome<T> => ({ value, changed });

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function appKey(app: string): RecordId {
  return `app:${app}` as RecordId;
}

function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function fromOpaque(record: OpaqueSocialRecord, options: InboxRecordOptions): InboxItem {
  const body = record.value;
  if (!isObject(body) || envelopeKeys.some(key => Object.hasOwn(body, key))) {
    throw new InvalidItem();
  }
  try {
    return inboxItemFromWire({
      ...body,
      id: record.id,
      rev: record.revision,
      updated_at: record.updatedAt,
      deleted_at: record.deletedAt,
      v: record.version,
    }, options);
  } catch {
    throw new InvalidItem();
  }
}

function toOpaque(item: InboxItem, options: InboxRecordOptions): OpaqueSocialRecord {
  try {
    const wire = inboxItemToWire(item, options);
    for (const key of envelopeKeys) delete wire[key];
    return {
      recordKind: ITEM,
      id: item.id,
      revision: item.rev,
      updatedAt: item.updated_at,
      deletedAt: item.deleted_at ?? null,
      version: item.v,
      value: asJson(wire),
    };
  } catch {
    throw new InvalidItem();
  }
}

function appFromOpaque(record: OpaqueSocialRecord): AppEntry {
  const parsed = appWireSchema.safeParse(record.value);
  if (!parsed.success || appKey(parsed.data.app) !== record.id || record.deletedAt !== null) {
    throw new InvalidItem();
  }
  return {
    app: parsed.data.app,
    name: parsed.data.name,
    icon: parsed.data.icon ?? undefined,
    scheme: parsed.data.scheme ?? undefined,
    webUrlTemplate: parsed.data.web_url_template ?? undefined,
    kinds: parsed.data.kinds,
    version: parsed.data.version,
  };
}

function appToWire(entry: AppEntry): JsonValue {
  return {
    app: entry.app,
    name: entry.name,
    icon: entry.icon ?? null,
    scheme: entry.scheme ?? null,
    web_url_template: entry.webUrlTemplate ?? null,
    kinds: entry.kinds,
    version: entry.version,
  };
}

function nextAuxiliary(
  kind: string,
  id: RecordId,
  existing: OpaqueSocialRecord | null,
  value: unknown,
): OpaqueSocialRecord {
  if (existing && existing.revision >= Number.MAX_SAFE_INTEGER) throw new InvalidItem();
  return {
    recordKind: kind,
    id,
    revision: existing ? existing.revision + 1 : 0,
    updatedAt: 0 as UnixMillis,
    deletedAt: null,
    version: 1,
    value: asJson(value),
  };
}

/** uses the owner-bound social transaction port; opaque bounds are separate from record bounds. */
export function createSocialInboxStore(store: SocialStore, options: SocialInboxStoreOptions): InboxStore {
  const recordOptions: InboxRecordOptions = {
    registry: options.record.registry,
    limits: options.record.limits && { ...options.record.limits },
  };
  const opaqueLimits = { ...options.opaqueLimits };

  async function rollback(tx: SocialTransaction): Promise<void> {
    try {
      await tx.rollback();
    } catch {
      throw new SocialStoreError("unavailable", "inbox transaction rollback failed");
    }
  }

  async function run<T>(operation: (tx: SocialTransaction) => Promise<Outcome<T>>): Promise<T> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const tx = await store.begin();
      let outcome: Outcome<T>;
      try {
        outcome = await operation(tx);
      } catch (error) {
        await rollback(tx);
        if (error instanceof SocialStoreError && error.code === "conflict") continue;
        throw error;
      }
      if (!outcome.changed) {
        await rollback(tx);
        return outcome.value;
      }
      try {
        await tx.commit();
      } catch (error) {
        await rollback(tx);
        if (error instanceof SocialStoreError && error.code === "conflict") continue;
        throw error;
      }
      return outcome.value;
    }
    throw new SocialStoreError("unavailable", "inbox transaction retry limit reached");
  }

  async function itemOperation<T>(
    operation: (tx: SocialTransaction) => Promise<Outcome<ItemResult<T>>>,
  ): Promise<ItemResult<T>> {
    try {
      return await run(operation);
    } catch (error) {
      return failed(error instanceof InvalidItem ? "invalid-item" : "unavailable");
    }
  }

  async function registryOperation<T>(
    operation: (tx: SocialTransaction) => Promise<Outcome<Result<T, RegistryError>>>,
  ): Promise<Result<T, RegistryError>> {
    try {
      return await run(operation);
    } catch (error) {
      return { ok: false, error: {
        kind: "store",
        error: { kind: error instanceof InvalidItem ? "invalid-item" : "unavailable" },
      } };
    }
  }

  return {
    async insertReceived(item) {
      let next: OpaqueSocialRecord;
      let incoming: InboxItem;
      try {
        next = toOpaque(item, recordOptions);
        incoming = fromOpaque(next, recordOptions);
      } catch {
        return failed("invalid-item");
      }
      return itemOperation(async tx => {
        const existing = await tx.loadOpaque(ITEM, next.id, opaqueLimits);
        if (existing) {
          const previous = fromOpaque(existing, recordOptions);
          return result(immutablePayload(previous) === immutablePayload(incoming)
            ? ok("duplicate" as const)
            : failed("id-collision"));
        }
        await tx.compareExchangeOpaque(ITEM, next.id, null, next, opaqueLimits);
        return result(ok("inserted" as const), true);
      });
    },
    async get(id) {
      return itemOperation(async tx => {
        const record = await tx.loadOpaque(ITEM, id, opaqueLimits);
        return result(ok(record ? fromOpaque(record, recordOptions) : null));
      });
    },
    async list(query) {
      if (!Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 0xffff_ffff) {
        return failed("invalid-item");
      }
      const { app, limit } = query;
      const states = query.states ? new Set(query.states) : null;
      return itemOperation(async tx => {
        const records = await tx.listOpaque(ITEM, opaqueLimits);
        const items = records.map(record => fromOpaque(record, recordOptions))
          .filter(item => item.deleted_at === null)
          .filter(item => app === undefined || item.app === app)
          .filter(item => states === null || states.has(item.state))
          .sort((left, right) => right.updated_at - left.updated_at || compareInboxIds(left.id, right.id))
          .slice(0, limit);
        return result(ok(items));
      });
    },
    async setState(id, expectedRev, state, now) {
      return itemOperation(async tx => {
        const record = await tx.loadOpaque(ITEM, id, opaqueLimits);
        const changed = transitionInboxState(record ? fromOpaque(record, recordOptions) : null, expectedRev, state, now);
        if (!changed.ok) return result(changed);
        await tx.compareExchangeOpaque(ITEM, id, expectedRev, toOpaque(changed.value, recordOptions), opaqueLimits);
        return result(changed, true);
      });
    },
    async expireDue(now) {
      if (!Number.isSafeInteger(now) || now < 0) return failed("invalid-item");
      return itemOperation(async tx => {
        const records = await tx.listOpaque(ITEM, opaqueLimits);
        const due = records.map(record => fromOpaque(record, recordOptions))
          .filter(item => item.deleted_at === null && item.expiresAt !== NO_EXPIRY_AT && item.expiresAt <= now);
        if (due.some(item => item.rev >= Number.MAX_SAFE_INTEGER)) return result(failed("invalid-item"));
        for (const item of due) {
          const expired = { ...item, rev: item.rev + 1, updated_at: now, deleted_at: now };
          await tx.compareExchangeOpaque(ITEM, item.id, item.rev, toOpaque(expired, recordOptions), opaqueLimits);
        }
        return result(ok(due.map(item => item.id).sort(compareInboxIds)), due.length > 0);
      });
    },
    async setAppMuted(app, muted) {
      return itemOperation(async tx => {
        const id = appKey(app);
        const existing = await tx.loadOpaque(MUTE, id, opaqueLimits);
        if (existing && (existing.deletedAt !== null || !isObject(existing.value) ||
            typeof existing.value.muted !== "boolean")) throw new InvalidItem();
        if ((existing?.value as { muted?: boolean } | undefined)?.muted === muted) return result(ok(undefined));
        const next = nextAuxiliary(MUTE, id, existing, { muted });
        await tx.compareExchangeOpaque(MUTE, id, existing?.revision ?? null, next, opaqueLimits);
        return result(ok(undefined), true);
      });
    },
    async isAppMuted(app) {
      return itemOperation(async tx => {
        const record = await tx.loadOpaque(MUTE, appKey(app), opaqueLimits);
        if (!record) return result(ok(false));
        if (record.deletedAt !== null || !isObject(record.value) || typeof record.value.muted !== "boolean") {
          throw new InvalidItem();
        }
        return result(ok(record.value.muted));
      });
    },
    async registerApp(entry) {
      const parsed = appSchema.safeParse(entry);
      if (!parsed.success) return { ok: false, error: { kind: "invalid-entry" } };
      const display = validateAppDisplay(parsed.data);
      if (!display.ok) return { ok: false, error: { kind: "invalid-display", error: display.error } };
      const saved = parsed.data;
      return registryOperation(async tx => {
        const id = appKey(saved.app);
        const existing = await tx.loadOpaque(APP, id, opaqueLimits);
        if (existing) {
          const previous = appFromOpaque(existing);
          if (saved.version < previous.version) return result({ ok: false, error: { kind: "stale-version" } });
          if (saved.version === previous.version) {
            return result(JSON.stringify(appToWire(previous)) === JSON.stringify(appToWire(saved))
              ? { ok: true, value: undefined }
              : { ok: false, error: { kind: "version-conflict" } });
          }
        }
        await tx.compareExchangeOpaque(APP, id, existing?.revision ?? null,
          nextAuxiliary(APP, id, existing, appToWire(saved)), opaqueLimits);
        return result({ ok: true, value: undefined }, true);
      });
    },
    async getApp(app) {
      return itemOperation(async tx => {
        const record = await tx.loadOpaque(APP, appKey(app), opaqueLimits);
        return result(ok(record ? appFromOpaque(record) : null));
      });
    },
    async listApps() {
      return itemOperation(async tx => {
        const records = await tx.listOpaque(APP, opaqueLimits);
        return result(ok(records.map(appFromOpaque)));
      });
    },
  };
}
