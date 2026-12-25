import type { AppDisplayError } from "../inbox/app-display.js";
import type { AppEntry, AppPatch, InboxStore, RegistryError } from "../inbox/model.js";
import { compareInboxIds } from "../inbox/state.js";
import type { ExtRegistry } from "../record/ext_registry.js";
import type { Scope, UnlistedAppPolicy } from "../social/access/scope.js";

export interface ConsentOptions {
  /** policy for an app without an explicit grant; defaults to prompt. */
  readonly unlisted?: UnlistedAppPolicy;
  /** host-owned extension data; authorization is checked before invoking either method. */
  readonly extensions?: Pick<ExtRegistry, "get"> & {
    read(namespace: string): Promise<unknown>;
    write(namespace: string, value: unknown): Promise<void>;
  };
}

export interface AppConsent {
  request(app: string, scopes: { read: readonly Scope[]; write: readonly Scope[] }, reason: string):
    Promise<AppResult<{ id: string; status: "pending" }>>;
  grant(id: string, options: { access: "full" | "read-only"; expiresAt?: number }): Promise<AppResult>;
  decline(id: string): Promise<AppResult>;
  revoke(app: string): Promise<AppResult>;
}

export type ScopedResult<T = void> =
  | ([T] extends [void] ? { ok: true } : { ok: true; value: T })
  | { ok: false; decision: "needs_prompt" | "deny" }
  | { ok: false; reason: "unavailable" | "failed" };

export interface ScopedPeer {
  readDataset(name: string): Promise<ScopedResult<unknown>>;
  readExt(namespace: string): Promise<ScopedResult<unknown>>;
  writeExt(namespace: string, value: unknown): Promise<ScopedResult>;
}

export type AppRegistration = { id: string } & Pick<AppEntry, "name" | "description" | "icon" | "visibility">;

export type AppResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T })
  | AppFailure;

type AppFailure =
  | { readonly ok: false; readonly reason: "invalid_app"; readonly error: "invalid-entry" | AppDisplayError["kind"]; readonly detail: string }
  | { readonly ok: false; readonly reason: "not_found" | "failed"; readonly detail: string };

export interface PeerApps {
  /** registers defaults at startup without replacing metadata already stored for this id. */
  register(app: AppRegistration): Promise<AppResult>;
  /** all locally registered apps, by id; registration does not grant access. */
  list(): Promise<AppResult<readonly AppRegistration[]>>;
  /** omitted fields are kept; a blank description or null icon clears that field. */
  update(id: string, patch: AppPatch): Promise<AppResult>;
  /** removes the registration, without touching its inbox items or mute state. */
  remove(id: string): Promise<AppResult>;
}

export function createPeerApps(inbox: () => Promise<InboxStore>): PeerApps {
  async function run<T>(command: (store: InboxStore) => Promise<AppResult<T>>): Promise<AppResult<T>> {
    try {
      return await command(await inbox());
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  function failure(error: RegistryError): AppFailure {
    switch (error.kind) {
      case "invalid-display": return { ok: false, reason: "invalid_app", error: error.error.kind, detail: error.error.kind.replaceAll("-", " ") };
      case "invalid-entry": return { ok: false, reason: "invalid_app", error: "invalid-entry", detail: "invalid app registration" };
      case "not-found": return { ok: false, reason: "not_found", detail: "app not registered" };
      default: return { ok: false, reason: "failed", detail: error.kind === "store" ? error.error.kind : error.kind };
    }
  }
  function write(command: (store: InboxStore) => ReturnType<InboxStore["registerApp"]>): Promise<AppResult> {
    return run<void>(async store => {
      const result = await command(store);
      return result.ok ? { ok: true } : failure(result.error);
    });
  }
  return {
    register: ({ id, ...display }) => write(store => store.registerApp({ ...display, app: id, kinds: [], version: 1 }, { ifAbsent: true })),
    list: () => run<readonly AppRegistration[]>(async store => {
      const result = await store.listApps();
      if (!result.ok) return failure({ kind: "store", error: result.error });
      return { ok: true, value: result.value.map(({ app, name, description, icon, visibility }) => ({
        id: app, name, ...(description === undefined ? {} : { description }), ...(icon === undefined ? {} : { icon }),
        ...(visibility === undefined ? {} : { visibility }),
      })).sort((left, right) => compareInboxIds(left.id, right.id)) };
    }),
    update: (id, patch) => write(store => store.updateApp(id, patch)),
    remove: id => write(store => store.removeApp(id)),
  };
}
