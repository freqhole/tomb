// `peer.as(app)` over a bridge: direct app data only. scoped reads stay off the bridge. a local
// subscription per app turns on the bridge's `app.data` events with `app_subscribe`, and the last
// cancel turns them off with `app_unsubscribe`.

import { z } from "zod";
import { peerKeyText } from "../devices/wire.js";
import { APP_DATA_SUBSCRIBERS_PER_APP, type AppDataListener, type AppDataPeer, type AppSubscription } from "./apps.js";
import type { Cancel, Channel } from "./ports.js";

const wireSend = z.enum(["delivered", "unreachable", "refused"]);
const wireEvent = z.object({
  type: z.literal("app.data"),
  item: z.object({ app: z.string(), from: peerKeyText, body: z.json() }),
});

type Opened = "ok" | Extract<AppSubscription, { ok: false }>["reason"];
interface Forwarding {
  readonly listeners: Set<AppDataListener>;
  readonly opened: Promise<Opened>;
  readonly stop: Cancel;
}

export function createRemoteAppData(channel: Channel): (app: string) => AppDataPeer {
  const forwarding = new Map<string, Forwarding>();

  function close(app: string, entry: Forwarding, unsubscribe: boolean) {
    if (entry.listeners.size > 0 || forwarding.get(app) !== entry) return;
    forwarding.delete(app);
    entry.stop();
    if (unsubscribe) void channel.call({ method: "app_unsubscribe", params: { app } }).catch(() => undefined);
  }

  function open(app: string): Forwarding {
    const listeners = new Set<AppDataListener>();
    const stop = channel.onEvent((event) => {
      const parsed = wireEvent.safeParse(event);
      if (!parsed.success || parsed.data.item.app !== app) return;
      for (const listener of [...listeners]) {
        try {
          listener(parsed.data.item);
        } catch {
          // a throwing subscriber never stops delivery to the others.
        }
      }
    });
    const opened = channel.call({ method: "app_subscribe", params: { app } }).then((reply): Opened => {
      if (reply.ok) return "ok";
      if (reply.error.code === "limit_reached") return "limit_reached";
      return reply.error.code === "refused" ? "invalid_app" : "failed";
    }, (): Opened => "failed");
    return { listeners, opened, stop };
  }

  return (app) => ({
    async send(to, body) {
      try {
        const reply = await channel.call({ method: "app_send", params: { app, to, body } });
        if (!reply.ok) return "refused";
        const parsed = wireSend.safeParse(reply.value);
        return parsed.success ? parsed.data : "refused";
      } catch {
        return "unreachable";
      }
    },
    async subscribe(listener) {
      let entry = forwarding.get(app);
      if (entry === undefined) {
        entry = open(app);
        forwarding.set(app, entry);
      }
      if (entry.listeners.size >= APP_DATA_SUBSCRIBERS_PER_APP) return { ok: false, reason: "limit_reached" };
      // one place per subscription, even if the same function subscribes twice.
      const own: AppDataListener = (data) => listener(data);
      entry.listeners.add(own);
      const opened = await entry.opened;
      if (opened !== "ok") {
        entry.listeners.delete(own);
        close(app, entry, false);
        return { ok: false, reason: opened };
      }
      const current = entry;
      return {
        ok: true,
        value: () => {
          if (current.listeners.delete(own)) close(app, current, true);
        },
      };
    },
  });
}
