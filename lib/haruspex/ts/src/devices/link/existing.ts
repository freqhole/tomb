// the existing device's side of a link: checks it may add the offered key, dials the new device,
// compares the code, asks the approval gate, sends the add statement, verifies the acceptance and
// hands over the operation set and the bundle. its own store changes only after the new device says ok.

import type { PeerKey } from "../../identity/index.js";
import type { Signer } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import type { Clock } from "../../peer/ports.js";
import type { Transport } from "../../transport/ports.js";
import type { DeviceOp, DeviceOptions, IdentityRef } from "../ops.js";
import { admitDeviceOps, DeviceOpsOverQuota } from "../store.js";
import { deriveDeviceSet } from "../replay/index.js";
import { createAddKey, deviceOpStatementBytes } from "../statement.js";
import { existingDeviceState, stepExistingDevice, type ExistingDeviceState, type LinkEffect, type LinkEvent } from "./machine.js";
import { LinkBundleSchema, MAX_LINK_OPS, type LinkAdd, type LinkBundle, type LinkFailure } from "./messages.js";
import type { LinkOffer } from "./offer.js";
import { runLink, type LinkRun } from "./runner.js";
import { agreesOnLink, linkFrames, linkHello, linkSender, pumpLink, type LinkSender, type LinkWire } from "./wire.js";

export interface LinkApprovalContext {
  readonly identity: IdentityRef;
  readonly newKey: PeerKey;
  readonly words: readonly string[];
}

/** where a host asks for a passkey or security key before a new device is added; false refuses. */
export interface LinkApprovalGate {
  approve(context: LinkApprovalContext): Promise<boolean>;
}

export const ALLOW_LINK_APPROVAL: LinkApprovalGate = { approve: () => Promise.resolve(true) };

export interface ExistingDeviceOptions extends Pick<DeviceOptions, "identity" | "ops" | "verify" | "limits"> {
  readonly transport: Pick<Transport, "dial">;
  readonly clock: Clock;
  /** this device's key; it signs the add statement. */
  readonly signer: Signer;
  readonly offer: LinkOffer;
  /** the profile, friend edges and settings to hand over, read when the link starts. */
  readonly bundle: () => Promise<LinkBundle>;
  readonly gate?: LinkApprovalGate;
  readonly label?: string;
  readonly overQuota?: (count: number) => void;
}

export type ExistingDeviceLink = LinkRun<ExistingDeviceState> & {
  confirm(ok: boolean): void;
  cancel(): void;
};

const failed = (reason: LinkFailure): LinkEvent => ({ kind: "checked", ok: false, reason });

export function linkNewDevice(options: ExistingDeviceOptions): ExistingDeviceLink {
  const { transport, clock, signer, identity, offer, gate = ALLOW_LINK_APPROVAL, verify = verifySignature } = options;
  let stream: LinkSender | undefined;
  let history: readonly DeviceOp[] = [];
  let bundle: LinkBundle | undefined;
  let statement: LinkAdd["statement"] | undefined;
  let added: DeviceOp | undefined;

  async function check(): Promise<LinkEvent> {
    history = await options.ops.list(identity);
    if (history.length === 0) return failed("unauthorized");
    const set = await deriveDeviceSet(identity, history, verify);
    const self = set.devices.find((device) => device.key === signer.key);
    if (set.retired || set.identity !== identity || self?.status !== "active") return failed("unauthorized");
    if (set.devices.some((device) => device.key === offer.key)) return failed("refused");
    const parsed = LinkBundleSchema.safeParse(await options.bundle());
    if (!parsed.success || history.length >= MAX_LINK_OPS) return failed("too_large");
    bundle = parsed.data;
    statement = {
      identity, kind: "add_key", key: offer.key, by: signer.key, deps: [...set.heads].sort(), at: clock.now(),
      ...(options.label === undefined ? {} : { label: options.label }),
    };
    return { kind: "checked", ok: true };
  }

  async function dial(): Promise<LinkEvent> {
    const dialed = await transport.dial(offer.key);
    if (!dialed.ok) return { kind: "unreachable" };
    stream = linkSender(dialed.stream);
    const frames = linkFrames(dialed.stream);
    await stream.send(linkHello(signer.key, "hello"));
    const answer = (await frames.next()).value as LinkWire | undefined;
    if (answer?.type !== "hello-ok") return { kind: "unreachable" };
    if (agreesOnLink(answer)) void pumpLink(frames, offer.key, run.dispatch);
    return { kind: "connected", agreed: agreesOnLink(answer) };
  }

  async function accept(effect: Extract<LinkEffect, { kind: "verify_acceptance" }>): Promise<LinkEvent> {
    if (!await verify(offer.key, deviceOpStatementBytes(statement!), effect.accepted)) return failed("bad_offer");
    const { deps, at, label } = statement!;
    added = await createAddKey(identity, signer, { key: offer.key, accepted: effect.accepted }, deps, at, label);
    history = await options.ops.list(identity);
    const admission = await admitDeviceOps(identity, history, [added], options.limits, verify);
    if (!admission.accepted.length) {
      if (admission.refused.length) options.overQuota?.(admission.refused.length);
      return failed(admission.refused.length ? "too_large" : "bad_offer");
    }
    const set = await deriveDeviceSet(identity, [...history, added], verify);
    const linked = set.devices.find((device) => device.key === offer.key);
    return linked?.status === "active" && set.devices.some(({ key, status }) => key === signer.key && status === "active")
      ? { kind: "checked", ok: true } : failed("bad_offer");
  }

  const send = (message: LinkWire) => stream!.send(message);

  const run: LinkRun<ExistingDeviceState> = runLink(existingDeviceState(offer, identity, signer.key), stepExistingDevice, clock, (effect) => {
    switch (effect.kind) {
      case "send": return send(effect.message);
      case "check": return check();
      case "dial": return dial();
      case "ask_gate":
        return gate.approve({ identity, newKey: offer.key, words: run.words() ?? [] })
          .then((allowed) => ({ kind: "gate", allowed }), () => ({ kind: "gate", allowed: false }));
      case "send_add":
        return send({ type: "haruspex:link-add", v: 1, nonce: offer.nonce, statement: statement! });
      case "verify_acceptance": return accept(effect);
      case "send_done":
        return send({ type: "haruspex:link-done", v: 1, nonce: offer.nonce, ops: [...history, added!], bundle: bundle! });
      case "commit": return options.ops.add(identity, [added!], options.limits, verify).then(({ refused, invalid }) => {
        if (refused.length) {
          options.overQuota?.(refused.length);
          throw new DeviceOpsOverQuota(refused);
        }
        if (invalid.length) throw new Error("invalid linked device operation");
      });
      case "close": return stream?.close();
    }
  });
  void run.dispatch({ kind: "start" });
  return {
    ...run,
    confirm: (ok) => void run.dispatch({ kind: "confirm", ok }),
    cancel: () => void run.dispatch({ kind: "abort", reason: "refused" }),
  };
}
