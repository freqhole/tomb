import type { ContactProfile } from "../../social/profile/contact-profile.js";
import type { ProfileStatus } from "../../social/profile/profile.js";
import { accentToneFor, type AccentTone } from "../../state/accent-color.js";

export type AddFriendState = "composing" | "sending" | "pending" | "accepted" | "declined" | "expired" | "queued offline";

export interface PresentationCard extends Pick<ContactProfile, "name">, Partial<Pick<ContactProfile, "bio">> {
  picture?: ContactProfile["avatar"];
  accent?: ContactProfile["accent"] | string;
}

export interface PersonView extends PresentationCard {
  id: string;
  initials: string;
  tone: AccentTone;
  description: string; // needs: peer.profileDisclosure
  avatar?: string;
  avatarPending?: boolean;
  /** the app namespaces this person's card carries, by version; shown as present, not interpreted. */
  ext?: Readonly<Record<string, number>>;
  /** the status line a friend shows us (or our own), while it has not been cleared. */
  status?: ProfileStatus;
  /** a contact card shown only in this request or receipt, not the person's directory profile. */
  profile?: ContactProfile;
}

/** a person for an app account or requester, with a tone that stays put for the same id. */
export function appAccountPerson(id: string, username: string): PersonView {
  const name = username.trim() || id.slice(0, 12);
  return {
    id,
    name,
    initials: name.split(/\s+/).slice(0, 2).map(word => [...word][0] ?? "").join("").toUpperCase(),
    tone: accentToneFor(id),
    description: "",
  };
}

export function withRequestProfile(person: PersonView, profile?: ContactProfile): PersonView {
  if (!profile) return person;
  const name = profile.name || person.name;
  return {
    ...person, profile, name,
    initials: profile.name ? name.split(/\s+/).slice(0, 2).map(word => [...word][0] ?? "").join("").toUpperCase() : person.initials,
    bio: profile.bio, avatar: profile.avatar ?? undefined, picture: profile.avatar,
    accent: profile.accent, description: "", status: undefined,
  };
}

export interface AddFriendViewModel {
  state: AddFriendState; // needs: peer.addFriend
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
