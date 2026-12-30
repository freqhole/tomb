// chat data to the chat ui types: a thread becomes a `ChatConversation`, a stored message a
// `ChatMessage`. pure; the caller supplies presence, read marks and how a time is labelled.

import type { ChatCursor, ChatThreadView, StoredChatMessage } from "../../peer/chat.js";
import type { ChatConversation, ChatHeldBy, ChatMessage, ChatReader } from "../../solid/ui/chat/types.js";
import type { PersonView } from "./add-friend.js";
import type { FriendPresence } from "./friend-list.js";

const reader = ({ id, name, tone, accent }: PersonView): ChatReader => ({ id, name, accent: accent ?? tone });

/** one member besides this identity is a direct conversation, any other count a group. */
export function chatConversation(thread: ChatThreadView, presence: (id: string) => FriendPresence | undefined): ChatConversation {
  const [first] = thread.members;
  const direct = thread.members.length === 1 && first !== undefined;
  const base = {
    id: thread.id, lastActivityAt: thread.lastActivityAt, unread: thread.unread, muted: thread.muted,
    ...(thread.lastMessage && { lastMessage: thread.lastMessage.text }),
  };
  if (direct) {
    const seen = presence(first.id);
    return {
      ...base, kind: "direct", personId: first.id, name: first.name,
      ...(first.picture !== undefined && { picture: first.picture }), ...(first.accent !== undefined && { accent: first.accent }),
      ...(seen && { presence: seen }),
    };
  }
  return { ...base, kind: "group", name: thread.members.map(({ name }) => name).join(", "), members: thread.members.map(reader) };
}

export interface ChatMessageContext {
  /** this identity's key text: its messages are `own`. */
  readonly self: string;
  /** this identity's display name, for its own reactions. */
  readonly selfName?: string;
  /** the thread's members besides this identity, for sender names and readers. */
  readonly members: readonly PersonView[];
  /** how far each member has read, by person id (`ThreadSummary.readBy`). */
  readonly readBy?: Readonly<Record<string, ChatCursor>>;
  /** the name and icon of a relaying app; the id stands in for an app this device does not know. */
  app?(id: string): ChatHeldBy | undefined;
  timeLabel(at: number): string;
}

const atOrBefore = (message: StoredChatMessage, cursor: ChatCursor) =>
  message.sentAt < cursor.at || (message.sentAt === cursor.at && message.id <= cursor.id);

export function chatMessage(message: StoredChatMessage, context: ChatMessageContext): ChatMessage {
  const read = message.author === context.self && message.status === "read";
  const readers = context.members.filter(({ id }) => {
    const cursor = context.readBy?.[id];
    return id !== message.author && ((read && context.members.length === 1) || (cursor !== undefined && atOrBefore(message, cursor)));
  }).map(reader);
  const name = (id: string) => id === context.self ? context.selfName ?? id : context.members.find(member => member.id === id)?.name ?? id;
  const reactions = message.reactions?.filter(({ by }) => by.length > 0)
    .map(({ key, by }) => ({ key, count: by.length, mine: by.some(id => id === context.self), senders: by.map(name) }));
  const content = {
    id: message.id, text: message.text, timeLabel: context.timeLabel(message.sentAt), authorId: message.author,
    sentAt: message.sentAt, ...(readers.length > 0 && { readers }), ...(reactions?.length && { reactions }),
  };
  if (message.author === context.self) {
    const status = message.status === "read" ? "delivered" : message.status;
    const heldBy = message.heldBy?.map(id => context.app?.(id) ?? { id, name: id });
    return { ...content, direction: "own", ...(status && { status }), ...(heldBy?.length && { heldBy }) };
  }
  const sender = context.members.find(({ id }) => id === message.author);
  return { ...content, direction: "theirs", sender: sender?.name ?? message.author, ...(sender && { accent: sender.accent ?? sender.tone }) };
}
