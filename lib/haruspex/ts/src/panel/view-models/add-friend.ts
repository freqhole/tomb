import type { ContactProfile } from "../../social/profile/contact-profile.js";
import type { ProfileStatus } from "../../social/profile/profile.js";

export type AddFriendTab = "link" | "nearby" | "id";
export type AddFriendState = "composing" | "sending" | "pending" | "accepted" | "declined" | "expired" | "queued offline";

export interface PresentationCard extends Pick<ContactProfile, "name">, Partial<Pick<ContactProfile, "bio">> {
  picture?: ContactProfile["avatar"];
  accent?: ContactProfile["accent"] | string;
}

export interface PersonView extends PresentationCard {
  id: string;
  initials: string;
  tone: "pink" | "violet" | "blue" | "green" | "orange" | "yellow" | "teal" | "rose";
  description: string; // needs: peer.profileDisclosure
  avatar?: string;
  avatarPending?: boolean;
  /** the app namespaces this person's card carries, by version; shown as present, not interpreted. */
  ext?: Readonly<Record<string, number>>;
  /** the status line a friend shows us (or our own), while it has not been cleared. */
  status?: ProfileStatus;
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
