import type { PersonView } from "./add-friend.js";

export type FriendAction = "alias" | "mute" | "block" | "remove"; // needs: peer.friendManagement
export type FriendPresence = "online" | "offline" | "nearby" | "unknown";

export interface FriendView {
  person: PersonView; // needs: peer.profileDisclosure
  presence: FriendPresence; // needs: peer.presence
  lastSeen?: string; // needs: peer.lastSeen
  alias?: string; // needs: peer.friendManagement
  muted?: boolean; // needs: peer.friendManagement
  addedAt?: number;
}

export interface FriendListViewModel {
  groups: readonly {
    id: string;
    heading: string;
    friends: readonly FriendView[]; // needs: peer.friendDirectory
  }[];
}
