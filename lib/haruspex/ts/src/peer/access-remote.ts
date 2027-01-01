import { z } from "zod";
import { parsePeerKey } from "../identity/index.js";
import { WireKnockScopeSchema } from "../protocol/schema.js";
import type { PeerAccess } from "./access.js";
import type { LocalPeer } from "./api.js";
import type { AppConsent } from "./apps.js";
import type { ProfileStatus } from "../social/profile/profile.js";
import { validRequestIntro } from "../social/request/wire.js";
import { AppAccessStatusSchema } from "./joined-apps/schema.js";
import type { ScopedResult } from "./apps.js";
import type { Channel } from "./ports.js";
import {
  bridgeDone, bridgeSuccess, consentFailureSchema as consentFailure, consentPendingSchema,
  knockFailureSchema as knockFailure, scopedStatusSchema as scopedStatus,
} from "./schema.js";

export function createRemoteAccess(channel: Channel): {
  access: LocalPeer["access"];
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
  const knockDone = z.union([bridgeDone, knockFailure]);
  const consentDone = z.union([bridgeDone, consentFailure]);
  const knockSent = z.union([bridgeSuccess(z.string()), knockFailure]);
  async function setStatus(app: string, status: ProfileStatus | null): Promise<ScopedResult> {
    const result = await call("app_set_status", { app, status }, scopedStatus);
    return "detail" in result ? { ok: false, reason: "failed" } : result;
  }
  const invalidKnock = () => Promise.resolve({ ok: false as const, reason: "refused" as const, detail: "invalid knock" });
  function knockForApp(app: string, to: string, scope: Parameters<PeerAccess["knockForApp"]>[2], message?: string) {
    const key = parsePeerKey(to);
    if (!key.ok || !app || [...app].length > 256 || scope.kind !== "resource" || scope.resourceId !== app ||
        !WireKnockScopeSchema.safeParse(scope).success || (message !== undefined && !validRequestIntro(message))) {
      return invalidKnock();
    }
    return call("access_knock", {
      app, to: key.peer_key, scope, ...(message === undefined ? {} : { message }),
    }, knockSent, true);
  }
  return {
    access: {
      knock: (to, scope, message) => message === undefined || validRequestIntro(message)
        ? call("access_knock", { to, scope, ...(message === undefined ? {} : { message }) }, knockSent, true)
        : invalidKnock(),
      knockForApp,
      respondToKnock: (id, decision, options) => call("access_answer", { id, decision, ...(options === undefined ? {} : { options }) },
        knockDone, true),
      async checkAppAccess(authority, app) {
        const result = await call("access_check_app", { authority, app }, AppAccessStatusSchema);
        return typeof result === "string" ? result : "unconfirmed";
      },
      leaveApp: (authority, app) => call("access_leave_app", { authority, app }, bridgeDone),
      removeJoinedApp: (authority, app) => call("access_remove_joined_app", { authority, app }, bridgeDone),
    },
    consent: {
      setActivity: (app, enabled) => call("app_set_activity", { app, enabled }, consentDone),
      getActivity: (app) => call("app_get_activity", { app }, z.union([bridgeSuccess(z.boolean()), consentFailure])),
      request: (app, scopes, reason, relay) => {
        const key = relay === undefined ? undefined : parsePeerKey(relay);
        if (key !== undefined && !key.ok) return Promise.resolve({ ok: false, reason: "failed", detail: "invalid relay key" });
        return call("consent_request", {
          app, scopes, reason, ...(key?.ok ? { relay: key.peer_key } : {}),
        }, z.union([bridgeSuccess(consentPendingSchema), consentFailure]));
      },
      grant: (id, options) => call("consent_grant", { id, ...options }, consentDone),
      decline: (id) => call("consent_decline", { id }, consentDone),
      revoke: (app) => call("consent_revoke", { app }, consentDone),
    },
    setStatus,
  };
}
