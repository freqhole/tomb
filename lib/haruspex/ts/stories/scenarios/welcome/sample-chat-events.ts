import type { Peer } from "@freqhole/haruspex/peer";

type ChatHistory = ReturnType<Peer["chat"]["messages"]>;
type ChatPage = Awaited<ReturnType<ChatHistory["before"]>>;

const HEART = String.fromCodePoint(0x2764, 0xfe0f);

/*
 * a stand-in for read receipts and reactions (docs/haruspex-chat-events.md sections 11 and 13, card CHAT-EVENTS-2)
 * and relay holds (docs/haruspex-relay-app-spec.md section 2.7, card RELAY-APP-8) until the core fills `readBy`,
 * `reactions` and `heldBy` and implements `chat.react`; delete it then. a friend who answered has read everything
 * before the answer and hearts the message they answered, a message to an offline friend that has not arrived is
 * held by nancy's freqhole relay (status `sent`, as the core will report it), and nancy's reactions live in memory.
 */
export function withSampleChatEvents<P extends Peer>(peer: P, online: (key: Peer["key"]) => boolean): P {
  const mine = new Map<string, Set<string>>();
  // the newest friend reply and nancy's message it answered (the newest of hers before it).
  const answered = async (thread: string) => {
    const items = (await peer.chat.messages(thread).before(undefined, 20)).items;
    const index = items.findIndex(item => item.author !== peer.key);
    if (index < 0) return undefined;
    const message = items.slice(index).find(item => item.author === peer.key);
    return message && { reader: items[index].author, message };
  };
  const decorate = (thread: string) => async (page: ChatPage): Promise<ChatPage> => {
    const friends = (await peer.chat.threads()).find(({ id }) => id === thread)?.members ?? [];
    const held = !friends.every(online);
    const reply = await answered(thread);
    return {
      ...page,
      items: page.items.map(item => {
        const keys = new Map([...mine.get(item.id) ?? []].map(key => [key, [peer.key]]));
        if (reply && item.id === reply.message.id) keys.set(HEART, [...keys.get(HEART) ?? [], reply.reader]);
        const holding = held && item.author === peer.key && (item.status === "pending" || item.status === "sent");
        return {
          ...item, ...(holding && { status: "sent" as const, heldBy: ["freqhole"] }),
          ...(keys.size > 0 && { reactions: [...keys].map(([key, by]) => ({ key, by })) }),
        };
      }),
    };
  };
  return {
    ...peer,
    async snapshot() {
      const snapshot = await peer.snapshot();
      const threads = await Promise.all(snapshot.chat.threads.map(async thread => {
        const reply = await answered(thread.id);
        return reply ? { ...thread, readBy: { [reply.reader]: { at: reply.message.sentAt, id: reply.message.id } } } : thread;
      }));
      return { ...snapshot, chat: { ...snapshot.chat, threads } };
    },
    chat: {
      ...peer.chat,
      messages(thread) {
        const query = peer.chat.messages(thread);
        return {
          before: (cursor, limit) => query.before(cursor, limit).then(decorate(thread)),
          after: (cursor, limit) => query.after(cursor, limit).then(decorate(thread)),
        };
      },
      async react(_thread, message, key, on) {
        const keys = mine.get(message) ?? new Set();
        if (on) keys.add(key); else keys.delete(key);
        mine.set(message, keys);
        return { ok: true };
      },
    },
  };
}
