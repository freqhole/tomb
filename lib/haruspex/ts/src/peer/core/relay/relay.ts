// a peer's relay loops: handing undelivered friend statements to relays, pushing held items and
// the outcome outbox to a peer that proved reachable, and announcing itself on start and after a
// long gap so relays push what waits for it. every exchange is one negotiated session.

import { base64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import type { Signature } from "../../../identity/signing.js";
import { relayItemId } from "../../../relay/id.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import { MAX_RELAY_BATCH, RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION } from "../../../relay/messages.js";
import type { RelayPolicy, RelayStore } from "../../../relay/ports.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import type { SocialOriginBinding } from "../../../social/request/origin.js";
import type { Cancel } from "../../ports.js";
import type { CoreContext, Relay } from "../context.js";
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
  let watcher: Cancel | undefined;
  let closed = false;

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
  async function push(store: RelayStore, name: string, peer: PeerKey): Promise<void> {
    const key = `${name}:${peer}`;
    if (pushing.has(key)) return;
    pushing.add(key);
    try {
      if (ctx.trace.active && store.expireIds !== undefined) {
        for (const item of await store.expireIds(ctx.clock.now())) ctx.trace.emit({ kind: "expired", item });
      } else {
        await store.expire(ctx.clock.now());
      }
      let items = await store.forTarget(peer, MAX_RELAY_BATCH);
      if (items.length === 0) return;
      const session = await openSession(ctx, peer);
      if (typeof session === "string") return;
      try {
        while (items.length > 0) {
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
          await store.remove(taken);
          if (ctx.trace.active && taken.length > 0) ctx.trace.emit({ kind: "taken", items: [...taken], peer });
          if (taken.length < items.length) return;
          items = await store.forTarget(peer, MAX_RELAY_BATCH);
        }
      } finally {
        session.close();
      }
    } finally {
      pushing.delete(key);
    }
  }

  /** dials each peer with a hello and nothing else; the other side pushes what it holds for us. */
  async function announce(): Promise<void> {
    let reached = 0;
    for (const peer of [...relays, ...(await candidates(ctx.key)).filter((peer) => !relays.includes(peer))]) {
      if (closed || (!relays.includes(peer) && reached >= MAX_RELAYS)) break;
      const session = await openSession(ctx, peer);
      if (session === "silent") silent.add(peer);
      if (typeof session === "string") continue;
      session.close();
      if (!relays.includes(peer)) reached++;
    }
  }

  function watch(): void {
    const due = ctx.clock.now() + WATCH_MS;
    watcher = ctx.clock.schedule(due as UnixMillis, () => {
      // read the clock once the advance or wake that fired this is over, so a jump announces once.
      ctx.track(Promise.resolve().then(async () => {
        if (closed) return;
        watch();
        if (ctx.clock.now() - due > LONG_GAP_MS) await announce();
      }));
    });
  }

  async function handOff(binding: SocialOriginBinding, signature: Signature): Promise<boolean> {
    const kind = friendKind(binding);
    const payload = friendPayload(binding, signature);
    const target = binding.target;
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
      if (accepted >= MAX_RELAYS || closed) break;
      const session = await openSession(ctx, relay);
      if (session === "silent") silent.add(relay);
      if (typeof session === "string") continue;
      try {
        await session.send({ type: "haruspex:relay-put", v: 1, kind, target, payload: base64url(payload) });
        const ack = await session.reply();
        if (ack?.type !== "haruspex:relay-ack") continue;
        if (ctx.trace.active) ctx.trace.emit({ kind: "handed_to_relay", item: ack.id, relay, result: ack.result });
        if (ack.result === "refused") ctx.emergent("relay_refused", `a relay refused to hold an item: ${ack.reason ?? "no reason"}`);
        else accepted++;
      } finally {
        session.close();
      }
    }
    if (accepted > 0 && binding.kind === "incoming_friend_request") held.add(binding.event.request_id);
    return accepted > 0;
  }

  return {
    features: { [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION },
    async arrived(peer) {
      await push(outbox, "outbox", peer);
      if (relays.includes(peer) || (await friends()).includes(peer)) await push(store, "held", peer);
    },
    handOff,
    held: (requestId) => held.has(requestId),
    start() {
      ctx.track(announce());
      watch();
    },
    close() {
      closed = true;
      watcher?.();
    },
  };
}
