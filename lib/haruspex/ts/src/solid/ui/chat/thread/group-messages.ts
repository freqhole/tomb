import type { ChatMessage } from "../types.js";

export const DEFAULT_CHAT_GROUP_WINDOW_MS = 5 * 60 * 1000;

export interface GroupedChatMessage {
  message: ChatMessage;
  // true when the message continues the previous one's run, so its avatar and name can collapse.
  continued: boolean;
}

function authorKey(message: ChatMessage): string {
  return message.direction === "own" ? "own" : `theirs:${message.authorId ?? message.sender}`;
}

// a message continues the run when the previous one has the same author and was sent at most `windowMs` earlier.
// a window of 0 or less turns grouping off.
export function groupMessages(messages: readonly ChatMessage[], windowMs = DEFAULT_CHAT_GROUP_WINDOW_MS): GroupedChatMessage[] {
  return messages.map((message, index) => {
    const previous = index > 0 ? messages[index - 1] : undefined;
    const gap = previous?.sentAt !== undefined && message.sentAt !== undefined ? message.sentAt - previous.sentAt : undefined;
    const continued = windowMs > 0 && previous !== undefined && gap !== undefined && gap >= 0 && gap <= windowMs &&
      authorKey(previous) === authorKey(message);
    return { message, continued };
  });
}
