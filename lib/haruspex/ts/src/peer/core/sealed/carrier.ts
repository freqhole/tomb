// the carrier a peer's sealed items leave by when the host gives none: straight to the device when
// it answers and agrees on the ticket exchange, else handed to the peer's relays (plan 2.8).

import { fromBase64url } from "../../../identity/foundation/base64url.js";
import { logger } from "../../../log.js";
import type { PeerKey } from "../../../identity/index.js";
import { relayKind } from "../../../seal/kinds.js";
import type { HeldItem } from "../../../seal/wasm/index.js";
import type { CiphertextCarrier } from "../../chat.js";
import { unframe } from "../chat/seal.js";
import type { CoreContext } from "../context.js";
import { encodeWire, type WireMessage } from "../relay/session.js";

/** a dialed stream past hello, both sides agreeing on the ticket exchange. */
export interface Greeted {
  send(frame: Uint8Array): Promise<void>;
  next(): Promise<WireMessage | undefined>;
  close(): void;
}

type Greet = (identity: PeerKey, device: PeerKey) => Promise<Greeted | undefined>;
const log = logger("peer.chat.carrier");

/**
 * hands the item to the device itself; true once the device answered for it (an item it keeps to
 * open later, after a commit it has not seen, is still the device's).
 */
async function direct(greet: Greet, identity: PeerKey, device: PeerKey, item: HeldItem): Promise<boolean> {
  const greeted = await greet(identity, device);
  if (!greeted) return false;
  try {
    await greeted.send(encodeWire({
      type: "haruspex:relay-items", v: 1,
      items: [{ id: item.id, kind: item.kind, payload: item.payload, suite: item.suite, ...(item.slot !== null && { slot: item.slot }) }],
    }));
    const reply = await greeted.next();
    return reply?.type === "haruspex:relay-taken" && reply.ids.includes(item.id);
  } finally {
    greeted.close();
  }
}

export function createWireCarrier(ctx: CoreContext, greet: Greet): CiphertextCarrier {
  return {
    async deliver(envelope) {
      log.debug("start", "delivering sealed item");
      const item = unframe(envelope.sealed, 0);
      if (!item) {
        log.warn("frame-invalid", "sealed item refused", { reason: "malformed" });
        return { ok: false, reason: "a malformed sealed item" };
      }
      const device = envelope.device as PeerKey;
      // a device that does not answer is the relays' to reach.
      if (await direct(greet, envelope.to, device, item).catch(() => {
        log.warn("direct-failed", "direct delivery failed", { reason: "failed" });
        return false;
      })) return { ok: true, receipt: "delivered" };
      log.debug("relay-stage", "trying relay delivery");
      const payload = fromBase64url(item.payload);
      if (!payload) {
        log.warn("payload-invalid", "sealed item refused", { reason: "malformed" });
        return { ok: false, reason: "a malformed sealed item" };
      }
      const held = await ctx.relay.handOffItem({
        kind: item.kind, suite: item.suite, target: device, ...(item.slot !== null && { slot: item.slot }),
        ttlMs: relayKind(item.kind)?.caps.defaultTtlMs ?? 0, payload,
      }).catch(() => {
        log.warn("relay-failed", "relay delivery failed", { reason: "failed" });
        return [];
      });
      if (!held.length) log.warn("delivery-refused", "sealed item not accepted", { reason: "unavailable" });
      return held.length ? { ok: true, receipt: "held", heldBy: held } : { ok: false, reason: "no device or relay took the item" };
    },
  };
}
