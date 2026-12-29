import type { PeerKey } from "../identity/index.js";
import type { AppDisplayError } from "../inbox/app-display.js";
import type { AppEntry, AppPatch, InboxStore, InboxStoreError, RegistryError } from "../inbox/model.js";
import { compareInboxIds } from "../inbox/state.js";
import type { ExtRegistry } from "../record/ext_registry.js";
import type { Scope, UnlistedAppPolicy } from "../social/access/scope.js";
import type { ProfileStatus } from "../social/profile/profile.js";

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
  /** enables or disables this app's separately attributed status; disabled by default. */
  setActivity(app: string, enabled: boolean): Promise<AppResult>;
  /** reads this app's activity answer; an unset answer is false. */
  getActivity(app: string): Promise<AppResult<boolean>>;
  request(app: string, scopes: { read: readonly Scope[]; write: readonly Scope[] }, reason: string, relay?: PeerKey):
    Promise<AppResult<{ id: string; status: "pending" }>>;
  grant(id: string, options: { access: "full" | "read-only"; expiresAt?: number }): Promise<AppResult>;
  decline(id: string): Promise<AppResult>;
  revoke(app: string): Promise<AppResult>;
}

export type ScopedResult<T = void> =
  | ([T] extends [void] ? { ok: true } : { ok: true; value: T })
  | { ok: false; decision: "needs_prompt" | "deny" }
  | { ok: false; reason: "unavailable" | "failed" };

export interface ScopedPeer extends AppDataPeer {
  setStatus(status: ProfileStatus | null): Promise<ScopedResult>;
  readDataset(name: string): Promise<ScopedResult<unknown>>;
  readExt(namespace: string): Promise<ScopedResult<unknown>>;
  writeExt(namespace: string, value: unknown): Promise<ScopedResult>;
}

/** the largest app data frame, checked before it is decoded; the `haruspex:app` relay item cap. */
export const APP_DATA_MAX_BYTES = 64 * 1024;
/** app data frames one sender identity may deliver per minute, over all its devices and apps. */
export const APP_DATA_PER_SENDER_PER_MINUTE = 10;
/** live subscribers one app may hold on this peer. */
export const APP_DATA_SUBSCRIBERS_PER_APP = 8;

/** one app data frame as its subscribers see it; `from` is the transport-authenticated sender. */
export interface AppData {
  readonly app: string;
  readonly from: PeerKey;
  readonly body: unknown;
}

export type AppDataListener = (data: AppData) => void;

/**
 * how a direct send ended: handed to a live stream of the recipient, no device of the recipient
 * could be reached, or refused here before anything was sent (an invalid app, an oversize or
 * unencodable body, or this peer itself as the recipient).
 */
export type AppSend = "delivered" | "unreachable" | "refused";

export type AppSubscription =
  | { readonly ok: true; readonly value: () => void }
  | { readonly ok: false; readonly reason: "invalid_app" | "limit_reached" | "failed" };

/**
 * direct app data between the same app on two peers. the core only authenticates, bounds and
 * delivers: the app checks the sender's effective access itself, and decides on any retry.
 */
export interface AppDataPeer {
  /** sends `body` to this app on every active device of `to`, directly: no queue, no relay. */
  send(to: string, body: unknown): Promise<AppSend>;
  /** `listener` receives each frame for this app until the returned function is called. */
  subscribe(listener: AppDataListener): Promise<AppSubscription>;
}

export type AppRegistration = { id: string } & Pick<AppEntry, "name" | "description" | "icon" | "visibility" | "relay"> & {
  relayUse: "use" | "off";
};
type AppRegistrationInput = Omit<AppRegistration, "relay" | "relayUse"> & {
  relay?: { key: PeerKey; provides?: boolean; checkedAt?: number };
};

export type AppResult<T = void> =
  | ([T] extends [void] ? { readonly ok: true } : { readonly ok: true; readonly value: T })
  | AppFailure;

type AppFailure =
  | { readonly ok: false; readonly reason: "invalid_app"; readonly error: "invalid-entry" | AppDisplayError["kind"]; readonly detail: string }
  | { readonly ok: false; readonly reason: "not_found" | "failed"; readonly detail: string };

export interface PeerApps {
  /** registers defaults at startup without replacing metadata already stored for this id. */
  register(app: AppRegistrationInput): Promise<AppResult>;
  /** all locally registered apps, by id; registration does not grant access. */
  list(): Promise<AppResult<readonly AppRegistration[]>>;
  /** omitted fields are kept; a blank description or null icon clears that field. */
  update(id: string, patch: AppPatch): Promise<AppResult>;
  /** removes the registration, without touching its inbox items or mute state. */
  remove(id: string): Promise<AppResult>;
  /** changes this identity's per-app relay choice; absent means use. */
  setRelayUse(app: string, use: "use" | "off"): Promise<AppResult>;
}

export function createPeerApps(
  inbox: () => Promise<InboxStore>,
  relayChoice: (app: string) => "use" | "off" = () => "use",
): PeerApps {
  async function run<T>(command: (store: InboxStore) => Promise<AppResult<T>>): Promise<AppResult<T>> {
    try {
      return await command(await inbox());
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  function failure(error: RegistryError | InboxStoreError): AppFailure {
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
    register: ({ id, relay, ...display }) => write(store => store.registerApp({
      ...display, app: id, kinds: [], version: 1,
      ...(relay === undefined ? {} : { relay: {
        key: relay.key, provides: relay.provides ?? false,
        ...(relay.checkedAt === undefined ? {} : { checkedAt: relay.checkedAt }),
      } }),
    }, { ifAbsent: true })),
    list: () => run<readonly AppRegistration[]>(async store => {
      const result = await store.listApps();
      if (!result.ok) return failure({ kind: "store", error: result.error });
      return { ok: true, value: result.value.map(({ app, name, description, icon, visibility, relay }) => ({
        id: app, name, ...(description === undefined ? {} : { description }), ...(icon === undefined ? {} : { icon }),
        ...(visibility === undefined ? {} : { visibility }),
        ...(relay === undefined ? {} : { relay }), relayUse: relayChoice(app),
      })).sort((left, right) => compareInboxIds(left.id, right.id)) };
    }),
    update: (id, patch) => write(store => store.updateApp(id, patch)),
    remove: id => write(store => store.removeApp(id)),
    setRelayUse: async id => run(async store => {
      const app = await store.getApp(id);
      return app.ok && app.value !== null
        ? { ok: true }
        : app.ok ? { ok: false, reason: "not_found", detail: "app is not registered" } : failure(app.error);
    }),
  };
}
