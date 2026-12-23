import type { Peer } from "./api.js";
import { assemblePeer, type PeerOptions } from "./assemble.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";
import { LinkHostError, type LinkHost, type LinkHostResult } from "./link-host.js";

export type {
  OwnProfile, Peer, PeerCapability, PeerDeviceLink, PeerDevices, PeerLinkOffer, PeerProfile, PeerResult, PeerSnapshot,
  PresenceAudience, ProfilePatch, ProfileUpdateError, Reachability,
} from "./api.js";
export type { LinkApprovalGate } from "../devices/link/existing.js";
export type { DeviceNotice, DeviceSnapshot } from "../panel/view-models/devices.js";
export type { DevicePlatform } from "../sync/records.js";
export type { LinkOfferOptions } from "./core/devices/link.js";
export type { PeerOptions };
export type { AvatarStore } from "../avatar/ports.js";
export { createIndexedDbAvatarStore } from "../avatar/idb.js";
export { createMemoryAvatarStore } from "../avatar/memory.js";
export { IMPLEMENTED_CAPABILITIES };
export { peerCoreSnapshot as createPeerSocialSnapshot } from "./core/ids.js";
export { randomIds, systemClock } from "./clock.js";
export { createLinkHost, LinkHostError } from "./link-host.js";
export type { LinkHost, LinkHostOptions, LinkHostResult } from "./link-host.js";
export { createRemotePeer } from "./remote.js";
export type { BridgeEvent, BridgeReply, BridgeRequest, Channel, RemotePeer } from "./remote.js";

export function createPeer(options: PeerOptions): Peer {
  return assemblePeer(options).peer;
}

export type PeerFromLinkOptions = Omit<PeerOptions, "identity" | "devices" | keyof LinkHost["ports"]> & {
  readonly card: PeerOptions["identity"]["card"];
};

/** waits for the current offer, then transfers stream intake to the full peer. */
export async function createPeerFromLink(
  host: LinkHost, options: PeerFromLinkOptions | ((result: LinkHostResult) => PeerFromLinkOptions),
): Promise<Peer> {
  const result = await host.waitForResult();
  if (result === undefined) throw new LinkHostError("not_completed");
  const { identity, ops } = result;
  const { verify, limits, ...ports } = host.ports;
  const { card, ...settings } = typeof options === "function" ? options(result) : options;
  host.stop();
  return createPeer({ ...settings, ...ports, identity: { key: identity, card }, devices: { identity, ops, verify, limits } });
}
