import type { LinkBundle } from "../devices/link/messages.js";
import { logger } from "../log.js";
import { awaitLink, type NewDeviceLink, type NewDeviceOptions } from "../devices/link/new-device.js";
import { createOffer, encodeOffer, type LinkOffer } from "../devices/link/offer.js";
import { agreesOnLink, decodeLink } from "../devices/link/wire.js";
import type { IdentityRef } from "../devices/ops.js";
import type { PeerKey } from "../identity/index.js";
import type { Stream, Transport } from "../transport/ports.js";
import type { LinkOfferOptions } from "./core/devices/link.js";
import { createInboundBudget } from "./core/reachability/budget.js";
import { createTrace } from "./core/trace.js";

const log = logger("peer.link-host");

export interface LinkHostOptions extends Pick<NewDeviceOptions, "clock" | "signer" | "ops" | "verify" | "limits"> {
  readonly transport: Transport;
  /** writes the bundle after the verified operations have been stored for the received identity. */
  readonly importBundle: (bundle: LinkBundle, identity: IdentityRef) => Promise<void>;
  readonly random?: LinkOfferOptions["random"];
}

export interface LinkHostResult {
  readonly identity: IdentityRef;
  readonly ops: LinkHostOptions["ops"];
  readonly bundle: LinkBundle;
}

export class LinkHostError extends Error {
  constructor(readonly reason: "busy" | "stopped" | "not_completed") {
    super(`device link host: ${reason}`);
    this.name = "LinkHostError";
  }
}

/**
 * hosts link intake before this signer has an identity. for a manual handover, wait for a result,
 * call host.stop(), then createPeer for the received identity with the stored ops. never let both
 * own the transport listener at the same time.
 */
export function createLinkHost({ importBundle, random, ops, ...ports }: LinkHostOptions) {
  const { transport, clock, signer } = ports;
  if (signer.key !== transport.self) throw new Error("link host transport signer does not match");

  const budget = createInboundBudget(clock);
  const trace = createTrace(clock);
  const pending = new Set<Stream>();
  let stopped = false;
  let current: NewDeviceLink | undefined;
  let active: Stream | undefined;
  let completed: LinkHostResult | undefined;
  let completion = Promise.resolve<LinkHostResult | undefined>(undefined);

  function drop(peer: PeerKey, code: string) {
    trace.emit({ kind: "dropped", peer, code, item: null });
  }

  async function intake(from: PeerKey, stream: Stream) {
    if (stopped || !budget.allow(from)) {
      drop(from, stopped ? "link_host_stopped" : "link_host_over_budget");
      stream.close();
      return;
    }
    pending.add(stream);
    let frames: AsyncIterator<Uint8Array> | undefined;
    try {
      frames = stream.frames()[Symbol.asyncIterator]();
      const next = await frames.next();
      if (stopped) return drop(from, "link_host_stopped");
      // a link hello is bare; bound its size before decoding, as in peer intake.
      const hello = !next.done && next.value.byteLength <= 4 * 1024 ? decodeLink(next.value) : undefined;
      if (hello?.type !== "hello" || !agreesOnLink(hello)) return drop(from, "link_host_not_link_hello");
      if (active !== undefined || !current?.open()) return drop(from, "link_host_no_open_offer");
      active = stream;
      void current.accept(from, stream, hello, frames).finally(() => {
        if (active === stream) active = undefined;
      });
    } catch (_error) {
      drop(from, "link_host_stream_error");
      log.error("stream", "link host stream failed");
    } finally {
      pending.delete(stream);
      if (active !== stream) {
        stream.close();
        await frames?.return?.();
      }
    }
  }

  const unsubscribe = transport.onStream(intake);
  return {
    ports: Object.freeze(ports),
    trace: trace.subscribe,
    openOffer(options: LinkOfferOptions = {}): {
      offer: LinkOffer;
      text: string;
      link: Omit<NewDeviceLink, "accept" | "dispatch">;
    } {
      if (stopped) throw new LinkHostError("stopped");
      if (completed || active || (current && current.state().phase !== "failed")) throw new LinkHostError("busy");
      const offer = createOffer({
        ...options, key: signer.key, now: clock.now(),
        random: options.random ?? random ?? ((length) => crypto.getRandomValues(new Uint8Array(length))),
      });
      const text = encodeOffer(offer);
      let bundle: LinkBundle | undefined;
      const link = current = awaitLink({
        ...ports, ops, offer,
        async importBundle(received) {
          const { identity } = link.state();
          if (identity === undefined) throw new Error("link bundle has no identity");
          await importBundle(received, identity);
          bundle = received;
        },
      });
      completion = new Promise((resolve) => {
        const unsubscribe = link.subscribe(({ phase, identity }) => {
          if (phase !== "done" && phase !== "failed") return;
          unsubscribe();
          if (phase === "done" && identity !== undefined && bundle !== undefined) {
            const result = completed = { identity, ops, bundle };
            // flush the positive link result before the facade hands over the transport.
            resolve(link.idle().then(() => result));
          } else resolve(undefined);
        });
      });
      const { accept: _accept, dispatch: _dispatch, ...controls } = link;
      return { offer, text, link: controls };
    },
    result: () => completed,
    /** waits for the current offer, or returns undefined when none has been opened. */
    waitForResult: () => completion,
    stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      for (const stream of pending) stream.close();
      if (completed === undefined) {
        current?.cancel();
        active?.close();
      }
    },
  };
}

export type LinkHost = ReturnType<typeof createLinkHost>;
