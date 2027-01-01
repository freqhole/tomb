import type { AppEntry } from "../../inbox/model.js";
import { isDiscoverableApp } from "../../inbox/app-display.js";
import { compareInboxIds } from "../../inbox/state.js";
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
  claimed: readonly string[] | null | undefined, registry: readonly Pick<AppEntry, "app" | "name" | "icon" | "visibility">[],
): SharedAppsView | undefined {
  const wanted = new Set(claimed?.slice(0, APP_CLAIM_MAX));
  const shared = registry.filter(app => wanted.has(app.app) && isDiscoverableApp(app))
    .sort((a, b) => compareInboxIds(a.name, b.name) || compareInboxIds(a.app, b.app));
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
  sharedApps?: SharedAppsView;
  relayed?: boolean;
  receivedAt?: number;
  image?: string;
};

/**
 * how far a pending request got: queued (not with the friend or a relay yet, so it can be resent),
 * sent (on its way), held (a relay holds it) or waiting (the friend has it). a decline or ignore is
 * never shown to the sender, so it stays waiting.
 */
export type RequestDelivery = "queued" | "sent" | "held" | "waiting";

/** the delivery state of a pending request from its outbox item; mirrors the rust scenario view. */
export function requestDelivery(item: { readonly status: string; readonly lastError?: string } | undefined): RequestDelivery {
  if (item === undefined) return "sent";
  if (item.status === "delivered" || item.lastError === "relayed") return "held";
  if (item.lastError === "awaiting_outcome" || item.lastError === "expired") return "waiting";
  if (item.status === "cancelled" || (item.lastError === undefined && item.status !== "failed")) return "sent";
  return "queued";
}

export type OutgoingFriendRequestView = RequestDetails & {
  direction: "outgoing";
  status: "pending" | "accepted" | "declined" | "expired" | "queued offline"; // needs: peer.requestOutcomes
  sentAt?: number;
  /** set on pending requests. */
  delivery?: RequestDelivery;
  /** the outbox item to retry while the request is queued. */
  outboxId?: string;
};

export type FriendRequestView = IncomingFriendRequestView | OutgoingFriendRequestView;

export interface FriendRequestListViewModel {
  pendingCount: number; // needs: peer.requestInbox
  incoming: readonly IncomingFriendRequestView[]; // needs: peer.requestInbox
  outgoing: readonly OutgoingFriendRequestView[]; // needs: peer.requestOutcomes
}

/** snapshots carry both views so switching the filter need not fetch again. */
export function filterFriendRequests(model: FriendRequestListViewModel, handled = false): FriendRequestListViewModel {
  return {
    ...model,
    incoming: model.incoming.filter(({ status }) => handled === (status !== "pending")),
    outgoing: model.outgoing.filter(({ status }) => handled === (status !== "pending" && status !== "queued offline")),
  };
}

/** a bulk action takes the full filtered source, not only the currently rendered page. */
export async function ignoreFriendRequests<T>(
  model: FriendRequestListViewModel,
  matches: (request: IncomingFriendRequestView) => boolean,
  respond: (id: string, action: "ignore") => Promise<T>,
): Promise<readonly T[]> {
  const results: T[] = [];
  for (const request of model.incoming) {
    if (request.status === "pending" && matches(request)) results.push(await respond(request.id, "ignore"));
  }
  return results;
}
