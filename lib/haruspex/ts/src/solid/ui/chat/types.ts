import type { PresentationCard } from "../../../panel/view-models/add-friend.js";
import type { MemberAvatarItem } from "../people/member-avatar-stack.jsx";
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
  muted?: boolean;
}

/** the relay app keeping a sent message until the recipient comes back online. */
export interface ChatHeldBy {
  id: string;
  name: string;
  /** the app's icon, a data:image url; initials show without one. */
  icon?: string;
}

// `discarded`: dropped unsent, for a restored friend who never confirmed.
export type ChatMessageStatus = "pending" | "failed" | "discarded" | "sent" | "delivered";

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

// the message a reply quotes (events spec 13). "held": the quote is here and can be jumped to; "missing": it has
// not arrived; "deleted": its author deleted it. `text` is a snippet the sender trimmed.
export interface ChatReplyQuote {
  id: string;
  sender?: string;
  text?: string;
  state?: "held" | "missing" | "deleted";
}

// "me" never leaves the device; "everyone" is offered on own messages only.
export type ChatDeleteScope = "everyone" | "me";

// an author may edit a message this many times (events spec 7, CHAT_EDIT_MAX); the edit action hides after it.
export const CHAT_EDIT_LIMIT = 10;

// row actions; each one shows only when its callback is given. tombstones get none.
export interface ChatMessageActions {
  // needs: peer.sendMessage (chat.send with replyTo)
  onReply?(message: ChatMessage): void;
  // own messages under CHAT_EDIT_LIMIT. needs: peer.sendMessage (chat.edit)
  onEdit?(message: ChatMessage): void;
  // after the inline confirm. needs: peer.sendMessage (chat.remove)
  onDelete?(message: ChatMessage, scope: ChatDeleteScope): void;
  onCopy?(message: ChatMessage): void;
}

interface ChatMessageContent {
  id: string;
  text: string;
  reply?: ChatReplyQuote;
  // set once the author edited it; no history is kept, only the count.
  edited?: { count: number };
  // deleted for everyone: shown as a tombstone without text, reactions or actions.
  deleted?: boolean;
  // a quiet local line about the friendship in place of a message: it ended, or it started again.
  notice?: "ended" | "again";
  // group threads: who it reached; one row under the newest own message carrying it.
  deliveredTo?: readonly ChatReader[];
  timeLabel: string;
  // stable author id for grouping; falls back to the sender name for messages from others.
  authorId?: string;
  // epoch milliseconds; messages without it are never grouped.
  sentAt?: number;
  reactions?: readonly ChatReaction[];
  // the author's chosen accent or a palette tone, for the initials avatar; without one the color comes from the author.
  accent?: MemberAvatarItem["accent"];
  // people who have read up to this message; each one is shown only on the latest message listing them.
  readers?: readonly ChatReader[];
}

// someone who has read the conversation, shown as a small avatar under the message they read last.
export type ChatReader = MemberAvatarItem;

export type ChatMessage = ChatMessageContent & (
  | { direction: "own"; status?: ChatMessageStatus; heldBy?: readonly ChatHeldBy[] }
  | { direction: "theirs"; sender: string }
);

export interface ChatMessageDay {
  date: string;
  label: string;
  messages: readonly ChatMessage[];
}
