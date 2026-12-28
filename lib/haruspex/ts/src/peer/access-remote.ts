import { z } from "zod";
import { parsePeerKey } from "../identity/index.js";
import { WireKnockScopeSchema } from "../protocol/shared.js";
import { appGrantRecordFromWire } from "../social/access/grant.js";
import type { PeerAccess } from "./access.js";
import type { AppConsent } from "./apps.js";
import type { ProfileStatus } from "../social/profile/profile.js";
import type { ScopedResult } from "./apps.js";
import type { Channel } from "./ports.js";

const knockFailure = z.object({
  ok: z.literal(false), detail: z.string(),
  reason: z.enum(["refused", "unreachable", "not_found", "already_pending", "unavailable", "strong_required", "failed"]),
});
const consentFailure = z.object({ ok: z.literal(false), detail: z.string(), reason: z.enum(["not_found", "failed"]) });
const done = z.object({ ok: z.literal(true) });
const outcome = z.enum(["accepted", "denied"]);
const record = z.object({
  id: z.string(), nodeId: z.string(), direction: z.enum(["inbound", "outbound"]),
  scope: WireKnockScopeSchema, message: z.string(), status: z.enum(["pending", "accepted", "denied"]),
  createdAt: z.number(), processedAt: z.number().nullish().transform((value) => value ?? undefined),
  processedBy: z.string().nullish().transform((value) => value ?? undefined),
  decisions: z.array(z.object({
    byNodeId: z.string(), outcome, at: z.number(),
    grantedRole: z.string().nullish().transform((value) => value ?? undefined),
  })),
});
export const wireAccess = z.object({
  knocksIn: z.array(record),
  knocksOut: z.array(record),
  consent: z.array(z.object({
    id: z.string(), app: z.string(), reason: z.string(), read: z.array(z.string()),
    write: z.array(z.string()), expires: z.string(), status: z.literal("pending"),
  })),
  appGrants: z.array(z.unknown().transform((row, ctx) => {
    try {
      return appGrantRecordFromWire(row);
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid app grant" });
      return z.NEVER;
    }
  })),
});

export function createRemoteAccess(channel: Channel): {
  access: PeerAccess;
  consent: AppConsent;
  setStatus(app: string, status: ProfileStatus | null): Promise<ScopedResult>;
} {
  async function call<T>(
    method: string, params: Record<string, unknown>, schema: z.ZodType<T>, knock = false,
  ): Promise<T | { ok: false; reason: "failed"; detail: string }> {
    try {
      const reply = await channel.call({ method, params });
      if (reply.ok) return schema.parse(reply.value);
      if (knock && (reply.error.code === "unknown_method" || reply.error.code === "not_implemented")) {
        return schema.parse({ ok: false, reason: "unavailable", detail: reply.error.message });
      }
      if (knock && (reply.error.code === "bad_request" || reply.error.code === "refused")) {
        return schema.parse({ ok: false, reason: "refused", detail: reply.error.message });
      }
      return { ok: false, reason: "failed", detail: reply.error.message };
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
  const knockDone = z.union([done, knockFailure]);
  const consentDone = z.union([done, consentFailure]);
  const scopedStatus = z.union([
    done,
    z.object({ ok: z.literal(false), decision: z.enum(["needs_prompt", "deny"]) }),
    z.object({ ok: z.literal(false), reason: z.enum(["unavailable", "failed"]) }),
  ]);
  async function setStatus(app: string, status: ProfileStatus | null): Promise<ScopedResult> {
    const result = await call("app_set_status", { app, status }, scopedStatus);
    return "detail" in result ? { ok: false, reason: "failed" } : result;
  }
  function knockForApp(app: string, to: string, scope: Parameters<PeerAccess["knockForApp"]>[2], message?: string) {
    const key = parsePeerKey(to);
    if (!key.ok || !app || [...app].length > 256 || scope.kind !== "resource" || scope.resourceId !== app ||
        !WireKnockScopeSchema.safeParse(scope).success || (message !== undefined && [...message].length > 280)) {
      return Promise.resolve({ ok: false as const, reason: "refused" as const, detail: "invalid knock" });
    }
    return call("access_knock", {
      app, to: key.peer_key, scope, ...(message === undefined ? {} : { message }),
    }, z.union([z.object({ ok: z.literal(true), value: z.string() }), knockFailure]), true);
  }
  return {
    access: {
      knock: (to, scope, message) => call("access_knock", { to, scope, ...(message === undefined ? {} : { message }) },
        z.union([z.object({ ok: z.literal(true), value: z.string() }), knockFailure]), true),
      knockForApp,
      respondToKnock: (id, decision, options) => call("access_answer", { id, decision, ...(options === undefined ? {} : { options }) },
        knockDone, true),
    },
    consent: {
      setActivity: (app, enabled) => call("app_set_activity", { app, enabled }, consentDone),
      getActivity: (app) => call("app_get_activity", { app }, z.union([
        z.object({ ok: z.literal(true), value: z.boolean() }),
        consentFailure,
      ])),
      request: (app, scopes, reason) => call("consent_request", { app, scopes, reason }, z.union([
        z.object({ ok: z.literal(true), value: z.object({ id: z.string(), status: z.literal("pending") }) }),
        consentFailure,
      ])),
      grant: (id, options) => call("consent_grant", { id, ...options }, consentDone),
      decline: (id) => call("consent_decline", { id }, consentDone),
      revoke: (app) => call("consent_revoke", { app }, consentDone),
    },
    setStatus,
  };
}
