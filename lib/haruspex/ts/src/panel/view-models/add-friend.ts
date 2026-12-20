export type AddFriendTab = "link" | "nearby" | "id";
export type AddFriendState = "composing" | "sending" | "pending" | "accepted" | "declined" | "expired" | "queued offline";

export interface PersonView {
  id: string;
  name: string;
  initials: string;
  tone: "pink" | "violet" | "blue" | "green" | "orange" | "yellow" | "teal" | "rose";
  description: string; // needs: peer.profileDisclosure
}

export interface AddFriendViewModel {
  state: AddFriendState; // needs: peer.addFriend
  tab: AddFriendTab;
  person: PersonView; // needs: peer.profileDisclosure
  introduction: string;
  peerId: string;
  status: string; // needs: peer.addFriend
  detail: string; // needs: peer.addFriend
  feedback?: {
    time: { label: string; dateTime: string }; // needs: peer.addFriend
    nextActions: readonly { id: string; label: string }[];
  };
}
