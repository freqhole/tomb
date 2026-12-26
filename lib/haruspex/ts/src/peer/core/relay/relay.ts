// a peer's relay loops: handing undelivered friend statements to relays, pushing held items and
// the outcome outbox to a peer that proved reachable, and announcing itself on start and after a
// long gap so relays push what waits for it. every exchange is one negotiated session.

import { base64url, fromBase64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import { parseRelayTarget, relayItemId } from "../../../relay/id.js";
import { createMemoryRelayStore } from "../../../relay/memory.js";
import {
  MAX_RELAY_BATCH, MAX_RELAY_PAYLOAD_BYTES, RELAY_ITEMS_FEATURE, RELAY_ITEMS_VERSION, type RelayAck, type RelayPut,
} from "../../../relay/messages.js";
import type { RelayPolicy, RelayStore, RelayTarget } from "../../../relay/ports.js";
import type { RecordLimits } from "../../../record/extra.js";
import { relayKind } from "../../../seal/kinds.js";
import { RecordIdSchema, type UnixMillis } from "../../../social/core/primitives.js";
import type { SocialTransaction } from "../../../social/core/contracts.js";
import { liveEdge } from "../../../social/friend/edge.js";
import type { SocialOriginBinding } from "../../../social/request/origin.js";
import type { OutboxItem } from "../../outbox.js";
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
export const RELAY_OUTBOX = "relay-item";
const PREPARED = "relay_prepared";
/** a prepared payload is up to 1 MiB, so its record is larger than the default. */
const PREPARED_LIMITS: RecordLimits = { maxBytes: 2 * 1024 * 1024, maxDepth: 8 };

/** contract 2.6: an item ready to hand over, the payload already sealed for its target. */
export interface PreparedItem {
  readonly kind: string;
  readonly suite: string;
  readonly target: RelayTarget;
  readonly slot?: string;
  /** a kind whose row has no default ttl (the friend kinds) sends none: its deadline is signed. */
  readonly ttlMs: number;
  readonly app?: string;
  readonly payload: Uint8Array;
  readonly proof?: RelayPut["proof"];
}

/** the put for a relay that agreed on `version`, or undefined when version 1 cannot carry it. */
export function preparedPut(item: PreparedItem, version: number): RelayPut | undefined {
  const row = relayKind(item.kind);
  const signed = row !== undefined && row.caps.defaultTtlMs === undefined;
  if (version < 2 && (item.suite !== "none" || !signed || item.slot !== undefined || item.app !== undefined ||
      item.proof !== undefined)) return undefined;
  const base = { type: "haruspex:relay-put", kind: item.kind, target: item.target, payload: base64url(item.payload) } as const;
  if (version < 2) return { ...base, v: 1 };
  return {
    ...base, v: 2, suite: item.suite, ...(!signed && { ttl_ms: item.ttlMs }),
    ...(item.slot !== undefined && { slot: item.slot }), ...(item.app !== undefined && { app: item.app }),
    ...(item.proof !== undefined && { proof: item.proof }),
  };
}

/** a refusal that will not change for this kind while the relay runs: never ask it again. */
const unusable = (reason: RelayAck["reason"]) =>
  reason === "kind_not_allowed" || reason === "suite_not_allowed" || reason === "too_large" || reason === "app_not_allowed";

interface Prepared {
  readonly kind: string;
  readonly suite: string;
  readonly target: string;
  readonly slot?: string;
  readonly ttlMs: number;
  readonly app?: string;
  readonly payload: string;
  readonly proof?: RelayPut["proof"];
}

function readPrepared(value: unknown): PreparedItem | undefined {
  if (typeof value !== "object" || value === null || !("payload" in value)) return undefined;
  const stored = value as Prepared;
  const target = parseRelayTarget(stored.target);
  const payload = fromBase64url(stored.payload);
  if (target === undefined || payload === undefined) return undefined;
  return { ...stored, target, payload };
}

async function writePrepared(
  tx: SocialTransaction, id: string, value: Prepared | Record<string, never>, now: number, deleted: boolean,
): Promise<void> {
  const key = RecordIdSchema.parse(id);
  const before = await tx.loadOpaque(PREPARED, key, PREPARED_LIMITS);
  await tx.compareExchangeOpaque(PREPARED, key, before?.revision ?? null, {
    recordKind: PREPARED, id: key, revision: (before?.revision ?? -1) + 1, updatedAt: now,
    deletedAt: deleted ? now : null, version: 1, value: JSON.parse(JSON.stringify(value)),
  }, PREPARED_LIMITS);
}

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
  handOffItem: async () => 0,
  enqueue: async () => ({ ok: false, reason: "invalid", detail: "relay-items is off" }),
  start: () => undefined,
  close: () => undefined,
};

export function createRelay(ctx: CoreContext): Relay {
  if (ctx.options.relay === undefined) return INERT;
  const { store, outbox = createMemoryRelayStore() } = ctx.options.relay;
  const silent = new Set<PeerKey>();
  /** (relay, kind) pairs a relay refused for good; asked again after a restart. */
  const refused = new Set<string>();
  const pushing = new Set<string>();
  const pulls = new Set<() => void>();
  let watcher: Cancel | undefined;
  let closed = false;
  let refreshing: Promise<void> | undefined;
  const visible = () => !closed && ctx.reachability !== "nobody";
  const relays = () => ctx.configuredRelays.filter(({ policy }) => policy === "use").map(({ key }) => key);
  const switchedOff = (peer: PeerKey) => ctx.configuredRelays.some(({ key, policy }) => key === peer && policy === "off");

  async function friends(): Promise<PeerKey[]> {
    const snapshot = await ctx.read();
    return snapshot.edges
      .filter((edge) => edge.deleted_at == null && (edge.status === "accepted" || edge.status === "allowed"))
      .flatMap((edge) => edge.peer_key === null ? [] : [edge.peer_key]);
  }

  async function candidates(except: PeerKey): Promise<PeerKey[]> {
    const knownFriends = await friends();
    return [...new Set([...relays(), ...knownFriends])]
      .filter((peer) => peer !== except && peer !== ctx.key && !silent.has(peer) && !switchedOff(peer));
  }

  /** gives `peer` what `store` holds for it, a batch at a time, until it stops taking. */
  async function push(
    store: RelayStore, name: string, peer: PeerKey, offered?: RelayExchange, device?: PeerKey, target = peer,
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
      let items = await store.forTarget(target, MAX_RELAY_BATCH);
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
            items: items.map(({ id, kind, payload, suite, slot }) => ({
              id, kind, payload: base64url(payload), ...(suite !== "none" && { suite }),
              ...(slot !== undefined && { slot }),
            })),
          });
          if (ctx.trace.active) {
            ctx.trace.emit({ kind: "delivered", items: items.map(({ id }) => id), peer, direction: "out" });
          }
          const reply = await session.reply();
          const taken = reply?.type === "haruspex:relay-taken"
            ? items.filter((item) => reply.ids.includes(item.id)).map((item) => item.id)
            : [];
          if (taken.length > 0) {
            await store.remove(target, taken);
            if (ctx.trace.active) ctx.trace.emit({ kind: "taken", items: [...taken], peer });
          }
          if (taken.length < items.length) return false;
          items = await store.forTarget(target, MAX_RELAY_BATCH);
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
    const configured = relays();
    if (!visible()) {
      for (const peer of configured) {
        if (closed || visible()) return;
        if (peer === ctx.key) continue;
        const status = liveEdge(await ctx.readSender(peer), peer)?.status;
        if (!closed && !visible() && status !== "blocked" && !switchedOff(peer)) await pull(peer);
      }
      return;
    }
    let reached = 0;
    for (const peer of [...configured, ...(await candidates(ctx.key)).filter((peer) => !configured.includes(peer))]) {
      if (!visible() || (!configured.includes(peer) && reached >= MAX_RELAYS)) break;
      if (switchedOff(peer)) continue;
      const session = await openSession(ctx, peer);
      if (session === "silent") silent.add(peer);
      if (typeof session === "string") continue;
      session.close();
      if (!configured.includes(peer)) reached++;
    }
  }

  function refresh(): Promise<void> {
    void retry();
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
        await ctx.sealed?.tick();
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
    const now = ctx.clock.now();
    const deadline = binding.kind === "incoming_friend_request" ? binding.event.expires_at : binding.event.request_deadline;
    if (binding.kind === "friend_request_outcome") {
      await outbox.put({
        id: relayItemId(kind, payload),
        kind,
        target,
        from: ctx.key,
        payload,
        expiresAt: (binding.event.request_deadline ?? Number.MAX_SAFE_INTEGER) as UnixMillis,
        handedBy: ctx.key,
        receivedAt: now,
        suite: "none",
      }, OUTBOX_POLICY);
    }
    return await handOffItem({
      kind, suite: "none", target, ttlMs: deadline == null ? 0 : Math.max(0, deadline - now), payload,
    }) > 0;
  }

  /** hands `item` to up to MAX_RELAYS relays; returns how many stored it (or held it already). */
  async function handOffItem(item: PreparedItem): Promise<number> {
    if (!visible()) return 0;
    const id = relayItemId(item.kind, item.payload);
    let accepted = 0;
    for (const relay of await candidates(item.target.startsWith("locator:") ? ctx.key : item.target as PeerKey)) {
      if (accepted >= MAX_RELAYS || !visible()) break;
      if (refused.has(`${relay} ${item.kind}`)) continue;
      let anyAccepted = false;
      for (const device of await targets(ctx, relay)) {
        if (!visible() || switchedOff(relay)) break;
        try {
          const session = await openSession(ctx, relay, { device });
          if (session === "silent" && !ctx.devices) silent.add(relay);
          if (typeof session === "string") continue;
          try {
            const put = preparedPut(item, session.version);
            if (!visible() || switchedOff(relay) || put === undefined) break;
            await session.send(put);
            const ack = await session.reply();
            if (ack?.type !== "haruspex:relay-ack" || ack.id !== id) continue;
            if (ctx.trace.active) ctx.trace.emit({ kind: "handed_to_relay", item: ack.id, relay, result: ack.result });
            if (ack.result !== "refused") {
              anyAccepted = true;
              continue;
            }
            if (unusable(ack.reason)) refused.add(`${relay} ${item.kind}`);
            ctx.emergent("relay_refused", `a relay refused to hold an item: ${ack.reason ?? "no reason"}`);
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
    return accepted;
  }

  /** keeps `item` in the relay outbox until one relay acks it or its ttl ends; tries at once. */
  function enqueue(item: PreparedItem) {
    const id = relayItemId(item.kind, item.payload);
    const now = ctx.clock.now();
    const { payload, target, ...rest } = item;
    // assumption (CHAT): a locator names no peer, so its outbox row is filed under this peer.
    return ctx.outbox.enqueue({
      id, kind: RELAY_OUTBOX, target: target.startsWith("locator:") ? ctx.key : target as PeerKey,
      payloadRef: id, expiresAt: now + item.ttlMs,
    }, (tx) => writePrepared(tx, id, { ...rest, target, payload: base64url(payload) }, now, false));
  }

  const forget = (tx: SocialTransaction, item: OutboxItem) => writePrepared(tx, item.payloadRef, {}, ctx.clock.now(), true);
  const retry = () => ctx.track(ctx.outbox.reachable(undefined, RELAY_OUTBOX));
  ctx.outbox.register(RELAY_OUTBOX, {
    async send(entry) {
      const tx = await ctx.store.begin();
      let row;
      try {
        row = await tx.loadOpaque(PREPARED, RecordIdSchema.parse(entry.payloadRef), PREPARED_LIMITS);
      } finally {
        await tx.rollback();
      }
      const item = row === null || row.deletedAt !== null ? undefined : readPrepared(row.value);
      if (item === undefined) return { status: "cancelled" };
      if (await handOffItem(item) === 0) return { status: "retry", reason: "no relay held the item" };
      const done = await ctx.store.begin();
      try {
        await forget(done, entry);
        await done.commit();
      } catch (error) {
        await done.rollback().catch(() => undefined);
        throw error;
      }
      return { status: "accepted" };
    },
    cancel: forget,
  });

  return {
    features: { [RELAY_ITEMS_FEATURE]: RELAY_ITEMS_VERSION },
    arrived(peer, device) {
      void retry();
      return deliver(peer, undefined, device);
    },
    servePull(peer, device, session) {
      return deliver(peer, session, device);
    },
    refresh,
    handOff,
    handOffItem,
    enqueue,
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
    if (visible() && (relays().includes(peer) || (await friends()).includes(peer))) {
      const sender = device === undefined || device === peer ? undefined : await ctx.devices?.resolve(device);
      const targets = device !== undefined && device !== peer && sender?.kind === "friend" && sender.identity === peer
        ? [peer, device] : [peer];
      for (const target of targets) {
        if (!await push(store, "held", peer, session, device, target)) return;
      }
    }
  }
}
