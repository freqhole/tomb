import type { PeerKey } from "../identity/index.js";
import type { AddFriendViewModel, PersonView } from "../panel/view-models/add-friend.js";
import type { DeviceNotice, DeviceSnapshot } from "../panel/view-models/devices.js";
import type { FriendView } from "../panel/view-models/friend-list.js";
import type { IncomingFriendRequestView, OutgoingFriendRequestView } from "../panel/view-models/friend-requests.js";
import type { SocialSnapshot } from "../social/core/contracts.js";
import { DEFAULT_SOCIAL_LIMITS, type SocialLimits } from "../social/core/limits.js";
import type { ProfileStatus } from "../social/profile/profile.js";
import { outboundIntroduction } from "../social/request/wire.js";
import { retainNotices } from "../sync/notices.js";
import type { PeerSnapshot } from "./api.js";
import type { CoreSnapshot } from "./core/core.js";
import { projectGroups } from "./core/groups/view.js";
import { countLimits } from "./core/limits/count.js";
import { extVersions } from "./core/profile/rules.js";

export interface PeerDirectory {
  nameOf(key: PeerKey): string | undefined;
}

/** what the projector reads; the remote peer builds it from the bridge snapshot. */
export type ProjectionInput = Omit<CoreSnapshot, "snapshot" | "identity" | "groups" | "groupAvatars" | "limits" | "profiles"> & {
  readonly profiles: Omit<CoreSnapshot["profiles"], "statuses"> & Partial<Pick<CoreSnapshot["profiles"], "statuses">>;
  readonly identity: Pick<CoreSnapshot["identity"], "key">;
  readonly snapshot: Pick<SocialSnapshot, "edges" | "pendingRequests" | "outboundRequests">;
  readonly groups?: CoreSnapshot["groups"];
  readonly groupAvatars?: CoreSnapshot["groupAvatars"];
  readonly connection?: "online" | "connecting" | "offline";
  /** the effective limits; the defaults when the source does not report them. */
  readonly limits?: SocialLimits;
};

const TONES: readonly PersonView["tone"][] = [
  "pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose",
];

function personView(key: PeerKey, name: string | undefined, description = ""): PersonView {
  let hash = 0x811c9dc5;
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  const label = name?.trim() || `${key.slice(0, 16)}...${key.slice(-4)}`;
  return {
    id: key,
    name: label,
    initials: label.split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase(),
    tone: TONES[(hash >>> 0) % TONES.length],
    description,
  };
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

function incomingStatus(status: string): "pending" | "accepted" | "declined" | undefined {
  switch (status) {
    case "pending": return "pending";
    case "accepted":
    case "accepted-pending-ack": return "accepted";
    case "rejected": return "declined";
  }
}

function outgoingStatus(status: string): OutgoingFriendRequestView["status"] | undefined {
  return status === "expired" ? status : incomingStatus(status);
}

function projectDevices({ currentKey, history, now, activity }: CoreSnapshot["devices"]): DeviceSnapshot {
  const { set, ops, frozen, rulesTooNew } = history ?? { set: undefined, ops: [], frozen: false, rulesTooNew: false };
  const entries = set?.devices.map((entry) => {
    const own = activity?.get(entry.key);
    return {
      ...entry, isCurrent: entry.key === currentKey,
      lastActive: own?.lastActiveAt ?? null, app: own?.app ? { ...own.app } : null, platform: own?.platform ?? null,
    };
  }) ?? [];
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const currentActive = byKey.get(currentKey)?.status === "active";
  const degraded = new Set(set?.degraded);
  const disputedRemovals: DeviceSnapshot["disputedRemovals"][number][] = [];
  const notices: DeviceNotice[] = [];
  for (const { id, statement } of ops) {
    const { kind, key, by, at } = statement;
    const entry = byKey.get(key);
    if (!entry) continue;
    const disputed = kind === "remove_key" && entry.status === "suspended" && entry.reason === "dispute";
    if (disputed) disputedRemovals.push({ by, key, at });
    if (by === currentKey) continue;
    if (kind === "add_key" && entry.addedBy === by && entry.addedAt === at) {
      const suspended = entry.status === "suspended" && degraded.has(id);
      notices.push({ id, key, origin: by, at, kind: suspended ? "suspended" : "added", canUndo: false });
    } else if (disputed) {
      notices.push({ id, key, origin: by, at, kind: "suspended", canUndo: currentActive });
    } else if (kind === "remove_key" && entry.removedBy === by && entry.removedAt === at) {
      notices.push({ id, key, origin: by, at, kind: "removed", canUndo: false });
    }
  }
  return { currentKey, entries, frozen, rulesTooNew, disputedRemovals, notices: retainNotices(notices, now) };
}

export function projectSnapshot(
  { snapshot, avatars, profiles, identity, online, groups, groupAvatars, audience, reachability, settings, limits, findings, devices, versionNotices, connection }: ProjectionInput,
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
  const blocked: { person: PersonView; at: number }[] = [];
  for (const edge of snapshot.edges) {
    if (edge.deleted_at != null || edge.peer_key === null) continue;
    const key = edge.peer_key;
    if (edge.status === "blocked") {
      blocked.push({ person: person(key), at: edge.updated_at });
    } else if (edge.status === "accepted" || edge.status === "allowed") {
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
  const attempts = new Map<string, { at: number; view: AddFriendViewModel }>();
  const unmapped = [...findings];
  for (const request of snapshot.pendingRequests) {
    if (request.deleted_at != null) continue;
    const status = incomingStatus(request.status);
    if (status === undefined) {
      unmapped.push({ code: "unsupported_request_status", detail: `${request.id}: ${request.status}` });
      continue;
    }
    const avatar = request.from.card?.avatar;
    incoming.push({
      direction: "incoming", id: request.id, person: person(request.from.key), status,
      introduction: request.message ?? undefined,
      relayed: request.relayed_by != null,
      receivedAt: request.received_at,
      expiresAt: request.expires_at ?? undefined,
      image: avatar?.kind === "data_url" ? avatar.value : undefined,
    });
  }
  for (const request of snapshot.outboundRequests) {
    const expired = request.status === "pending" && request.expires_at != null &&
      request.deleted_at != null && request.deleted_at >= request.expires_at;
    if (request.deleted_at != null && !expired) continue;
    const status = expired ? "expired" : outgoingStatus(request.status);
    if (status === undefined) {
      unmapped.push({ code: "unsupported_request_status", detail: `${request.id}: ${request.status}` });
      continue;
    }
    const target = person(request.to.key);
    const introduction = outboundIntroduction(request);
    if (request.deleted_at == null) {
      outgoing.push({
        direction: "outgoing", id: request.id, person: target, status, introduction,
        sentAt: request.sent_at, expiresAt: request.expires_at ?? undefined,
      });
    }
    const previous = attempts.get(target.id);
    if (!previous || previous.at <= request.sent_at) {
      attempts.set(target.id, {
        at: request.sent_at,
        view: { state: status, tab: "id", person: target, introduction: introduction ?? "", peerId: target.id,
          status, detail: "" },
      });
    }
  }

  const friendCards = new Map(friends.map(({ person }) => [person.id, person]));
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
    requests: { incoming, outgoing, pendingCount: incoming.filter((request) => request.status === "pending").length },
    groups: projectGroups(groups, identity.key, (key) => friendCards.get(key) ?? person(key), groupAvatars),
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
