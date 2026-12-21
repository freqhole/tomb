import type { PeerKey } from "../identity/index.js";
import type { AddFriendViewModel, PersonView } from "../panel/view-models/add-friend.js";
import type { FriendView } from "../panel/view-models/friend-list.js";
import type { IncomingFriendRequestView, OutgoingFriendRequestView } from "../panel/view-models/friend-requests.js";
import type { SocialSnapshot } from "../social/contracts.js";
import { outboundIntroduction } from "../social/wire-messages.js";
import type { PeerSnapshot } from "./api.js";
import type { CoreContextOptions } from "./core/context.js";

export interface PeerDirectory {
  nameOf(key: PeerKey): string | undefined;
}

const TONES: readonly PersonView["tone"][] = [
  "pink", "violet", "blue", "green", "orange", "yellow", "teal", "rose",
];

function personView(key: PeerKey, name: string | undefined): PersonView {
  let hash = 0x811c9dc5;
  for (const char of key) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
  const label = name?.trim() || `${key.slice(0, 16)}...${key.slice(-4)}`;
  return {
    id: key,
    name: label,
    initials: label.split(/\s+/).slice(0, 2).map((word) => [...word][0] ?? "").join("").toUpperCase(),
    tone: TONES[(hash >>> 0) % TONES.length],
    description: "",
  };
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

export function projectSnapshot(
  snapshot: SocialSnapshot,
  { identity, directory }: Pick<CoreContextOptions, "identity"> & { readonly directory?: PeerDirectory },
  findings: PeerSnapshot["findings"],
): PeerSnapshot {
  const cards = new Map<PeerKey, string>();
  const requestsByUpdate = [...snapshot.pendingRequests, ...snapshot.outboundRequests]
    .sort((a, b) => a.updated_at - b.updated_at);
  for (const request of requestsByUpdate) {
    const party = "from" in request ? request.from : request.to;
    const name = party.card?.display_name?.trim();
    if (name) cards.set(party.key, name);
  }
  cards.set(identity.key, identity.card.displayName);
  const person = (key: PeerKey) => personView(key, directory?.nameOf(key)?.trim() || cards.get(key));

  const groups = new Map<string | null, FriendView[]>();
  const blocked: { person: PersonView; at: number }[] = [];
  for (const edge of snapshot.edges) {
    if (edge.deleted_at != null || edge.peer_key === null) continue;
    if (edge.status === "blocked") {
      blocked.push({ person: person(edge.peer_key), at: edge.updated_at });
    } else if (edge.status === "accepted" || edge.status === "allowed") {
      const friends = groups.get(edge.group_name) ?? [];
      friends.push({
        person: person(edge.peer_key),
        presence: "unknown",
        alias: edge.alias ?? undefined,
        addedAt: edge.created_at,
      });
      groups.set(edge.group_name, friends);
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

  return {
    self: person(identity.key),
    friends: { groups: [...groups].map(([group, friends]) => ({
      id: group === null ? "ungrouped" : `group:${group}`,
      heading: group ?? "friends",
      friends: friends.sort((a, b) => a.person.name.localeCompare(b.person.name)),
    })) },
    requests: { incoming, outgoing, pendingCount: incoming.filter((request) => request.status === "pending").length },
    blocked: blocked.sort((a, b) => b.at - a.at).map((entry) => entry.person),
    attempts: Object.fromEntries([...attempts].map(([id, attempt]) => [id, attempt.view])),
    findings: unmapped,
  };
}
