import type { FriendEdgeRecord } from "../record/friend-edge.js";
import type { ContactSnapshot } from "../social/contact.js";
import type { ProfileCard } from "../social/model.js";
import type { PanelCard } from "./view-model.js";

/** projects trusted, already-authorized relationship and contact data. */
export function projectFriends(
  edges: readonly FriendEdgeRecord[],
  contacts: readonly ContactSnapshot[],
): PanelCard[] {
  const profiles = new Map(contacts.map(contact => [contact.peer, contact.profile]));
  return edges.flatMap(edge => {
    if (edge.deleted_at !== null ||
        (edge.status !== "accepted" && edge.status !== "allowed") ||
        edge.peer_key_status !== "resolved" || edge.peer_key === null) return [];
    const profile = profiles.get(edge.peer_key);
    return [{
      id: edge.id,
      title: edge.alias || profile?.name || edge.peer_key,
      subtitle: edge.group_name || profile?.bio || undefined,
      kind: "friend",
      safe: false,
    }];
  });
}

/** projects an already-authorized local profile without exposing its extensions. */
export function projectProfile(profile: ProfileCard | null): PanelCard[] {
  if (!profile) return [];
  return [{
    id: "profile",
    title: profile.display_name || "profile",
    subtitle: profile.bio || undefined,
    kind: "profile",
    safe: false,
  }];
}
