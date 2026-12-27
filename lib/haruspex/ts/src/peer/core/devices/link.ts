// the core's side of the device link ceremony: at most one open offer or one active link per device.
// the core owns stream intake, so a link hello reaches the new-device side only through `intake`.

import { exportLinkBundle, importLinkBundle, type LinkBundleImport } from "../../../devices/link/bundle.js";
import { linkNewDevice, type ExistingDeviceLink, type LinkApprovalGate } from "../../../devices/link/existing.js";
import { awaitLink, type NewDeviceLink } from "../../../devices/link/new-device.js";
import { createOffer, encodeOffer, parseOffer, type LinkOffer } from "../../../devices/link/offer.js";
import type { LinkWire } from "../../../devices/link/wire.js";
import type { PeerKey } from "../../../identity/index.js";
import type { Stream } from "../../../transport/ports.js";
import type { CoreContext } from "../context.js";
import { scopeFor } from "../ids.js";
import { createInboundBudget } from "../reachability/budget.js";
import { readOwnProfile } from "../profile/index.js";

export type PeerLinkErrorReason = "busy" | "bad_offer" | "expired" | "not_configured";

/** a link the core would not start: one is already open or active, or the offer text is unusable. */
export class PeerLinkError extends Error {
  constructor(readonly reason: PeerLinkErrorReason) {
    super(`device link refused: ${reason}`);
    this.name = "PeerLinkError";
  }
}

export interface LinkOfferOptions {
  readonly ttlMs?: number;
  /** how the existing device can reach this one, carried in the offer. */
  readonly dial?: readonly string[];
  readonly random?: (length: number) => Uint8Array;
}

export interface OpenLinkOffer {
  readonly offer: LinkOffer;
  /** the text the qr carries. */
  readonly text: string;
  readonly link: NewDeviceLink & { imported(): LinkBundleImport | undefined };
}

const randomBytes = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const finished = (phase: string) => phase === "done" || phase === "failed";

export function createLinks(ctx: CoreContext) {
  let current: NewDeviceLink | ExistingDeviceLink | undefined;
  let offered: NewDeviceLink | undefined;
  const helloBudget = createInboundBudget(ctx.clock, { perSender: 3, global: 30 });

  function devices() {
    const devices = ctx.options.devices;
    if (!devices) throw new PeerLinkError("not_configured");
    if (current !== undefined && !finished(current.state().phase)) throw new PeerLinkError("busy");
    return devices;
  }

  function claim<L extends NewDeviceLink | ExistingDeviceLink>(link: L): L {
    current = link;
    const cancel = link.subscribe((state) => {
      if (!finished(state.phase)) return;
      cancel();
      if (state.phase === "done" && ctx.sync) ctx.track(ctx.sync.refresh());
    });
    return link;
  }

  async function bundle() {
    const snapshot = await ctx.read();
    const { status, ext: _ext, ...card } = await readOwnProfile(ctx);
    const peers = snapshot.edges.flatMap(({ peer_key }) => peer_key === null ? [] : [peer_key]);
    return { ...await exportLinkBundle(ctx.store, scopeFor(ctx.key, peers, []), card),
      ...(status && { profileStatus: status }) };
  }

  return {
    /** the new device: shows an offer and waits for the existing device to dial it. */
    openOffer({ ttlMs, dial, random = randomBytes }: LinkOfferOptions = {}): OpenLinkOffer {
      const { ops, verify, limits } = devices();
      const { clock, signer } = ctx.options;
      const offer = createOffer({ key: signer.key, now: clock.now(), random, ttlMs, dial });
      const text = encodeOffer(offer);
      let imported: LinkBundleImport | undefined;
      const link = claim(awaitLink({
        clock, signer, offer, ops, verify, limits, identity: ctx.key,
        overQuota: (count) => ctx.emergent("device_ops_over_quota", `${count} device operations were over quota`),
        importBundle: async (bundle) => {
          imported = await importLinkBundle(ctx.store, bundle, ctx.key);
          // with sync configured the profile arrives as a synced record from the sibling.
          if (imported.profile && !ctx.sync) Object.assign(ctx.profile, imported.profile);
        },
      }));
      offered = link;
      return { offer, text, link: { ...link, imported: () => imported } };
    },
    /** the existing device: dials the offer's key and, after both users confirm, adds it. */
    link(text: string, gate?: LinkApprovalGate): ExistingDeviceLink {
      const { identity, ops, verify, limits } = devices();
      const { clock, signer } = ctx.options;
      const parsed = parseOffer(text, clock.now());
      if (!parsed.ok) throw new PeerLinkError(parsed.reason);
      return claim(linkNewDevice({
        identity, ops, verify, limits, transport: { dial: (to) => ctx.dial(to) }, clock, signer, offer: parsed.offer, bundle, gate,
        overQuota: (count) => ctx.emergent("device_ops_over_quota", `${count} device operations were over quota`),
      }));
    },
    /** hands a link hello to the open offer; undefined when there is none, so the caller drops the stream. */
    intake(device: PeerKey, stream: Stream, hello: LinkWire, frames: AsyncIterator<Uint8Array>): Promise<void> | undefined {
      if (!helloBudget.allow(device) || offered === undefined || current !== offered || !offered.open()) return undefined;
      const accepted = offered.accept(device, stream, hello, frames);
      ctx.trace.emit({ kind: "device-link", peer: device });
      return accepted;
    },
    close() {
      if (current !== undefined && !finished(current.state().phase)) current.cancel();
    },
  };
}
