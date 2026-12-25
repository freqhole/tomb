import type { AppEntry } from "../../inbox/model.js";
import { APP_CLAIM_MAX } from "../../social/request/wire.js";
import type { PersonView } from "./add-friend.js";

export const SHARED_APPS_SHOWN = 3;

/** apps a sender claims to use that you also have; name and icon come from your registry, never the claim. */
export interface SharedAppsView {
  readonly apps: readonly Pick<AppEntry, "app" | "name" | "icon">[];
  readonly moreCount: number;
  readonly claim: "unverified";
}

/** at most three shared apps plus a count of the rest, or undefined when the claim names none of yours. */
export function sharedApps(
  claimed: readonly string[] | null | undefined, registry: readonly AppEntry[],
): SharedAppsView | undefined {
  const wanted = new Set(claimed?.slice(0, APP_CLAIM_MAX));
  const shared = registry.filter(({ app }) => wanted.has(app))
    .sort((a, b) => a.name.localeCompare(b.name) || a.app.localeCompare(b.app));
  if (!shared.length) return undefined;
  return {
    apps: shared.slice(0, SHARED_APPS_SHOWN).map(({ app, name, icon }) => ({ app, name, ...(icon ? { icon } : {}) })),
    moreCount: Math.max(0, shared.length - SHARED_APPS_SHOWN),
    claim: "unverified",
  };
}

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
  mutualFriends?: readonly string[]; // needs: peer.introductions
  sharedApps?: SharedAppsView; // needs: an apps claim on the introduction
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
