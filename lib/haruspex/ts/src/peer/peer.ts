import type { Peer } from "./api.js";
import { assemblePeer, type PeerOptions } from "./assemble.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";

export type { Peer, PeerCapability, PeerResult, PeerSnapshot, PresenceAudience, Reachability } from "./api.js";
export type { PeerOptions };
export { IMPLEMENTED_CAPABILITIES };

export function createPeer(options: PeerOptions): Peer {
  return assemblePeer(options).peer;
}
