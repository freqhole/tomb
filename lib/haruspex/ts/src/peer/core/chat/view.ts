import type { PeerKey } from "../../../identity/index.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { PeerChatSnapshot, SealedThread, ThreadSummary } from "../../chat.js";

export function projectChat(
  threads: readonly ThreadSummary[] | undefined, person: (key: PeerKey) => PersonView,
  sealed: readonly SealedThread[] = [], sealStatus: "ready" | "loading" | "unavailable" = "ready",
): PeerChatSnapshot {
  const views = (threads ?? []).map(({ members, ...thread }) => ({ ...thread, members: members.map(person) }));
  return { threads: views, unreadTotal: views.reduce((sum, { unread }) => sum + unread, 0), sealStatus, sealed };
}
