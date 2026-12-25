import type { Peer } from "./api.js";
import {
  assemblePeer,
  createPeerFromLink,
  type PeerFromLinkOptions,
  type PeerOptions,
} from "./assemble.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";

export type {
  LimitReached, OwnProfile, Peer, PeerCapability, PeerDeviceLink, PeerDevices, PeerLinkOffer, PeerProfile, PeerResult,
  PeerSnapshot, PresenceAudience, ProfilePatch, ProfileUpdateError, Reachability, SocialLimitCounts, SocialLimits,
} from "./api.js";
export type { GroupResult, PeerGroups, PeerGroupsSnapshot } from "./groups.js";
export type { LinkApprovalGate } from "../devices/link/existing.js";
export type { DeviceNotice, DeviceSnapshot } from "../panel/view-models/devices.js";
export type { DevicePlatform } from "../sync/records.js";
export type { ProfileStatus } from "../social/profile/profile.js";
export type { LinkOfferOptions } from "./core/devices/link.js";
export type { PeerOptions };
export type { PeerFromLinkOptions };
export { createPeerFromLink };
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
export { createRemoteBootstrap, type RemoteBootstrap } from "./bootstrap/remote.js";
export { openWebBootstrap } from "./bootstrap/web.js";
export type {
  MiddenNodeFactory,
  MiddenNodeLike,
  WebBootstrapOptions,
  WebBootstrapPorts,
  WebBootstrapStores,
} from "./bootstrap/web.js";

export function createPeer(options: PeerOptions): Peer {
  return assemblePeer(options).peer;
}
