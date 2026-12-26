import type { PresentationCard } from "../../../panel/view-models/add-friend.js";
import type { MemberAvatarItem, MemberAvatarTone } from "../people/member-avatar-stack.jsx";
import type { AvatarPresence } from "../presentation/avatar-with-status.jsx";

// one conversation in the list: a person ("direct") or a group. `bio` describes a group on its card.
export interface ChatConversation extends PresentationCard {
  id: string;
  kind: "direct" | "group";
  // the other person's id in a direct conversation, when it differs from the conversation id; links to their profile.
  personId?: string;
  // the other person's presence in a direct conversation.
  presence?: AvatarPresence;
  // a group's members, counted in its header and shown on its card.
  members?: readonly MemberAvatarItem[];
  // the latest message text, shown under the name.
  lastMessage?: string;
  // epoch milliseconds of the latest activity; the list is sorted by it, newest first.
  lastActivityAt?: number;
  unread?: number;
}

export type ChatMessageStatus = "pending" | "failed" | "sent" | "delivered";

// one reaction key on a message, already counted by the host. `mine` says whether the reader added it.
export interface ChatReaction {
  key: string;
  count: number;
  mine: boolean;
  // display names of who reacted; shown as the chip tooltip.
  senders?: readonly string[];
}

// a reaction the reader can pick. keys come from the host; `label` is the accessible name when the key is a symbol.
export interface ChatReactionOption {
  key: string;
  label?: string;
}

interface ChatMessageContent {
  id: string;
  text: string;
  timeLabel: string;
  // stable author id for grouping; falls back to the sender name for messages from others.
  authorId?: string;
  // epoch milliseconds; messages without it are never grouped.
  sentAt?: number;
  reactions?: readonly ChatReaction[];
  // avatar tone for the default initials avatar.
  accent?: MemberAvatarTone;
  // people who have read up to this message; each one is shown only on the latest message listing them.
  readers?: readonly ChatReader[];
}

// someone who has read the conversation, shown as a small avatar under the message they read last.
export type ChatReader = MemberAvatarItem;

export type ChatMessage = ChatMessageContent & (
  | { direction: "own"; status?: ChatMessageStatus }
  | { direction: "theirs"; sender: string }
);

export interface ChatMessageDay {
  date: string;
  label: string;
  messages: readonly ChatMessage[];
}
