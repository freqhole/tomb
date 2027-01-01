import type { PeerKey } from "../identity/index.js";
import { withRequestProfile, type AddFriendViewModel, type PersonView } from "../panel/view-models/add-friend.js";
import type { FriendView } from "../panel/view-models/friend-list.js";
import { requestDelivery, sharedApps, type IncomingFriendRequestView, type OutgoingFriendRequestView, type SharedAppsView } from "../panel/view-models/friend-requests.js";
import type { SocialSnapshot } from "../social/core/contracts.js";
import { DEFAULT_SOCIAL_LIMITS, type SocialLimits } from "../social/core/limits.js";
import { mutualNames } from "../social/friend/mutuals.js";
import type { ProfileStatus } from "../social/profile/profile.js";
import { pendingCard } from "../social/request/decide.js";
import { outboundIntroduction, requestApps, REQUEST_APPS_KEY } from "../social/request/wire.js";
import type { PeerSnapshot } from "./api.js";
import type { OutboxItem, PeerOutbox } from "./outbox.js";
import type { CoreSnapshot } from "./core/core.js";
import { projectGroups } from "./core/groups/view.js";
import { projectChat } from "./core/chat/view.js";
import { countLimits } from "./core/limits/count.js";
import { extVersions } from "./core/profile/rules.js";
import { isFriend, personView, projectDevices } from "./projections.js";

export interface PeerDirectory {
  nameOf(key: PeerKey): string | undefined;
}

/** what the projector reads; the remote peer builds it from the bridge snapshot. */
export type ProjectionInput = Omit<CoreSnapshot, "snapshot" | "identity" | "groups" | "groupAvatars" | "limits" | "profiles" | "registeredApps" | "outbox" | "chat" | "sealStatus" | "inbox" | "shares" | "access"> & {
  readonly chat?: CoreSnapshot["chat"];
  readonly sealStatus?: "ready" | "loading" | "unavailable";
  readonly profiles: Omit<CoreSnapshot["profiles"], "statuses" | "hostedApps"> &
    Partial<Pick<CoreSnapshot["profiles"], "statuses">> & { hostedApps?: PeerSnapshot["friendHostedApps"] };
  readonly identity: Pick<CoreSnapshot["identity"], "key">;
  readonly snapshot: Pick<SocialSnapshot, "edges" | "pendingRequests" | "outboundRequests">;
  readonly groups?: CoreSnapshot["groups"];
  readonly groupAvatars?: CoreSnapshot["groupAvatars"];
  readonly registeredApps?: SharedAppsView["apps"];
  readonly connection?: "online" | "connecting" | "offline";
  /** the effective limits; the defaults when the source does not report them. */
  readonly limits?: SocialLimits;
  /** the friend request outbox items, for how far each pending request got. */
  readonly requestOutbox?: readonly Pick<OutboxItem, "id" | "payloadRef" | "status" | "lastError">[];
};

/** every friend request outbox item, page by page. */
export async function listRequestOutbox(outbox: Pick<PeerOutbox, "list">): Promise<OutboxItem[]> {
  const items: OutboxItem[] = [];
  let after: string | undefined;
  do {
    const page = await outbox.list({ kind: "friend-request", limit: 100, ...(after === undefined ? {} : { after }) });
    items.push(...page.items);
    after = page.next ?? undefined;
  } while (after !== undefined);
  return items;
}

/** the card fields a person shows beside the name, leaving out the ones that are empty. */
const cardDetails = ({ bio, accent }: { bio?: string | null; accent?: number | null } = {},
  ext: Readonly<Record<string, number>> = {}, status?: ProfileStatus | null): Partial<PersonView> => ({
  ...(bio ? { bio } : {}),
  ...(accent != null ? { accent } : {}),
  ...(Object.keys(ext).length ? { ext } : {}),
  ...(status ? { status } : {}),
});

function friendPresence(online: boolean, lastSeenAt: number | null): FriendView["presence"] {
  if (online) return "online";
  // a friend we never heard from may simply not share presence with us.
  return lastSeenAt === null ? "unknown" : "offline";
}

function commonRequestStatus(status: string): "pending" | "accepted" | "declined" | undefined {
  switch (status) {
    case "pending": return "pending";
    case "accepted":
    case "accepted-pending-ack": return "accepted";
    case "rejected": return "declined";
  }
}

function validHostedApps(apps: NonNullable<PeerSnapshot["friendHostedApps"]>[PeerKey]) {
  const seen = new Set<string>();
  const utf8 = new TextEncoder();
  return apps.filter(({ id, name, admission }) => {
    if (!id.trim() || utf8.encode(id).length > 256 || !name.trim() || seen.has(id) ||
        (admission != null && !/^[A-Za-z0-9_-]{1,2048}$/.test(admission))) return false;
    seen.add(id);
    return true;
  });
}

export function projectSnapshot(
  { snapshot, avatars, profiles, identity, online, groups, groupAvatars, chat, sealed, sealStatus, registeredApps = [], audience, reachability, settings, limits, findings, devices, versionNotices, connection, requestOutbox = [], mutualFriends, waiting }: ProjectionInput,
  directory?: PeerDirectory,
): PeerSnapshot {
  const cards = new Map<PeerKey, string>();
  const requestsByUpdate = [...snapshot.pendingRequests, ...snapshot.outboundRequests]
    .sort((a, b) => a.updated_at - b.updated_at);
  for (const request of requestsByUpdate) {
    const party = "from" in request ? request.from : request.to;
    const name = party.card?.display_name?.trim();
    if (name) cards.set(party.key, name);
  }
  cards.set(identity.key, profiles.own.name);
  const person = (key: PeerKey) => personView(key, directory?.nameOf(key)?.trim() || cards.get(key));
  const friends: FriendView[] = [];
  const friendHostedApps: NonNullable<PeerSnapshot["friendHostedApps"]> = {};
  const blocked: { person: PersonView; at: number }[] = [];
  for (const edge of snapshot.edges) {
    if (edge.deleted_at != null || edge.peer_key === null) continue;
    const key = edge.peer_key;
    if (edge.status === "blocked") {
      blocked.push({ person: person(key), at: edge.updated_at });
    } else if (isFriend(edge.status)) {
      const hosted = profiles.hostedApps?.[key];
      if (hosted) {
        const apps = validHostedApps(hosted);
        if (apps.length) friendHostedApps[key] = apps;
      }
      friends.push({
        person: {
          ...(edge.card ? personView(key, edge.card.name, edge.card.bio ?? "") : person(key)),
          ...cardDetails(edge.card ?? undefined, profiles.friends.get(key), profiles.statuses?.get(key)),
          ...avatars.get(key),
        },
        presence: friendPresence(online.has(key), edge.last_seen_at),
        ...(edge.last_seen_at === null ? {} : { lastSeenAt: edge.last_seen_at }),
        alias: edge.alias ?? undefined,
        tags: edge.tags,
        addedAt: edge.created_at,
      });
    }
  }

  const incoming: IncomingFriendRequestView[] = [];
  const outgoing: OutgoingFriendRequestView[] = [];
  const friendName = (key: PeerKey) => {
    const edge = snapshot.edges.find((each) => each.peer_key === key && each.deleted_at == null);
    return edge?.alias?.trim() || edge?.card?.name?.trim() || person(key).name;
  };
  const attempts = new Map<string, { at: number; view: AddFriendViewModel }>();
  const unmapped = [...findings];
  for (const request of snapshot.pendingRequests) {
    if (request.deleted_at != null) continue;
    const status = request.status === "ignored" ? "ignored" : commonRequestStatus(request.status);
    if (status === undefined) {
      unmapped.push({ code: "unsupported_request_status", detail: `${request.id}: ${request.status}` });
      continue;
    }
    const avatar = request.from.card?.avatar;
    const apps = request.relayed_by == null ? sharedApps(requestApps(request.extra[REQUEST_APPS_KEY]), registeredApps) : undefined;
    const mutual = mutualFriends?.get(request.id);
    incoming.push({
      direction: "incoming", id: request.id, status,
      person: withRequestProfile(person(request.from.key), pendingCard(request) ?? undefined),
      introduction: request.message ?? undefined,
      relayed: request.relayed_by != null,
      receivedAt: request.received_at,
      expiresAt: request.expires_at ?? undefined,
      image: avatar?.kind === "data_url" ? avatar.value : undefined,
      ...(apps && { sharedApps: apps }),
      ...(mutual?.length && { mutualFriends: mutualNames(mutual, friendName) }),
    });
  }
  for (const request of snapshot.outboundRequests) {
    const expired = request.status === "pending" && request.expires_at != null &&
      request.deleted_at != null && request.deleted_at >= request.expires_at;
    if (request.deleted_at != null && !expired) continue;
    // a decline is never shown to the sender: it stays a pending request waiting for an answer.
    const declined = request.status === "rejected";
    const status = expired || request.status === "expired" ? "expired"
      : declined ? "pending" : commonRequestStatus(request.status);
    if (status === undefined) {
      unmapped.push({ code: "unsupported_request_status", detail: `${request.id}: ${request.status}` });
      continue;
    }
    const target = person(request.to.key);
    const introduction = outboundIntroduction(request);
    if (request.deleted_at == null) {
      const item = declined ? undefined : requestOutbox.find(({ payloadRef }) => payloadRef === request.id);
      outgoing.push({
        direction: "outgoing", id: request.id, person: target, status, introduction,
        sentAt: request.sent_at, expiresAt: request.expires_at ?? undefined,
        ...(status === "pending" && {
          delivery: declined ? "waiting" as const : requestDelivery(item),
          ...(item && { outboxId: item.id }),
        }),
      });
    }
    const previous = attempts.get(target.id);
    if (!previous || previous.at <= request.sent_at) {
      attempts.set(target.id, {
        at: request.sent_at,
        view: { state: status, person: target, introduction: introduction ?? "", peerId: target.id,
          status, detail: "" },
      });
    }
  }

  const friendCards = new Map(friends.map(({ person }) => [person.id, person]));
  // a waiting row stays apart from friends and joined apps, so nothing that reads those sees it.
  const waitingFriends = (waiting?.friends ?? []).filter((key) => !friendCards.has(key))
    .map((key) => ({ ...person(key), ...avatars.get(key) }));
  const waitingApps = waiting?.apps ?? [];
  return {
    connection: connection ?? "online",
    self: { ...personView(identity.key, profiles.own.name), ...cardDetails(profiles.own, extVersions(profiles.own.ext), profiles.own.status),
      ...avatars.get(identity.key) },
    // sectioning by a chosen tag is a view choice; the peer hands over one list.
    friends: { groups: [{
      id: "ungrouped",
      heading: "friends",
      friends: friends.sort((a, b) => a.person.name.localeCompare(b.person.name)),
    }] },
    ...(Object.keys(friendHostedApps).length ? { friendHostedApps } : {}),
    requests: { incoming, outgoing, pendingCount: incoming.filter((request) => request.status === "pending").length },
    ...(waitingFriends.length || waitingApps.length ? { waiting: { friends: waitingFriends, apps: waitingApps } } : {}),
    groups: projectGroups(groups, identity.key, (key) => friendCards.get(key) ?? person(key), groupAvatars),
    chat: projectChat(chat, (key) => friendCards.get(key) ?? person(key), sealed, sealStatus),
    blocked: blocked.sort((a, b) => b.at - a.at).map((entry) => entry.person),
    presence: { audience },
    reachability,
    settings,
    limits: { effective: limits ?? DEFAULT_SOCIAL_LIMITS, current: countLimits(snapshot, groups) },
    devices: projectDevices(devices),
    attempts: Object.fromEntries([...attempts].map(([id, attempt]) => [id, attempt.view])),
    findings: unmapped,
    versionNotices,
  };
}
