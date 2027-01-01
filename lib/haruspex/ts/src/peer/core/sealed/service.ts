// the sealed service: the io half of sealed chat. it reads `devices.active(identity)` into the
// seal, trades ticket bundles over `haruspex:seal-tickets` with any device the seal holds none of,
// opens `haruspex:mls` items that arrive direct or from a relay, runs the seal's clock, and carries
// what the seal puts. every decision stays in the seal; this only moves bytes. the twin of rust's
// peer/core/sealed. remove with this directory and the `sealed` lines in core.ts, context.ts,
// inbound.ts, outbound.ts, timers.ts, devices/exchange.ts, relay/session.ts and chat/service.ts.

import { fromBase64url } from "../../../identity/foundation/base64url.js";
import type { PeerKey } from "../../../identity/index.js";
import type { FeatureMap } from "../../../protocol/features.js";
import { SEAL_TICKETS_FEATURE, SEAL_TICKETS_VERSION, type SealTicketsMessage } from "../../../seal/tickets.js";
import type { UnixMillis } from "../../../social/core/primitives.js";
import { liveEdge } from "../../../social/friend/edge.js";
import { checkTicketBundles } from "../../../social/request/tickets.js";
import type { Ciphertext, SealOutput } from "../../chat.js";
import { wireItem } from "../chat/seal.js";
import { carryAll } from "../chat/service.js";
import type { CoreContext, Sealed } from "../context.js";
import { dialDevice, targets } from "../devices/dial.js";
import { isFriend } from "../devices/directory.js";
import { decodeWire, encodeWire, hello, PULL_TIMEOUT_MS, type WireMessage } from "../relay/session.js";
import { createWireCarrier, type Greeted } from "./carrier.js";

/** whether a hello's features agree on the ticket exchange (and so on direct sealed items). */
export function agreesSealed(features: FeatureMap | undefined): boolean {
  return features?.[SEAL_TICKETS_FEATURE] === SEAL_TICKETS_VERSION;
}

export const MLS_KIND = "haruspex:mls";
const NOTHING: SealOutput = { chats: [], carry: [] };

export function isSealTickets(message: WireMessage | undefined): message is SealTicketsMessage {
  return message?.type === "haruspex:seal-tickets" || message?.type === "haruspex:seal-tickets-request";
}

/** the sealed service of a peer with chat; undefined without one. `settle` keeps what a seal call opened and carries its answers. */
export function createSealed(
  ctx: CoreContext, take: (sealed: Ciphertext) => Promise<boolean>, settle: (output: SealOutput) => Promise<void>,
): Sealed | undefined {
  const chat = ctx.options.chat;
  if (!chat) return undefined;
  const { seal } = chat;
  const now = () => ctx.clock.now();

  /** this identity or a friend: the only ones the seal learns devices and tickets of. */
  async function known(identity: PeerKey): Promise<boolean> {
    if (identity === ctx.key) return true;
    try {
      return isFriend(liveEdge(await ctx.read([identity]), identity)?.status);
    } catch {
      return false;
    }
  }

  const active = async (identity: PeerKey) => [...await targets(ctx, identity)];

  /** this device's offer for the peer device `to`: tickets issued to it alone. */
  async function offer(to: PeerKey): Promise<Uint8Array> {
    const bundles = await seal.offer?.(to, now()) ?? [];
    return encodeWire({ type: "haruspex:seal-tickets", v: SEAL_TICKETS_VERSION, bundles: bundles as Record<string, unknown>[] });
  }

  /** keeps the bundles that pass the carrier check: from `identity`, for a device it proved. */
  async function learn(identity: PeerKey, bundles: readonly unknown[]): Promise<void> {
    const devices = await active(identity);
    const checked = checkTicketBundles(bundles, identity, devices);
    if (checked.refused.length > 0) {
      ctx.emergent("seal_tickets_refused", `${checked.refused.length} ticket bundles were refused`, identity);
    }
    await settle(await seal.learn?.(identity, devices, checked.accepted, now()) ?? NOTHING);
  }

  /** dials `device` and says hello; closes itself after the pull timeout. */
  async function greet(identity: PeerKey, device: PeerKey): Promise<Greeted | undefined> {
    const stream = await dialDevice(ctx, identity, device);
    if (!stream) return;
    let waiting = false;
    const cancel = ctx.clock.schedule((ctx.clock.now() + PULL_TIMEOUT_MS) as UnixMillis, () => {
      if (waiting && stream.closeStale) stream.closeStale();
      else stream.close();
    });
    const frames = stream.frames()[Symbol.asyncIterator]();
    const close = () => {
      cancel();
      stream.close();
    };
    const next = async () => {
      waiting = true;
      const frame = await frames.next().finally(() => { waiting = false; });
      if (frame.done) return;
      try {
        return decodeWire(frame.value);
      } catch {
        return;
      }
    };
    try {
      await stream.send(encodeWire(await hello(ctx, "hello", device)));
      const reply = await next();
      if (reply?.type === "hello-ok" && agreesSealed(reply.capabilities.features)) {
        return { send: (frame) => stream.send(frame), next, close };
      }
    } catch (error) {
      close();
      throw error;
    }
    close();
  }

  /** offers this device's tickets to `device` and asks for its own. */
  async function exchange(identity: PeerKey, device: PeerKey): Promise<void> {
    const greeted = await greet(identity, device);
    if (!greeted) return;
    let reply: WireMessage | undefined;
    try {
      await greeted.send(await offer(device));
      await greeted.send(encodeWire({ type: "haruspex:seal-tickets-request", v: SEAL_TICKETS_VERSION, devices: [] }));
      reply = await greeted.next();
    } finally {
      greeted.close();
    }
    if (reply?.type === "haruspex:seal-tickets") await learn(identity, reply.bundles);
  }

  const syncing = new Map<PeerKey, { devices: readonly PeerKey[]; work: Promise<void> }>();

  async function syncOwner(owner: PeerKey): Promise<boolean> {
    while (true) {
      let devices: PeerKey[];
      try {
        devices = await active(owner);
      } catch (error) {
        ctx.emergent("sealed_sync_failed", error instanceof Error ? error.message : String(error), owner);
        return false;
      }
      const pending = syncing.get(owner);
      if (pending) {
        await pending.work;
        // a device change seen during the exchange still needs its own sync.
        if (devices.length === pending.devices.length && devices.every((device) => pending.devices.includes(device))) return true;
        continue;
      }
      const work = (async () => {
        await settle(await seal.learn?.(owner, devices, [], now()) ?? NOTHING);
        for (const device of await seal.lacking?.(devices) ?? []) {
          if (device === ctx.options.signer.key || device === ctx.options.transport.self) continue;
          // a device that does not answer is traded with on its next hello or the next tick.
          await exchange(owner, device).catch(() => undefined);
        }
      })();
      syncing.set(owner, { devices, work });
      try {
        await work;
      } finally {
        syncing.delete(owner);
      }
      return true;
    }
  }

  async function sync(identity: PeerKey): Promise<void> {
    if (!await known(identity)) return;
    for (const owner of identity === ctx.key ? [ctx.key] : [ctx.key, identity]) {
      if (!await syncOwner(owner)) return;
    }
  }

  return {
    carrier: createWireCarrier(ctx, greet),
    sync,
    startSync(identity) {
      ctx.track(sync(identity));
    },
    async tick() {
      const friends = (await ctx.read()).edges
        .filter((edge) => edge.deleted_at == null && isFriend(edge.status))
        .map((edge) => edge.peer_key as PeerKey);
      for (const identity of [ctx.key, ...friends]) await sync(identity);
      await settle(await seal.tick?.(now()) ?? NOTHING);
    },
    async receive({ kind, payload, suite, slot }) {
      const bytes = fromBase64url(payload);
      const sealed = bytes && suite !== undefined
        ? wireItem(kind, suite, ctx.options.signer.key, slot ?? null, bytes) : undefined;
      if (!sealed) {
        ctx.emergent("sealed_item_invalid", "a sealed item that does not parse was dropped");
        return true;
      }
      return take(sealed);
    },
    async send(to, contentType, body) {
      await sync(to);
      let items;
      try {
        items = await seal.seal(to, contentType, body, now());
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      await carryAll(ctx, items);
      return { ok: true };
    },
    async answer(from, device, stream, message) {
      if (!await known(from)) {
        stream.close();
        return;
      }
      if (message.type === "haruspex:seal-tickets") await learn(from, message.bundles);
      else await stream.send(await offer(device));
    },
  };
}
