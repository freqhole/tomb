// the new device's side of a link: shows the offer, takes the first stream the caller's intake hands
// over that agrees on the feature, compares the code, signs its acceptance of the add, then verifies
// the received operation set before storing it and importing the bundle. any later stream for the
// same offer is refused.

import type { Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import type { PeerKey } from "../../identity/index.js";
import type { Clock } from "../../peer/ports.js";
import type { Stream } from "../../transport/ports.js";
import type { DeviceOptions, IdentityRef } from "../ops.js";
import { deriveDeviceSet } from "../replay/index.js";
import { acceptAddKey } from "../statement.js";
import { newDeviceState, stepNewDevice, type LinkEffect, type LinkEvent, type NewDeviceState } from "./machine.js";
import type { LinkBundle } from "./messages.js";
import type { LinkOffer } from "./offer.js";
import { runLink, type LinkRun } from "./runner.js";
import { agreesOnLink, decodeLink, linkHello, linkSender, pumpLink, type LinkSender, type LinkWire } from "./wire.js";

export interface NewDeviceOptions extends Pick<DeviceOptions, "ops" | "verify" | "limits"> {
  readonly clock: Clock;
  /** the key the offer carries; it signs the acceptance. */
  readonly signer: Signer;
  readonly offer: LinkOffer;
  /** the identity this device was set up to join; a link for another one fails unauthorized. */
  readonly identity?: IdentityRef;
  /** writes the received bundle through the app's stores; called only after the operations were stored. */
  readonly importBundle: (bundle: LinkBundle) => Promise<void>;
  readonly overQuota?: (count: number) => void;
}

export type NewDeviceLink = LinkRun<NewDeviceState> & {
  confirm(ok: boolean): void;
  cancel(): void;
  /** true while the offer waits for its first stream: the only time a link hello is worth handing over. */
  open(): boolean;
  /**
   * takes a stream whose first frame, already read by the caller's intake, was a hello; the caller
   * owns the transport listener, so this never reads a stream it was not given.
   */
  accept(from: PeerKey, stream: Stream, hello: LinkWire, frames: AsyncIterator<Uint8Array>): Promise<void>;
};

async function* decoded(frames: AsyncIterator<Uint8Array>): AsyncGenerator<LinkWire | undefined> {
  for (let next = await frames.next(); !next.done; next = await frames.next()) yield decodeLink(next.value);
}

export function awaitLink(options: NewDeviceOptions): NewDeviceLink {
  const { clock, signer, offer, verify = verifySignature } = options;
  const streams = new Map<string, LinkSender>();
  let counterparty: LinkSender | undefined;

  async function install(effect: Extract<LinkEffect, { kind: "install" }>): Promise<LinkEvent> {
    const { identity } = run.state();
    const unauthorized: LinkEvent = { kind: "checked", ok: false, reason: "unauthorized" };
    if (identity === undefined || effect.ops.length === 0) return unauthorized;
    if (options.identity !== undefined && identity !== options.identity) return unauthorized;
    const set = await deriveDeviceSet(identity, effect.ops, verify);
    const self = set.devices.find((device) => device.key === offer.key);
    if (set.identity !== identity || self?.status !== "active") return unauthorized;
    const rejected = new Set(set.rejected.map(({ id }) => id));
    const admission = await options.ops.add(identity, effect.ops.filter((op) => !rejected.has(op.id)), options.limits, verify);
    if (admission.refused.length) options.overQuota?.(admission.refused.length);
    if (admission.refused.length || admission.invalid.length) return unauthorized;
    await options.importBundle(effect.bundle);
    return { kind: "checked", ok: true };
  }

  async function sign(effect: Extract<LinkEffect, { kind: "sign_acceptance" }>): Promise<LinkEvent> {
    const { identity, by, deps, at, label } = effect.statement;
    return { kind: "signed", accepted: await acceptAddKey(identity, by, signer, deps, at, label) };
  }

  async function refuse(to: string, message: LinkWire | undefined): Promise<void> {
    const stream = streams.get(to);
    streams.delete(to);
    if (stream === undefined) return;
    if (message !== undefined) {
      void stream.send(linkHello(signer.key, "hello-ok"));
      void stream.send(message);
    }
    await stream.close();
  }

  const run: LinkRun<NewDeviceState> = runLink(newDeviceState(offer), stepNewDevice, clock, (effect) => {
    switch (effect.kind) {
      case "send": return counterparty?.send(effect.message);
      case "refuse":
        return refuse(effect.to, { type: "haruspex:link-result", v: 1, nonce: offer.nonce, ok: false, reason: effect.reason });
      case "turn_away": return refuse(effect.to, undefined);
      case "sign_acceptance": return sign(effect);
      case "install": return install(effect);
      case "close": return counterparty?.close();
    }
  });

  async function accept(from: PeerKey, stream: Stream, hello: LinkWire, frames: AsyncIterator<Uint8Array>) {
    const sender = linkSender(stream);
    streams.set(from, sender);
    await run.dispatch({ kind: "hello", from, agreed: agreesOnLink(hello) });
    if (streams.get(from) !== sender) return;
    streams.delete(from);
    counterparty = sender;
    await sender.send(linkHello(signer.key, "hello-ok"));
    await pumpLink(decoded(frames), from, run.dispatch);
  }

  return {
    ...run,
    confirm: (ok) => void run.dispatch({ kind: "confirm", ok }),
    cancel: () => void run.dispatch({ kind: "abort", reason: "refused" }),
    open: () => run.state().phase === "showing_offer" && clock.now() < offer.expiresAt &&
      streams.size === 0 && counterparty === undefined,
    accept: (from, stream, hello, frames) => accept(from, stream, hello, frames).catch(() => stream.close()),
  };
}
