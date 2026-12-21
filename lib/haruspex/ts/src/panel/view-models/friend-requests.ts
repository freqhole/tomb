import type { PersonView } from "./add-friend.js";

export type FriendRequestAction = "accept" | "decline" | "block" | "ignore";

interface RequestDetails {
  id: string;
  person: PersonView; // needs: peer.profileDisclosure
  introduction?: string;
  expiresAt?: number;
}

export type IncomingFriendRequestView = RequestDetails & {
  direction: "incoming";
  status: "pending" | "accepted" | "declined" | "blocked" | "ignored"; // needs: peer.requestInbox
  mutualFriends?: readonly string[]; // needs: peer.mutualFriends
  relayed?: boolean;
  receivedAt?: number;
  image?: string;
};

export type OutgoingFriendRequestView = RequestDetails & {
  direction: "outgoing";
  status: "pending" | "accepted" | "declined" | "expired" | "queued offline"; // needs: peer.requestOutcomes
  sentAt?: number;
};

export type FriendRequestView = IncomingFriendRequestView | OutgoingFriendRequestView;

export interface FriendRequestListViewModel {
  pendingCount: number; // needs: peer.requestInbox
  incoming: readonly IncomingFriendRequestView[]; // needs: peer.requestInbox
  outgoing: readonly OutgoingFriendRequestView[]; // needs: peer.requestOutcomes
}
