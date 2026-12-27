// direct app data: an app sends a small json body to the same app on another peer over the
// authenticated connection, and its subscribers receive `{ app, from, body }`. `from` is the
// identity the transport authenticated for the stream, never a field of the frame. the core
// authenticates, bounds and delivers; it never decides access: an app checks effective access
// for `from` itself. delivery is direct only: no queue and no relay, so an app decides on retry.
//
// the frame is the existing app-extension shape `{ "type": "<app>:data", "v": 1, "body": ... }`;
// the app id in it is a namespace, not an identity. a frame for an app with no subscriber here
// is dropped and counted, never an error to the sender. other app-extension types stay ignored.

import type { PeerKey } from "../../identity/index.js";
import {
  APP_DATA_PER_SENDER_PER_MINUTE, APP_DATA_SUBSCRIBERS_PER_APP,
  type AppData, type AppDataListener, type AppSubscription,
} from "../apps.js";
import type { Clock } from "../ports.js";
import { createInboundBudget } from "./reachability/budget.js";

export const APP_DATA_SUFFIX = ":data";
export const APP_DATA_VERSION = 1;
const APP_ID_MAX_CHARS = 64;

export function validApp(app: unknown): app is string {
  return typeof app === "string" && app.length > 0 && [...app].length <= APP_ID_MAX_CHARS &&
    !app.includes(":") && app !== "haruspex" && !app.startsWith("haruspex.");
}

/** the app an app data frame type addresses; reserved and malformed namespaces address none. */
export function addressedApp(type: unknown): string | undefined {
  if (typeof type !== "string" || !type.endsWith(APP_DATA_SUFFIX)) return undefined;
  const app = type.slice(0, -APP_DATA_SUFFIX.length);
  return validApp(app) ? app : undefined;
}

/**
 * decodes an app data frame; another version or a missing body is ignored like any unknown
 * extension frame. fields other than `body` are never read, so a `from` in it has no effect.
 */
export function decodeAppData(frame: Uint8Array): { readonly body: unknown } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(frame));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const fields = value as Record<string, unknown>;
  return fields.v === APP_DATA_VERSION && Object.hasOwn(fields, "body") ? { body: fields.body } : undefined;
}

export function createAppData(clock: Clock) {
  const subscribers = new Map<string, Set<AppDataListener>>();
  const senders = createInboundBudget(clock, {
    perSender: APP_DATA_PER_SENDER_PER_MINUTE, global: Number.MAX_SAFE_INTEGER,
  });
  return {
    subscribe(app: string, listener: AppDataListener): AppSubscription {
      if (!validApp(app)) return { ok: false, reason: "invalid_app" };
      const listeners = subscribers.get(app) ?? new Set();
      if (listeners.size >= APP_DATA_SUBSCRIBERS_PER_APP) return { ok: false, reason: "limit_reached" };
      // one place per subscription, even if the same function subscribes twice.
      const entry: AppDataListener = (data) => listener(data);
      listeners.add(entry);
      subscribers.set(app, listeners);
      return {
        ok: true,
        value: () => {
          listeners.delete(entry);
          if (listeners.size === 0 && subscribers.get(app) === listeners) subscribers.delete(app);
        },
      };
    },
    /** hands an admitted frame to the app's subscribers, with `from` as the transport resolved it. */
    deliver(from: PeerKey, app: string, body: unknown): "delivered" | "app_data_unregistered" | "app_data_rate" {
      const listeners = subscribers.get(app);
      if (listeners === undefined) return "app_data_unregistered";
      if (!senders.allow(from)) return "app_data_rate";
      const data: AppData = { app, from, body };
      for (const listener of [...listeners]) {
        try {
          listener(data);
        } catch {
          // a throwing subscriber never stops delivery to the others.
        }
      }
      return "delivered";
    },
  };
}
