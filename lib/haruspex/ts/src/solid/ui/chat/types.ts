import type { MemberAvatarItem, MemberAvatarTone } from "../people/member-avatar-stack.jsx";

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
