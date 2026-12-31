import type { ChatMessage } from "../types.js";

export const DEFAULT_CHAT_GROUP_WINDOW_MS = 5 * 60 * 1000;

export interface GroupedChatMessage {
  message: ChatMessage;
  // true when the message continues the previous one's run, so its avatar and name can collapse.
  continued: boolean;
  // a continued message sent in the same minute as the previous one; it shares that message's time.
  sameMinute: boolean;
}

const MINUTE_MS = 60 * 1000;
const minute = (message?: ChatMessage) => message?.sentAt === undefined ? undefined : Math.floor(message.sentAt / MINUTE_MS);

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
      !previous.notice && !message.notice && authorKey(previous) === authorKey(message);
    // continued implies both times are known.
    const sameMinute = continued && minute(message) === minute(previous);
    return { message, continued, sameMinute };
  });
}
