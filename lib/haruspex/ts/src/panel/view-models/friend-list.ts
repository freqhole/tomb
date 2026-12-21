import type { PersonView } from "./add-friend.js";

export type FriendAction = "alias" | "tag" | "untag" | "block" | "remove"; // needs: peer.friendManagement
export type FriendPresence = "online" | "offline" | "nearby" | "unknown";

export interface FriendView {
  person: PersonView; // needs: peer.profileDisclosure
  presence: FriendPresence; // needs: peer.presence
  onlineOn?: string; // needs: peer.devicePresence
  lastSeen?: string; // needs: peer.lastSeen
  /** when a heartbeat from this friend was last recorded, in milliseconds. */
  lastSeenAt?: number; // needs: peer.lastSeen
  alias?: string; // needs: peer.friendManagement
  /** the person's own labels for this friend: local, private and never sent. */
  tags?: readonly string[]; // needs: peer.friendTags
  addedAt?: number;
}

export interface FriendListViewModel {
  groups: readonly {
    id: string;
    heading: string;
    friends: readonly FriendView[]; // needs: peer.friendDirectory
  }[];
}
