import { createSignal, onCleanup } from "solid-js";
import type { ChatMessage, ChatMessageDay, ChatReader } from "../types.js";

// how long a jumped-to message stays highlighted.
const FLASH_MS = 1600;

// the message a quote jumped to; jumping to it again highlights it again.
export function createFlash() {
  const [id, setId] = createSignal<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  return {
    id,
    flash(next: string) {
      clearTimeout(timer);
      setId(undefined);
      setId(next);
      timer = setTimeout(() => setId(undefined), FLASH_MS);
    },
  };
}

// how long the reader has to stay at the bottom before the "new" line collapses.
export const DEFAULT_CHAT_UNREAD_DISMISS_MS = 5000;

export function flattenMessageDays(groups: readonly ChatMessageDay[]): ChatMessage[] {
  return groups.flatMap(group => group.messages);
}

// the "new" line goes before the first message from someone else after the stored last-read message, and only
// when there is catching up to do: more than one unread message from others. without a marker, or when the
// marker is not loaded, there is no line.
export function findUnreadDividerId(messages: readonly ChatMessage[], lastReadId: string | undefined): string | undefined {
  if (lastReadId === undefined) return undefined;
  const readIndex = messages.findIndex(message => message.id === lastReadId);
  if (readIndex < 0) return undefined;
  const unread = messages.slice(readIndex + 1).filter(message => message.direction === "theirs");
  return unread.length > 1 ? unread[0].id : undefined;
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

// group threads: "delivered to" shows once, under the newest own message that lists recipients. a read of that
// message or a later one implies delivery, so those readers are dropped from `to`; an empty `to` means read by all.
export function placeDelivery(messages: readonly ChatMessage[]): { id: string; to: readonly ChatReader[] } | undefined {
  let index = messages.length - 1;
  while (index >= 0 && !(messages[index].direction === "own" && !messages[index].deleted && messages[index].deliveredTo?.length)) index--;
  if (index < 0) return undefined;
  const read = new Set(messages.slice(index).flatMap(message => message.readers ?? []).map(reader => reader.id));
  return { id: messages[index].id, to: messages[index].deliveredTo!.filter(reader => !read.has(reader.id)) };
}

// the newest own message that is not deleted: the only one whose sent or delivered check shows.
export function newestOwnId(messages: readonly ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index].direction === "own" && !messages[index].deleted) return messages[index].id;
  }
  return undefined;
}

// how many messages were appended after `previousLastId`; prepends and unknown ids count as none.
export function countAppended(messages: readonly ChatMessage[], previousLastId: string | undefined): number {
  if (previousLastId === undefined) return 0;
  const index = messages.findIndex(message => message.id === previousLastId);
  return index < 0 ? 0 : messages.length - index - 1;
}
