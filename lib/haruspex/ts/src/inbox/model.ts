import { sha256 } from "@noble/hashes/sha256.js";
import type { PeerKey } from "../identity/index.js";
import { canonicalText } from "../identity/index.js";
import type { Enveloped, Ext, Extra } from "../record/index.js";
import { canonicalJson } from "../record/index.js";
import type { FreqholeRole } from "../permissions/role-table.js";
import type { RecordId, UnixMillis } from "../social/core/primitives.js";
import { isDiscoverableApp, validateAppDisplay, type AppDisplay, type AppDisplayError, type AppVisibility } from "./app-display.js";

export type InboxState = "new" | "seen" | "accepted" | "declined" | "dismissed";
export type InboxAction = "accept" | "decline" | "dismiss" | "open";
export type ShareRecipient =
  | { kind: "friend"; peer: string }
  | { kind: "group"; group: string };

export interface InboxSummary {
  title: string;
  subtitle?: string;
  thumbnail?: string;
  message?: string;
}

export type InboxOffer =
  | { kind: "resource"; resource: string; role: FreqholeRole }
  | { kind: "group"; group: string };

export type OpenLink = { target: "app" | "web"; url: string };

export interface AppEntry extends AppDisplay {
  app: string;
  name: string;
  /** omitted registrations are public. */
  visibility?: AppVisibility;
  scheme?: string;
  webUrlTemplate?: string;
  kinds: string[];
  version: number;
  relay?: { key: PeerKey; provides: boolean; checkedAt?: number };
}

export type AppPatch = Partial<Pick<AppEntry, "name" | "description" | "visibility">> & { icon?: string | null };

export interface InboxItemDelivery {
  sourceItemId: RecordId;
  kind: string;
  app: string;
  from: PeerKey;
  to: PeerKey[];
  summary: InboxSummary;
  offer?: InboxOffer;
  open: OpenLink[];
  actions: InboxAction[];
  expiresAt: UnixMillis;
  ext: Ext;
  extra: Extra;
}

export interface InboxItemBody {
  kind: string;
  app: string;
  from: PeerKey;
  to: PeerKey[];
  summary: InboxSummary;
  offer?: InboxOffer;
  open: OpenLink[];
  actions: InboxAction[];
  state: InboxState;
  expiresAt: UnixMillis;
}

export type InboxItem = Enveloped<InboxItemBody> & { id: RecordId };

export interface InboxQuery {
  app?: string;
  states?: InboxState[];
  limit: number;
}

export type InsertResult = "inserted" | "duplicate";

export type InboxStoreError =
  | { kind: "not-found" }
  | { kind: "id-collision" }
  | { kind: "revision-conflict" }
  | { kind: "invalid-item" }
  | { kind: "unavailable" };

export type Result<T, E> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export type RegistryError =
  | { kind: "invalid-entry" }
  | { kind: "invalid-display"; error: AppDisplayError }
  | { kind: "not-found" }
  | { kind: "stale-version" }
  | { kind: "version-conflict" }
  | { kind: "handler-conflict" }
  | { kind: "store"; error: InboxStoreError };

export type ActionResult =
  | { kind: "done" }
  | { kind: "needs-app"; open: OpenLink[] }
  | { kind: "failed"; error: InboxActionFailure };

export type InboxActionFailure =
  | { kind: "unavailable" }
  | { kind: "invalid-action" }
  | { kind: "handler-failed"; code: string; retryable: boolean };

export interface ActionHandler {
  handle(item: InboxItem, action: InboxAction): Promise<ActionResult>;
}

export class InboxRegistry {
  readonly handlers = new Map<string, ActionHandler>();
  readonly apps = new Map<string, AppEntry>();

  registerHandler(kind: string, handler: ActionHandler): Result<void, RegistryError> {
    if (!kind || !handler) return { ok: false, error: { kind: "invalid-entry" } };
    const existing = this.handlers.get(kind);
    if (existing && existing !== handler) {
      return { ok: false, error: { kind: "handler-conflict" } };
    }
    this.handlers.set(kind, handler);
    return { ok: true, value: undefined };
  }

  registerApp({ description, ...entry }: AppEntry, { ifAbsent = false } = {}): Result<void, RegistryError> {
    if (typeof entry.app !== "string" || !entry.app || typeof entry.name !== "string" || !entry.name ||
        (!isDiscoverableApp(entry) && entry.visibility !== "invite_only") ||
        !Number.isSafeInteger(entry.version) || entry.version < 1) {
      return { ok: false, error: { kind: "invalid-entry" } };
    }
    const display = validateAppDisplay({ description, icon: entry.icon });
    if (!display.ok) return { ok: false, error: { kind: "invalid-display", error: display.error } };
    const existing = this.apps.get(entry.app);
    if (existing && ifAbsent) return { ok: true, value: undefined };
    const saved = { ...entry, ...display.value };
    if (existing && entry.version < existing.version) return { ok: false, error: { kind: "stale-version" } };
    if (entry.version === existing?.version) {
      return JSON.stringify(existing) === JSON.stringify(saved)
        ? { ok: true, value: undefined }
        : { ok: false, error: { kind: "version-conflict" } };
    }
    this.apps.set(entry.app, structuredClone(saved));
    return { ok: true, value: undefined };
  }

  getHandler(kind: string): ActionHandler | undefined {
    return this.handlers.get(kind);
  }
}

export interface InboxStore {
  insertReceived(item: InboxItem): Promise<Result<InsertResult, InboxStoreError>>;
  get(id: RecordId): Promise<Result<InboxItem | null, InboxStoreError>>;
  list(query: InboxQuery): Promise<Result<InboxItem[], InboxStoreError>>;
  setState(
    id: RecordId,
    expectedRev: number,
    state: InboxState,
    now: UnixMillis,
  ): Promise<Result<InboxItem, InboxStoreError>>;
  expireDue(now: UnixMillis): Promise<Result<RecordId[], InboxStoreError>>;
  setAppMuted(app: string, muted: boolean): Promise<Result<void, InboxStoreError>>;
  isAppMuted(app: string): Promise<Result<boolean, InboxStoreError>>;
  registerApp(entry: AppEntry, options?: { ifAbsent?: boolean }): Promise<Result<void, RegistryError>>;
  updateApp(app: string, patch: AppPatch): Promise<Result<void, RegistryError>>;
  removeApp(app: string): Promise<Result<void, RegistryError>>;
  getApp(app: string): Promise<Result<AppEntry | null, InboxStoreError>>;
  listApps(): Promise<Result<AppEntry[], InboxStoreError>>;
}

export function inboxDeterministicId(
  from: PeerKey,
  kind: string,
  sourceItemId: RecordId,
): Result<RecordId, { kind: "invalid-item" }> {
  if (typeof kind !== "string" || kind.length === 0) {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  if (typeof sourceItemId !== "string" || sourceItemId.length === 0) {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  const peer = canonicalText(from);
  if (!peer.ok) return { ok: false, error: { kind: "invalid-item" } };
  let value: string;
  try {
    value = new TextDecoder().decode(canonicalJson({
      from: peer.text,
      kind,
      source_item_id: sourceItemId,
    }));
  } catch {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  const digest = sha256(new TextEncoder().encode(value));
  return {
    ok: true,
    value: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("") as RecordId,
  };
}

export function immutablePayload(item: InboxItem): string {
  const payload: Record<string, unknown> = {
    kind: item.kind,
    app: item.app,
    from: item.from,
    to: item.to,
    summary: item.summary,
    open: item.open,
    actions: item.actions,
    expiresAt: item.expiresAt,
    ext: item.ext,
    extra: item.extra,
    unknownFields: item.unknownFields ?? {},
  };
  if (item.offer !== undefined) payload.offer = item.offer;
  return new TextDecoder().decode(canonicalJson(JSON.parse(JSON.stringify(payload))));
}

export const NO_EXPIRY_AT = 9_007_199_254_740_991;

export type InboxError =
  | { kind: "invalid-item" }
  | { kind: "id-collision" }
  | { kind: "unsupported-action" }
  | { kind: "store"; error: InboxStoreError };

/** dispatch remains unavailable until caller authorization and fenced claims exist. */
export async function dispatchAction(
  _id: RecordId,
  _expectedRev: number,
  _action: InboxAction,
  _now: UnixMillis,
  _store: InboxStore,
  _registry: InboxRegistry,
): Promise<Result<ActionResult, InboxError>> {
  return { ok: true, value: { kind: "failed", error: { kind: "unavailable" } } };
}

export interface OwnKeyStore {
  list(): Promise<Result<PeerKey[], InboxStoreError>>;
}

export async function receiveDelivery(
  message: InboxItemDelivery,
  now: UnixMillis,
  store: InboxStore,
  ownKeys: OwnKeyStore,
): Promise<Result<InsertResult, InboxError>> {
  const own = await ownKeys.list();
  if (!own.ok) return { ok: false, error: { kind: "store", error: own.error } };
  const ownSet = new Set(own.value);
  if (!message.to.some(peer => ownSet.has(peer))) {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  const id = inboxDeterministicId(message.from, message.kind, message.sourceItemId);
  if (!id.ok) return { ok: false, error: { kind: "invalid-item" } };
  const item: InboxItem = {
    id: id.value,
    rev: 1,
    updated_at: now,
    deleted_at: null,
    v: 1,
    kind: message.kind,
    app: message.app,
    from: message.from,
    to: message.to,
    summary: message.summary,
    offer: message.offer,
    open: message.open,
    actions: message.actions,
    state: "new",
    expiresAt: message.expiresAt,
    ext: message.ext,
    extra: message.extra,
  };
  const inserted = await store.insertReceived(item);
  if (!inserted.ok) return { ok: false, error: { kind: "store", error: inserted.error } };
  return { ok: true, value: inserted.value };
}
