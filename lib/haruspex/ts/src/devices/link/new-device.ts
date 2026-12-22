// the new device's side of a link: shows the offer, takes the first stream that agrees on the
// feature, compares the code, signs its acceptance of the add, then verifies the received operation
// set before storing it and importing the bundle. any later stream for the same offer is refused.

import type { Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import type { Cancel, Clock } from "../../peer/ports.js";
import type { Transport } from "../../transport/ports.js";
import type { DeviceOptions } from "../ops.js";
import { deriveDeviceSet } from "../replay/index.js";
import { acceptAddKey } from "../statement.js";
import { newDeviceState, stepNewDevice, type LinkEffect, type LinkEvent, type NewDeviceState } from "./machine.js";
import type { LinkBundle } from "./messages.js";
import type { LinkOffer } from "./offer.js";
import { runLink, type LinkRun } from "./runner.js";
import { agreesOnLink, isLinkMessage, linkFrames, linkHello, linkSender, pumpLink, type LinkSender, type LinkWire } from "./wire.js";

export interface NewDeviceOptions extends Pick<DeviceOptions, "ops" | "verify" | "limits"> {
  readonly transport: Transport;
  readonly clock: Clock;
  /** the key the offer carries; it signs the acceptance. */
  readonly signer: Signer;
  readonly offer: LinkOffer;
  /** writes the received bundle through the app's stores; called only after the operations were stored. */
  readonly importBundle: (bundle: LinkBundle) => Promise<void>;
  readonly overQuota?: (count: number) => void;
}

export type NewDeviceLink = LinkRun<NewDeviceState> & {
  confirm(ok: boolean): void;
  cancel(): void;
  /** stops listening; later streams for this offer are no longer answered. */
  stop(): void;
};

export function awaitLink(options: NewDeviceOptions): NewDeviceLink {
  const { transport, clock, signer, offer, verify = verifySignature } = options;
  const streams = new Map<string, LinkSender>();
  let counterparty: LinkSender | undefined;

  async function install(effect: Extract<LinkEffect, { kind: "install" }>): Promise<LinkEvent> {
    const { identity } = run.state();
    const unauthorized: LinkEvent = { kind: "checked", ok: false, reason: "unauthorized" };
    if (identity === undefined || effect.ops.length === 0) return unauthorized;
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

  const cancelListen: Cancel = transport.onStream((from, stream) => {
    void (async () => {
      const frames = linkFrames(stream);
      const first = (await frames.next()).value as LinkWire | undefined;
      if (first?.type !== "hello") {
        // not a link stream: a stray link message is offered to the machine, which drops it.
        if (isLinkMessage(first)) await run.dispatch({ kind: "message", from, message: first });
        stream.close();
        return;
      }
      const sender = linkSender(stream);
      streams.set(from, sender);
      await run.dispatch({ kind: "hello", from, agreed: agreesOnLink(first) });
      if (streams.get(from) !== sender) return;
      streams.delete(from);
      counterparty = sender;
      await sender.send(linkHello(signer.key, "hello-ok"));
      await pumpLink(frames, from, run.dispatch);
    })().catch(() => stream.close());
  });

  return {
    ...run,
    confirm: (ok) => void run.dispatch({ kind: "confirm", ok }),
    cancel: () => void run.dispatch({ kind: "abort", reason: "refused" }),
    stop: cancelListen,
  };
}
