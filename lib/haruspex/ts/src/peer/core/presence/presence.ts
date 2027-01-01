// freshness is per device; only the last-seen time, on the identity's friend edge, is persisted.

import type { PeerKey } from "../../../identity/index.js";
import { liveEdge } from "../../../social/friend/edge.js";
import {
  acceptPresence,
  mayReceivePresence,
} from "../../../social/profile/presence.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { heartbeatBody } from "../../../social/request/wire.js";
import type { Cancel } from "../../ports.js";
import type { CoreContext, Presence, PresenceOptions } from "../context.js";
import { scopeFor } from "../ids.js";
import { askMutuals } from "../profile/mutuals.js";

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
export const DEFAULT_STALE_AFTER_MS = 90_000;

export function createPresence(ctx: CoreContext, options: PresenceOptions = {}): Presence {
  const intervalMs = options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const heardFrom = new Map<PeerKey, Map<PeerKey, Cancel>>();
  const sending = new Set<PeerKey>();
  let timer: Cancel | undefined;
  let beating = false;
  let closed = false;

  const at = (offset: number) => (ctx.clock.now() + offset) as UnixMillis;
  function body() {
    return heartbeatBody({ from: ctx.key, username: ctx.profile.name });
  }

  async function sendHeartbeat(peer: PeerKey): Promise<void> {
    if (sending.has(peer)) return;
    sending.add(peer);
    try {
      await ctx.send(peer, body());
    } finally {
      sending.delete(peer);
    }
  }

  /** sends a heartbeat to everyone allowed to see us; true when there is anyone to keep beating for. */
  async function beatAll(): Promise<boolean> {
    // a long advance of a manual clock can fire several ticks before one beat ends; one in flight is enough.
    if (beating || closed || !sharing()) return false;
    beating = true;
    let recipients = 0;
    try {
      const snapshot = await ctx.read();
      for (const edge of snapshot.edges) {
        if (edge.peer_key === null || edge.peer_key === ctx.key || !sharing()) continue;
        if (mayReceivePresence(ctx.audience, liveEdge(snapshot, edge.peer_key))) {
          recipients++;
          await sendHeartbeat(edge.peer_key);
        }
      }
    } finally {
      beating = false;
    }
    return recipients > 0;
  }

  const sharing = () => ctx.audience !== "nobody" && ctx.reachability !== "nobody";

  // the timer only runs while there is someone to beat for, so a peer with no friends, or one that
  // shares presence with nobody, schedules nothing. a new friend, a heartbeat from one, or a change of
  // audience starts it again. the next tick is set after the beat, so a long advance skips missed ticks.
  function ensureTicking(): void {
    if (closed || timer !== undefined || !sharing()) return;
    timer = ctx.clock.schedule(at(intervalMs), tick);
  }

  function tick(): void {
    timer = undefined;
    if (closed) return;
    ctx.track(beatAll().then((more) => { if (more) ensureTicking(); }));
  }

  function publish(peer: PeerKey, online: boolean) {
    ctx.options.onChange?.();
    if (ctx.trace.active) ctx.trace.emit({ kind: "presence", peer, online });
    if (online) {
      ctx.track(ctx.outbox.reachable(peer));
      ctx.track(askMutuals(ctx, peer));
      if (!ctx.options.transport.subscribeReachable) ctx.appAccess.arrived(peer);
    }
  }

  function forget(peer: PeerKey, device: PeerKey) {
    const devices = heardFrom.get(peer);
    const cancel = devices?.get(device);
    if (!devices || !cancel) return;
    cancel();
    devices.delete(device);
    if (!devices.size) {
      heardFrom.delete(peer);
      publish(peer, false);
    }
  }

  function markOnline(peer: PeerKey, device: PeerKey): boolean {
    const wasOffline = !heardFrom.has(peer);
    const devices = heardFrom.get(peer) ?? new Map<PeerKey, Cancel>();
    devices.get(device)?.();
    devices.set(device, ctx.clock.schedule(at(staleAfterMs), () => forget(peer, device)));
    heardFrom.set(peer, devices);
    return wasOffline;
  }

  async function prune(peer: PeerKey) {
    if (!ctx.devices || !heardFrom.has(peer)) return;
    const active = new Set(await ctx.devices.active(peer));
    for (const device of heardFrom.get(peer)?.keys() ?? []) {
      if (!active.has(device)) forget(peer, device);
    }
  }

  async function beatTo(peer: PeerKey): Promise<void> {
    if (closed || !sharing()) return;
    const snapshot = await ctx.read([peer]);
    if (!sharing() || !mayReceivePresence(ctx.audience, liveEdge(snapshot, peer))) return;
    ensureTicking();
    await sendHeartbeat(peer);
  }

  return {
    start() {
      ctx.track(beatAll().then((more) => { if (more) ensureTicking(); }));
    },
    ensureTicking,
    online: () => new Set(heardFrom.keys()),
    prune,
    async received(from, device) {
      const snapshot = await ctx.read([from]);
      if (!acceptPresence(liveEdge(snapshot, from), from)) return;
      if (ctx.devices && !(await ctx.devices.active(from)).includes(device)) return;
      const wasOffline = markOnline(from, device);
      if (wasOffline) {
        publish(from, true);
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
      for (const devices of heardFrom.values()) for (const cancel of devices.values()) cancel();
      heardFrom.clear();
    },
  };
}
