import type { ChatMessage, ChatMessageDay, ChatReader } from "../types.js";

// paging starts when the reader is this close to the top of the thread.
export const DEFAULT_CHAT_TOP_THRESHOLD_PX = 100;
// the reader counts as "at the latest message" within this distance from the bottom.
export const DEFAULT_CHAT_THREAD_BOTTOM_THRESHOLD_PX = 100;
// how long the reader has to stay at the bottom before the "new" line collapses.
export const DEFAULT_CHAT_UNREAD_DISMISS_MS = 5000;

export interface ChatThreadScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function flattenMessageDays(groups: readonly ChatMessageDay[]): ChatMessage[] {
  return groups.flatMap(group => group.messages);
}

export function isNearTop(metrics: Pick<ChatThreadScrollMetrics, "scrollTop">, threshold = DEFAULT_CHAT_TOP_THRESHOLD_PX): boolean {
  return metrics.scrollTop < threshold;
}

export function distanceFromBottom(metrics: ChatThreadScrollMetrics): number {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
}

// the "back to current" button shows when the reader is more than two screens away from the latest message,
// or whenever messages arrived while scrolled up.
export function showsJumpToLatest(metrics: ChatThreadScrollMetrics, unseen: number): boolean {
  return unseen > 0 || distanceFromBottom(metrics) > metrics.clientHeight * 2;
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

export interface ChatRowBox {
  id: string;
  // offsets relative to the top of the viewport's visible area.
  top: number;
  bottom: number;
}

export interface ChatScrollAnchor {
  id: string;
  offset: number;
}

// anchor on the first message that is at least partly visible.
export function pickScrollAnchor(rows: readonly ChatRowBox[]): ChatScrollAnchor | undefined {
  const row = rows.find(candidate => candidate.bottom > 0);
  return row && { id: row.id, offset: row.top };
}

// after older messages are prepended, move the scroll position so the anchor sits where it was.
export function anchoredScrollTop(scrollTop: number, anchorOffsetNow: number, savedOffset: number): number {
  return scrollTop + anchorOffsetNow - savedOffset;
}
