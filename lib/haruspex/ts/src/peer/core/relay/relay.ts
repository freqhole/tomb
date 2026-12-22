// a peer's relay loops: handing undelivered friend statements to relays, pushing held items and
// the outcome outbox to a peer that proved reachable, and announcing itself on start and after a
// long gap so relays push what waits for it. every exchange is one negotiated session.

import { base64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import { relayItemId } from "../../../relay/id.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import { MAX_RELAY_BATCH, MAX_RELAY_PAYLOAD_BYTES, RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION } from "../../../relay/messages.js";
import type { RelayPolicy, RelayStore } from "../../../relay/ports.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { SocialOriginBinding } from "../../../social/request/origin.js";
import type { Cancel } from "../../ports.js";
import type { CoreContext, Relay, RelayExchange } from "../context.js";
import { targets } from "../devices/dial.js";
import { receiveRelayItems } from "../inbound.js";
import type { FriendProof } from "../proof.js";
import { friendKind, friendPayload } from "./payload.js";
import { openSession } from "./session.js";

/** how many relays hold one item, and how many friends an announce reaches. */
const MAX_RELAYS = 3;
const WATCH_MS = 60_000;
/** a watch tick this late means the clock jumped or the device slept: announce again. */
const LONG_GAP_MS = 10 * 60_000;

// the outbox only holds this peer's own outcomes, so nothing caps it but their deadlines.
const OUTBOX_POLICY: RelayPolicy = {
  holdFor: "friends",
  maxItems: Number.POSITIVE_INFINITY,
  maxPerPeer: Number.POSITIVE_INFINITY,
  maxPerTarget: Number.POSITIVE_INFINITY,
  maxPayloadBytes: Number.POSITIVE_INFINITY,
  maxTtlMs: Number.POSITIVE_INFINITY,
};

const INERT: Relay = {
  features: {},
  arrived: async () => undefined,
  servePull: async () => undefined,
  refresh: async () => undefined,
  handOff: async () => false,
  held: () => false,
  start: () => undefined,
  close: () => undefined,
};

export function createRelay(ctx: CoreContext): Relay {
  if (ctx.options.relay === undefined) return INERT;
  const { store, relays = [], outbox = createMemoryRelayStore() } = ctx.options.relay;
  const silent = new Set<PeerKey>();
  const held = new Set<string>();
  const pushing = new Set<string>();
  const pulls = new Set<() => void>();
  let watcher: Cancel | undefined;
  let closed = false;
  let refreshing: Promise<void> | undefined;
  const visible = () => !closed && ctx.reachability !== "nobody";

  async function friends(): Promise<PeerKey[]> {
    const snapshot = await ctx.read();
    return snapshot.edges
      .filter((edge) => edge.deleted_at == null && (edge.status === "accepted" || edge.status === "allowed"))
      .flatMap((edge) => edge.peer_key === null ? [] : [edge.peer_key]);
  }

  async function candidates(except: PeerKey): Promise<PeerKey[]> {
    return [...new Set([...relays, ...await friends()])]
      .filter((peer) => peer !== except && peer !== ctx.key && !silent.has(peer));
  }

  /** gives `peer` what `store` holds for it, a batch at a time, until it stops taking. */
  async function push(
    store: RelayStore, name: string, peer: PeerKey, offered?: RelayExchange, device?: PeerKey,
  ): Promise<boolean> {
    const key = `${name}:${peer}`;
    if (!visible() || pushing.has(key)) return false;
    pushing.add(key);
    try {
      if (ctx.trace.active && store.expireIds !== undefined) {
        for (const item of await store.expireIds(ctx.clock.now())) ctx.trace.emit({ kind: "expired", item });
      } else {
        await store.expire(ctx.clock.now());
      }
      let items = await store.forTarget(peer, MAX_RELAY_BATCH);
      if (items.length === 0) return true;
      if (!visible()) return false;
      const opened = offered === undefined ? await openSession(ctx, peer, { device }) : undefined;
      if (typeof opened === "string") return false;
      const session = offered ?? opened;
      if (session === undefined) return false;
      try {
        while (items.length > 0 && visible()) {
          await session.send({
            type: "haruspex:relay-items",
            v: 1,
            items: items.map(({ id, kind, payload }) => ({ id, kind, payload: base64url(payload) })),
          });
          if (ctx.trace.active) {
            ctx.trace.emit({ kind: "delivered", items: items.map(({ id }) => id), peer, direction: "out" });
          }
          const reply = await session.reply();
          const taken = reply?.type === "haruspex:relay-taken"
            ? items.filter((item) => reply.ids.includes(item.id)).map((item) => item.id)
            : [];
          if (taken.length > 0) {
            await store.remove(taken);
            if (ctx.trace.active) ctx.trace.emit({ kind: "taken", items: [...taken], peer });
          }
          if (taken.length < items.length) return false;
          items = await store.forTarget(peer, MAX_RELAY_BATCH);
        }
      } finally {
        opened?.close();
      }
      return visible();
    } finally {
      pushing.delete(key);
    }
  }

  async function pull(peer: PeerKey): Promise<void> {
    const session = await openSession(ctx, peer, { pulls });
    if (typeof session === "string") return;
    try {
      for (let message = await session.reply(); message !== undefined && !closed; message = await session.reply()) {
        if (message.type === "haruspex:relay-put") {
          ctx.emergent("relay_unexpected_put", "a relay-put on a pull stream was dropped");
          return;
        }
        if (message.type !== "haruspex:relay-items") return;
        const ids = await receiveRelayItems(ctx, peer, message, true);
        if (!ids.length) return;
        await session.send({ type: "haruspex:relay-taken", v: 1, ids });
      }
    } finally {
      session.close();
    }
  }

  async function discover(): Promise<void> {
    if (!visible()) {
      for (const peer of new Set(relays)) {
        if (closed || visible()) return;
        if (peer === ctx.key) continue;
        const status = liveEdge(await ctx.readSender(peer), peer)?.status;
        if (!closed && !visible() && status !== "blocked") await pull(peer);
      }
      return;
    }
    let reached = 0;
    for (const peer of [...relays, ...(await candidates(ctx.key)).filter((peer) => !relays.includes(peer))]) {
      if (!visible() || (!relays.includes(peer) && reached >= MAX_RELAYS)) break;
      const session = await openSession(ctx, peer);
      if (session === "silent") silent.add(peer);
      if (typeof session === "string") continue;
      session.close();
      if (!relays.includes(peer)) reached++;
    }
  }

  function refresh(): Promise<void> {
    return refreshing ??= discover().finally(() => { refreshing = undefined; });
  }

  function watch(): void {
    const due = ctx.clock.now() + WATCH_MS;
    watcher = ctx.clock.schedule(due as UnixMillis, () => {
      // read the clock once the advance or wake that fired this is over, so a jump announces once.
      ctx.track(Promise.resolve().then(async () => {
        if (closed) return;
        watch();
        if (ctx.clock.now() - due > LONG_GAP_MS) await refresh();
      }));
    });
  }

  async function handOff(binding: SocialOriginBinding, { signature, authority }: FriendProof): Promise<boolean> {
    if (!visible()) return false;
    const kind = friendKind(binding);
    const payload = friendPayload(binding, signature, authority);
    const target = binding.target;
    if (payload.length > MAX_RELAY_PAYLOAD_BYTES) {
      ctx.emergent("relay_payload_too_large", "the signed friend statement exceeds the relay payload limit", target);
      return false;
    }
    if (binding.kind === "friend_request_outcome") {
      const now = ctx.clock.now();
      await outbox.put({
        id: relayItemId(kind, payload),
        kind,
        target,
        from: ctx.key,
        payload,
        expiresAt: (binding.event.request_deadline ?? Number.MAX_SAFE_INTEGER) as UnixMillis,
        handedBy: ctx.key,
        receivedAt: now,
      }, OUTBOX_POLICY);
    }
    let accepted = 0;
    for (const relay of await candidates(target)) {
      if (accepted >= MAX_RELAYS || !visible()) break;
      let anyAccepted = false;
      for (const device of await targets(ctx, relay)) {
        if (!visible()) break;
        try {
          const session = await openSession(ctx, relay, { device });
          if (session === "silent" && !ctx.devices) silent.add(relay);
          if (typeof session === "string") continue;
          try {
            if (!visible()) break;
            await session.send({ type: "haruspex:relay-put", v: 1, kind, target, payload: base64url(payload) });
            const ack = await session.reply();
            if (ack?.type !== "haruspex:relay-ack") continue;
            if (ctx.trace.active) ctx.trace.emit({ kind: "handed_to_relay", item: ack.id, relay, result: ack.result });
            if (ack.result === "refused") ctx.emergent("relay_refused", `a relay refused to hold an item: ${ack.reason ?? "no reason"}`);
            else anyAccepted = true;
          } finally {
            session.close();
          }
        } catch (error) {
          if (!ctx.devices) throw error;
          ctx.emergent("relay_device_failed", error instanceof Error ? error.message : String(error), relay);
        }
      }
      if (anyAccepted) accepted++;
    }
    if (accepted > 0 && binding.kind === "incoming_friend_request") held.add(binding.event.request_id);
    return accepted > 0;
  }

  return {
    features: { [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION },
    arrived: (peer, device) => deliver(peer, undefined, device),
    servePull: deliver,
    refresh,
    handOff,
    held: (requestId) => held.has(requestId),
    start() {
      ctx.track(refresh());
      watch();
    },
    close() {
      closed = true;
      watcher?.();
      for (const cancel of pulls) cancel();
    },
  };

  async function deliver(peer: PeerKey, session?: RelayExchange, device?: PeerKey): Promise<void> {
    const complete = await push(outbox, "outbox", peer, session, device);
    if (session !== undefined && !complete) return;
    if (visible() && (relays.includes(peer) || (await friends()).includes(peer))) {
      await push(store, "held", peer, session, device);
    }
  }
}
