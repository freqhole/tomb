// who may see that we are online, and whether a presence message we received is acceptable.
// pure decisions; the transport supplies the sender's key, the message body never does.

import type { PeerKey } from "../../identity/index.js";
import type { FriendEdgeRecord } from "../../record/friend-edge.js";

/**
 * who a person shares their presence with. `network` (friends of friends and relays) is
 * reserved and not implemented: it reads as `nobody`, as does every unknown or malformed value.
 */
export type PresenceAudience = "friends" | "everyone" | "nobody";

export const DEFAULT_PRESENCE_AUDIENCE: PresenceAudience = "friends";

/** reads a stored or received audience; anything that is not a known, implemented value fails closed. */
export function parsePresenceAudience(value: unknown): PresenceAudience {
  return value === "friends" || value === "everyone" || value === "nobody" ? value : "nobody";
}

function isFriend(edge: FriendEdgeRecord | undefined): boolean {
  return edge !== undefined && edge.deleted_at == null &&
    (edge.status === "accepted" || edge.status === "allowed");
}

/** whether our presence may go to a peer whose edge is `edge` (undefined for a stranger). */
export function mayReceivePresence(
  audience: PresenceAudience,
  edge: FriendEdgeRecord | undefined,
): boolean {
  if (audience === "nobody") return false;
  if (edge !== undefined && edge.deleted_at == null && edge.status === "blocked") return false;
  return audience === "everyone" || isFriend(edge);
}

/**
 * whether a presence message is acceptable: the peer the transport authenticated is a
 * non-blocked friend whose edge names that same key. a node id inside the message is not an input.
 */
export function acceptPresence(
  edge: FriendEdgeRecord | undefined,
  transportPeer: PeerKey | null,
): boolean {
  return transportPeer !== null && isFriend(edge) && edge?.peer_key === transportPeer;
}
