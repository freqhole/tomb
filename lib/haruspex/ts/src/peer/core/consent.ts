import type { ConsentRequestView } from "../../panel/view-models/consent.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { createExtRegistry } from "../../record/ext_registry.js";
import { appGrantRecordFromWire, grantsFromRecords } from "../../social/access/grant.js";
import { authorize, validGrantFields } from "../../social/access/rules.js";
import type { AppGrantBody, Scope, ScopedVerb } from "../../social/access/scope.js";
import type { DeltaOperation } from "../../social/core/contracts.js";
import { RecordIdSchema } from "../../social/core/primitives.js";
import type { AppConsent, AppResult, ConsentOptions, ScopedPeer, ScopedResult } from "../apps.js";
import type { CoreContext } from "./context.js";
import { sendAppData } from "./send.js";
import { PEER_CORE_CALLER, scopeFor } from "./ids.js";
import { entry } from "./notifications/entry.js";
import { appAnswers, clearAppStatus, getAppActivity, loadSettings, setAppActivity, setAppStatus } from "./presence/settings.js";
import { validateStatus } from "../../social/profile/profile.js";

const MAX_PENDING = 256;
const failure = (reason: "failed" | "not_found", detail: string) => ({ ok: false, reason, detail } as const);
const scopeLabel = (scope: Scope) => scope.kind === "ext_namespace" ? scope.namespace : scope.name;

export function createConsent(
  context: () => Promise<CoreContext>,
  options: ConsentOptions,
  enqueue: <T>(work: () => Promise<T>) => Promise<T>,
) {
  const pending = new Map<string, {
    view: ConsentRequestView; scopes: readonly ScopedVerb[]; at: number; relayKey?: PeerKey;
  }>();
  const registry = options.extensions ?? createExtRegistry();
  const run = <T>(work: (ctx: CoreContext) => Promise<AppResult<T>>): Promise<AppResult<T>> => enqueue(async () => {
    try { return await work(await context()); }
    catch (error) { return failure("failed", error instanceof Error ? error.message : String(error)); }
  });

  async function replace(ctx: CoreContext, app: string, grant?: AppGrantBody): Promise<boolean> {
    const now = ctx.clock.now();
    const tx = await ctx.store.begin();
    try {
      const { appGrants } = await tx.load(scopeFor(ctx.key, [], ["app_grant"]));
      const clearStatus = appGrants.some(row => row.app === app && row.deleted_at === null &&
        ((row.expires_at !== null && row.expires_at <= now) ||
          !row.scopes.some(({ scope, verb }) => verb === "write" && scope.kind === "action" && scope.name === "status:write")));
      const operations: DeltaOperation[] = appGrants.filter((row) => row.app === app && row.deleted_at === null)
        .map((row) => ({
          op: "tombstone", record_kind: "app_grant", id: RecordIdSchema.parse(row.id),
          expected_rev: row.rev, deleted_at: now,
        }));
      if (grant) operations.push({
        op: "upsert",
        record: { kind: "app_grant", record: appGrantRecordFromWire({
          ...grant, id: ctx.ids.next("app-grant"), rev: 0, updated_at: now, v: 1,
        }) },
      });
      if (operations.length) await tx.apply({ operations, claim: null, policyTrace: [], rateWindows: [] });
      await tx.commit();
      return clearStatus;
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }

  const api: AppConsent = {
    setActivity: (app, enabled) => run<void>(async (ctx) => {
      if (app === PEER_CORE_CALLER.app || typeof enabled !== "boolean") return failure("failed", "invalid app activity");
      await setAppActivity(ctx, app, enabled);
      ctx.options.onChange?.();
      return { ok: true };
    }),
    getActivity: (app) => run<boolean>(async (ctx) => {
      if (app === PEER_CORE_CALLER.app) return failure("failed", "invalid app activity");
      return { ok: true, value: await getAppActivity(ctx, app) };
    }),
    request: (app, { read, write }, reason, relay) => run(async (ctx) => {
      const relayKey = relay === undefined ? undefined : parsePeerKey(relay);
      const scopes = structuredClone([
        ...read.map((scope) => ({ scope, verb: "read" as const })),
        ...write.map((scope) => ({ scope, verb: "write" as const })),
      ]);
      if (app === PEER_CORE_CALLER.app || !scopes.length || scopes.length > 64 || typeof reason !== "string" || reason.length > 280 ||
          (relayKey !== undefined && !relayKey.ok) ||
          !validGrantFields({ app, scopes, granted_at: ctx.clock.now(), expires_at: null })) {
        return failure("failed", "invalid consent request");
      }
      if (pending.size >= MAX_PENDING) return failure("failed", "too many pending consent requests");
      const id = ctx.ids.next("consent");
      pending.set(id, { scopes, at: ctx.clock.now(), view: {
        id, app, reason, read: read.map(scopeLabel), write: write.map(scopeLabel), expires: "", status: "pending",
        relay: relay !== undefined,
      }, ...(relayKey?.ok && { relayKey: relayKey.peer_key }) });
      ctx.options.onChange?.();
      return { ok: true, value: { id, status: "pending" } };
    }),
    grant: (id, { access, expiresAt }) => run<void>(async (ctx) => {
      const request = pending.get(id);
      if (!request) return failure("not_found", "consent request not found");
      if (access !== "full" && access !== "read-only") return failure("failed", "invalid consent answer");
      const grant = {
        app: request.view.app, scopes: request.scopes.filter(({ verb }) => access === "full" || verb === "read"),
        granted_at: ctx.clock.now(), expires_at: expiresAt ?? null,
      };
      if (!grant.scopes.length || !validGrantFields(grant)) return failure("failed", "invalid app grant");
      if (await replace(ctx, grant.app, grant)) await clearAppStatus(ctx, grant.app);
      pending.delete(id);
      if (request.relayKey !== undefined) ctx.track(ctx.relay.refreshAppProvider(request.view.app, request.relayKey));
      ctx.options.onChange?.();
      return { ok: true };
    }),
    decline: (id) => run<void>(async (ctx) => {
      if (!pending.delete(id)) return failure("not_found", "consent request not found");
      ctx.options.onChange?.();
      return { ok: true };
    }),
    revoke: (app) => run<void>(async (ctx) => {
      if (app === PEER_CORE_CALLER.app) return failure("failed", "reserved app");
      await replace(ctx, app);
      await clearAppStatus(ctx, app);
      ctx.options.onChange?.();
      return { ok: true };
    }),
  };

  const scoped = (app: string): ScopedPeer => {
    async function permitted<T>(scope: Scope, verb: ScopedVerb["verb"], use: (ctx: CoreContext) => Promise<ScopedResult<T>>):
      Promise<ScopedResult<T>> {
      try {
        if (app === PEER_CORE_CALLER.app) return { ok: false, decision: "deny" };
        const ctx = await context();
        const snapshot = await ctx.read();
        const now = ctx.clock.now();
        const grants = grantsFromRecords(snapshot.appGrants)
          .filter(({ expires_at }) => expires_at === null || expires_at > now);
        const decision = authorize({ unlisted: options.unlisted ?? "prompt" }, grants, registry, { app }, scope, verb, now);
        return decision === "allow" ? await use(ctx) : { ok: false, decision };
      } catch {
        return { ok: false, reason: "failed" };
      }
    }
    return {
      setStatus: (status) => enqueue(() => permitted<void>({ kind: "action", name: "status:write" }, "write", async (ctx) => {
        if (appAnswers((await loadSettings(ctx)).app_activity)[app] !== true) return { ok: false, reason: "unavailable" };
        const valid = status === null ? { ok: true as const, value: null } : validateStatus(status, ctx.clock.now());
        if (!valid.ok) return { ok: false, reason: "failed" };
        await setAppStatus(ctx, app, valid.value);
        ctx.options.onChange?.();
        return { ok: true };
      })),
      readDataset: (name) => permitted<unknown>({ kind: "dataset", name }, "read", async (ctx) => {
        switch (name) {
          case "profile": return { ok: true, value: structuredClone(ctx.profile) };
          case "groups": return { ok: true, value: await ctx.groups.read() };
          case "inbox": {
            const result = await ctx.inbox.list({ limit: 256 });
            return result.ok ? { ok: true, value: result.value } : { ok: false, reason: "failed" };
          }
          case "policy": return { ok: true, value: (await ctx.read()).policy };
          case "friends":
          case "contacts": {
            const { edges } = await ctx.read();
            return { ok: true, value: edges.filter((edge) => edge.deleted_at === null &&
              (name === "contacts" ? edge.status !== "blocked" : edge.status === "accepted" || edge.status === "allowed")) };
          }
          default: return { ok: false, reason: "unavailable" };
        }
      }),
      readExt: (namespace) => permitted<unknown>({ kind: "ext_namespace", namespace }, "read", async () =>
        options.extensions ? { ok: true, value: await options.extensions.read(namespace) } : { ok: false, reason: "unavailable" }),
      writeExt: (namespace, value) => permitted<void>({ kind: "ext_namespace", namespace }, "write", async () => {
        if (!options.extensions) return { ok: false, reason: "unavailable" };
        await options.extensions.write(namespace, value);
        return { ok: true };
      }),
      send: async (to, body) => {
        const key = parsePeerKey(to);
        if (!key.ok) return "refused";
        try {
          return await sendAppData(await context(), app, key.peer_key, body);
        } catch {
          return "unreachable";
        }
      },
      subscribe: async (listener) => {
        try {
          return (await context()).appData.subscribe(app, listener);
        } catch {
          return { ok: false, reason: "failed" };
        }
      },
    };
  };
  return {
    api, scoped,
    pending: () => [...pending.values()].reverse().map(({ view }) => structuredClone(view)),
    clear: () => pending.clear(),
    // an app asking to connect is an inbox row until it is answered; opening it shows the request.
    entries: () => [...pending.values()].map(({ view, at }) => entry(view.id, {
      kind: "app-consent", app: view.app, createdAt: at, summary: { key: "inbox-notification-app-consent" },
    })),
  };
}
