export type ChatMessageStatus = "pending" | "failed" | "sent" | "delivered";

// one reaction key on a message, already counted by the host. `mine` says whether the reader added it.
export interface ChatReaction {
  key: string;
  count: number;
  mine: boolean;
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
}

export type ChatMessage = ChatMessageContent & (
  | { direction: "own"; status?: ChatMessageStatus }
  | { direction: "theirs"; sender: string }
);

export interface ChatMessageDay {
  date: string;
  label: string;
  messages: readonly ChatMessage[];
}
