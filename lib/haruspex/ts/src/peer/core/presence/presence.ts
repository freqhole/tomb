// presence: a heartbeat to friends on a timer and an in-memory "online until stale" record for
// each friend that sent one. everything goes through the injected clock. only the last-seen time
// is persisted (on the friend's edge); who is online is never stored.
//
// peers are keyed by peer key, one key per friend. when a person has several devices the map
// below is where their presence would merge (online if any device is online); design row D-DEV
// decides how a friend edge names the person before that is built.

import type { PeerKey } from "../../../identity/index.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  DEFAULT_PRESENCE_AUDIENCE,
  acceptPresence,
  mayReceivePresence,
  type PresenceAudience,
} from "../../../social/profile/presence.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { heartbeatBody } from "../../../social/request/wire.js";
import type { Cancel } from "../../ports.js";
import type { CoreContext, Presence, PresenceOptions } from "../context.js";
import { scopeFor } from "../ids.js";
import { loadPresenceAudience, savePresenceAudience } from "./settings.js";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_STALE_AFTER_MS = 90_000;

export function createPresence(ctx: CoreContext, options: PresenceOptions = {}): Presence {
  const intervalMs = options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  let audience = options.audience ?? DEFAULT_PRESENCE_AUDIENCE;
  const heardFrom = new Map<PeerKey, Cancel>();
  let timer: Cancel | undefined;
  let beating = false;
  let closed = false;

  const at = (offset: number) => (ctx.clock.now() + offset) as UnixMillis;
  // read through a function: the audience can change while a beat awaits the store.
  const currentAudience = (): PresenceAudience => audience;

  function body() {
    return heartbeatBody({ from: ctx.key, username: ctx.profile.name });
  }

  /** sends a heartbeat to everyone allowed to see us; true when there is anyone to keep beating for. */
  async function beatAll(): Promise<boolean> {
    // a long advance of a manual clock can fire several ticks before one beat ends; one in flight is enough.
    if (beating || closed || audience === "nobody") return false;
    beating = true;
    let recipients = 0;
    try {
      const snapshot = await ctx.read();
      for (const edge of snapshot.edges) {
        if (edge.peer_key === null || edge.peer_key === ctx.key || currentAudience() === "nobody") continue;
        if (mayReceivePresence(currentAudience(), liveEdge(snapshot, edge.peer_key))) {
          recipients++;
          await ctx.send(edge.peer_key, body());
        }
      }
    } finally {
      beating = false;
    }
    return recipients > 0;
  }

  // the timer only runs while there is someone to beat for, so a peer with no friends, or one that
  // shares presence with nobody, schedules nothing. a new friend, a heartbeat from one, or a change of
  // audience starts it again. the next tick is set after the beat, so a long advance skips missed ticks.
  function ensureTicking(): void {
    if (closed || timer !== undefined) return;
    timer = ctx.clock.schedule(at(intervalMs), tick);
  }

  function tick(): void {
    timer = undefined;
    if (closed) return;
    ctx.track(beatAll().then((more) => { if (more) ensureTicking(); }));
  }

  function markOnline(peer: PeerKey): boolean {
    const previous = heardFrom.get(peer);
    previous?.();
    heardFrom.set(peer, ctx.clock.schedule(at(staleAfterMs), () => {
      if (heardFrom.delete(peer)) {
        ctx.options.onChange?.();
        if (ctx.trace.active) ctx.trace.emit({ kind: "presence", peer, online: false });
      }
    }));
    return previous === undefined;
  }

  async function beatTo(peer: PeerKey): Promise<void> {
    if (closed || audience === "nobody") return;
    const snapshot = await ctx.read([peer]);
    if (!mayReceivePresence(audience, liveEdge(snapshot, peer))) return;
    ensureTicking();
    await ctx.send(peer, body());
  }

  return {
    async start() {
      audience = await loadPresenceAudience(ctx) ?? audience;
      ctx.track(beatAll().then((more) => { if (more) ensureTicking(); }));
    },
    audience: () => audience,
    async setAudience(next) {
      audience = next;
      await savePresenceAudience(ctx, next);
      if (next !== "nobody") ensureTicking();
      ctx.options.onChange?.();
    },
    online: () => new Set(heardFrom.keys()),
    async received(from) {
      const snapshot = await ctx.read([from]);
      if (!acceptPresence(liveEdge(snapshot, from), from)) return;
      const wasOffline = markOnline(from);
      if (wasOffline) {
        ctx.options.onChange?.();
        if (ctx.trace.active) ctx.trace.emit({ kind: "presence", peer: from, online: true });
        // a friend that just appeared learns we are here without waiting for the next tick.
        ctx.track(beatTo(from));
      }
      ensureTicking();
      const saved = await ctx.friends.recordLastSeen(from, scopeFor(ctx.key, [from]), ctx.clock.now());
      if (!saved.ok) ctx.emergent("last_seen_failed", ctx.describe(saved.error), from);
    },
    beatTo,
    close() {
      closed = true;
      timer?.();
      timer = undefined;
      for (const cancel of heardFrom.values()) cancel();
      heardFrom.clear();
    },
  };
}
