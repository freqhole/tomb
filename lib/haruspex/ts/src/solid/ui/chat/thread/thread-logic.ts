import type { ChatMessage, ChatMessageDay, ChatReader } from "../types.js";

// how long the reader has to stay at the bottom before the "new" line collapses.
export const DEFAULT_CHAT_UNREAD_DISMISS_MS = 5000;

export function flattenMessageDays(groups: readonly ChatMessageDay[]): ChatMessage[] {
  return groups.flatMap(group => group.messages);
}

// the "new" line goes before the first message from someone else after the stored last-read message.
// without a marker, or when the marker is not loaded, there is no line.
export function findUnreadDividerId(messages: readonly ChatMessage[], lastReadId: string | undefined): string | undefined {
  if (lastReadId === undefined) return undefined;
  const readIndex = messages.findIndex(message => message.id === lastReadId);
  if (readIndex < 0) return undefined;
  return messages.slice(readIndex + 1).find(message => message.direction === "theirs")?.id;
}

// a reader can be listed on several messages; each one shows only on the latest message they have read.
export function placeReadReceipts(messages: readonly ChatMessage[]): Map<string, ChatReader[]> {
  const latest = new Map<string, { index: number; reader: ChatReader }>();
  messages.forEach((message, index) => {
    for (const reader of message.readers ?? []) latest.set(reader.id, { index, reader });
  });
  const placed = new Map<string, ChatReader[]>();
  for (const { index, reader } of latest.values()) {
    const id = messages[index].id;
    placed.set(id, [...(placed.get(id) ?? []), reader]);
  }
  return placed;
}

// how many messages were appended after `previousLastId`; prepends and unknown ids count as none.
export function countAppended(messages: readonly ChatMessage[], previousLastId: string | undefined): number {
  if (previousLastId === undefined) return 0;
  const index = messages.findIndex(message => message.id === previousLastId);
  return index < 0 ? 0 : messages.length - index - 1;
}
